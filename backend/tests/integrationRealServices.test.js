const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const redisUrl = process.env.TEST_REDIS_URL || process.env.REDIS_URL || '';

async function tryConnectServices() {
  if (!dbUrl || !redisUrl) return null;
  const { Pool } = require('pg');
  const Redis = require('ioredis');
  const pool = new Pool({ connectionString: dbUrl, connectionTimeoutMillis: 2000 });
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 2000, lazyConnect: true });
  try {
    await pool.query('SELECT 1');
    await redis.connect();
    await redis.ping();
    return { pool, redis };
  } catch {
    await pool.end().catch(() => {});
    redis.disconnect();
    return null;
  }
}

test('real Postgres & Redis: trigger storm dedupe, ownership check, and demo gating', async (t) => {
  const services = await tryConnectServices();
  if (!services) {
    t.skip('TEST_DATABASE_URL / TEST_REDIS_URL not reachable; skipping real-service integration test');
    return;
  }

  const { pool, redis } = services;
  try {
    // Ensure minimal schema exists if migrations weren't run separately
    await pool.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL DEFAULT 'hash',
        name VARCHAR(255) NOT NULL DEFAULT 'User'
      );
      CREATE TABLE IF NOT EXISTS monitors (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        url TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS ai_investigations (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        thread_id VARCHAR(128) NOT NULL UNIQUE,
        trigger_type VARCHAR(30) NOT NULL,
        trigger_ref_id UUID,
        service_name VARCHAR(255),
        title VARCHAR(500) NOT NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'awaiting_approval',
        merge_count INTEGER NOT NULL DEFAULT 0,
        timeline JSONB NOT NULL DEFAULT '[]',
        execution_key VARCHAR(128),
        action_result JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const monB = crypto.randomUUID();
    const invA = crypto.randomUUID();

    await pool.query(
      "INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'test_hash', $3), ($4, $5, 'test_hash', $6)",
      [userA, `ua-${userA.slice(0, 8)}@test.local`, 'User A', userB, `ub-${userB.slice(0, 8)}@test.local`, 'User B']
    );
    await pool.query(
      'INSERT INTO monitors (id, user_id, name, url) VALUES ($1, $2, $3, $4)',
      [monB, userB, 'User B Monitor', 'https://example.com/b']
    );
    await pool.query(
      `INSERT INTO ai_investigations (id, user_id, thread_id, trigger_type, service_name, title, status)
       VALUES ($1, $2, $3, 'watch_down', 'svc-real', 'Existing open investigation', 'awaiting_approval')`,
      [invA, userA, `thr-${invA.slice(0, 8)}`]
    );

    // 1) Real Redis + Postgres trigger storm dedupe
    const { checkAndRecordTrigger } = require('../services/aiTriggerGuard');
    const guardRes = await checkAndRecordTrigger(
      {
        userId: userA,
        triggerType: 'watch_down',
        serviceName: 'svc-real',
        title: 'Repeat failure',
      },
      { query: (sql, params) => pool.query(sql, params), redis }
    );
    assert.equal(guardRes.allowed, false);
    assert.equal(guardRes.reason, 'merged_into_open');
    assert.equal(guardRes.merged_investigation_id, invA);

    // 2) Verify User A cannot create maintenance window on User B's monitor
    process.env.DATABASE_URL = dbUrl;
    process.env.INTERNAL_SERVICE_SECRET = process.env.INTERNAL_SERVICE_SECRET || 'test-internal-secret';
    const aiCtrl = require('../controllers/ai');
    const mockRes = () => {
      const out = { statusCode: 200, body: null };
      return {
        status(code) { out.statusCode = code; return this; },
        json(data) { out.body = data; return out; },
        _out: out,
      };
    };

    // 2) Missing investigation_id rejected with 400
    const resMissingInv = mockRes();
    await aiCtrl.executeInternalAction(
      {
        headers: { 'x-internal-secret': process.env.INTERNAL_SERVICE_SECRET },
        body: {
          user_id: userA,
          action_type: 'create_maintenance_window',
          target_id: monB,
          payload: { monitor_id: monB },
        },
      },
      resMissingInv
    );
    assert.equal(resMissingInv._out.statusCode, 400);

    // 3) Verify demo outage simulator is disabled when ENABLE_DEMO !== 'true'
    const prevDemo = process.env.ENABLE_DEMO;
    process.env.ENABLE_DEMO = 'false';
    const resDemo = mockRes();
    await aiCtrl.simulateOutage({ user: { id: userA }, body: {} }, resDemo);
    assert.equal(resDemo._out.statusCode, 404);
    if (prevDemo === undefined) delete process.env.ENABLE_DEMO;
    else process.env.ENABLE_DEMO = prevDemo;

    // 4) Callback security: reject unknown investigation, wrong owner, unapproved, altered action/target, and duplicate callback
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    const invPending = crypto.randomUUID();
    const invApproved = crypto.randomUUID();
    const monA = crypto.randomUUID();
    await pool.query(
      'INSERT INTO monitors (id, user_id, name, url) VALUES ($1, $2, $3, $4)',
      [monA, userA, 'User A Monitor', 'https://example.com/a']
    );
    await pool.query(
      `INSERT INTO ai_investigations (id, user_id, thread_id, trigger_type, service_name, title, status, proposed_action)
       VALUES ($1, $2, $3, 'watch_down', 'svc-a', 'Pending inv', 'awaiting_approval', $4::jsonb)`,
      [
        invPending,
        userA,
        `thr-${invPending.slice(0, 8)}`,
        JSON.stringify({ action_type: 'create_maintenance_window', target_id: monA, payload: { monitor_id: monA } }),
      ]
    );
    await pool.query(
      `INSERT INTO ai_investigations (id, user_id, thread_id, trigger_type, service_name, title, status, execution_key, proposed_action)
       VALUES ($1, $2, $3, 'watch_down', 'svc-a', 'Approved inv', 'approved', 'exec-key-1', $4::jsonb)`,
      [
        invApproved,
        userA,
        `thr-${invApproved.slice(0, 8)}`,
        JSON.stringify({ action_type: 'create_maintenance_window', target_id: monA, payload: { monitor_id: monA } }),
      ]
    );

    const callCb = async (body) => {
      const r = mockRes();
      await aiCtrl.executeInternalAction({ headers: { 'x-internal-secret': secret }, body }, r);
      return r._out;
    };

    // Unknown investigation -> 404
    assert.equal((await callCb({ user_id: userA, investigation_id: crypto.randomUUID(), action_type: 'create_maintenance_window', target_id: monA })).statusCode, 404);
    // Wrong owner -> 403
    assert.equal((await callCb({ user_id: userB, investigation_id: invApproved, action_type: 'create_maintenance_window', target_id: monA })).statusCode, 403);
    // Unapproved -> 409
    assert.equal((await callCb({ user_id: userA, investigation_id: invPending, action_type: 'create_maintenance_window', target_id: monA })).statusCode, 409);
    // Altered action_type -> 409
    assert.equal((await callCb({ user_id: userA, investigation_id: invApproved, action_type: 'trigger_monitor_check', target_id: monA })).statusCode, 409);
    // Altered target_id -> 409
    assert.equal((await callCb({ user_id: userA, investigation_id: invApproved, action_type: 'create_maintenance_window', target_id: monB })).statusCode, 409);

    // Valid execution -> 200, then repeat -> 409
    const firstExec = await callCb({
      user_id: userA,
      investigation_id: invApproved,
      execution_key: 'exec-key-1',
      action_type: 'create_maintenance_window',
      target_id: monA,
      payload: { monitor_id: monA, duration_minutes: 15 },
    });
    assert.equal(firstExec.statusCode, 200);
    const repeatExec = await callCb({
      user_id: userA,
      investigation_id: invApproved,
      execution_key: 'exec-key-1',
      action_type: 'create_maintenance_window',
      target_id: monA,
      payload: { monitor_id: monA, duration_minutes: 15 },
    });
    assert.equal(repeatExec.statusCode, 409);

    // 5) Monitor chart IDOR check: User A cannot read User B's monitor chart
    const monitorsCtrl = require('../controllers/monitors');
    const chartRes = mockRes();
    await monitorsCtrl.chartData({ user: { id: userA }, params: { id: monB } }, chartRes);
    assert.equal(chartRes._out.statusCode, 404);
  } finally {
    await require('../workers/ping').closePingWorker().catch(() => {});
    await require('../config/db').pool.end().catch(() => {});
    require('../config/redis').redis.disconnect();
    await pool.end().catch(() => {});
    redis.disconnect();
  }
});
