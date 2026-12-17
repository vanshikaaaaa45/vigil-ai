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

    // Altered payload -> 409
    assert.equal((await callCb({
      user_id: userA,
      investigation_id: invApproved,
      execution_key: 'exec-key-1',
      action_type: 'create_maintenance_window',
      target_id: monA,
      payload: { monitor_id: monA, duration_minutes: 999 },
    })).statusCode, 409);

    // Altered proposal_hash -> 409
    assert.equal((await callCb({
      user_id: userA,
      investigation_id: invApproved,
      execution_key: 'exec-key-1',
      proposal_hash: '0'.repeat(64),
      action_type: 'create_maintenance_window',
      target_id: monA,
      payload: { monitor_id: monA },
    })).statusCode, 409);

    // 10 simultaneous callbacks on real Postgres -> exactly 1 wins (200), 9 get 409
    const concurrentResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        callCb({
          user_id: userA,
          investigation_id: invApproved,
          execution_key: 'exec-key-1',
          action_type: 'create_maintenance_window',
          target_id: monA,
          payload: { monitor_id: monA },
        })
      )
    );
    const wins = concurrentResults.filter((r) => r.statusCode === 200);
    const conflicts = concurrentResults.filter((r) => r.statusCode === 409);
    assert.equal(wins.length, 1);
    assert.equal(conflicts.length, 9);

    // 5) Real relay replay with local HTTP mock receiver
    const http = require('http');
    const received = [];
    const mockSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push({ headers: req.headers, body: JSON.parse(body || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
    const port = mockSrv.address().port;
    const prevAllowLocal = process.env.ALLOW_LOCAL_MONITOR_URLS;
    process.env.ALLOW_LOCAL_MONITOR_URLS = 'true';
    try {
      const chId = crypto.randomUUID();
      const lisId = crypto.randomUUID();
      const evId = crypto.randomUUID();
      const invRelay = crypto.randomUUID();
      await pool.query(
        'INSERT INTO relay_channels (id, user_id, name, slug) VALUES ($1, $2, $3, $4)',
        [chId, userA, 'Mock Hook Channel', `ch-${chId.slice(0, 8)}`]
      );
      await pool.query(
        'INSERT INTO relay_listeners (id, channel_id, name, url, is_active) VALUES ($1, $2, $3, $4, TRUE)',
        [lisId, chId, 'Mock Receiver', `http://127.0.0.1:${port}/hook`]
      );
      await pool.query(
        "INSERT INTO relay_events (id, channel_id, event_type, payload) VALUES ($1, $2, 'order.failed', $3::jsonb)",
        [evId, chId, JSON.stringify({ order: 77 })]
      );
      await pool.query(
        "INSERT INTO relay_deliveries (event_id, listener_id, status, attempts, http_status) VALUES ($1, $2, 'failed', 1, 502)",
        [evId, lisId]
      );
      await pool.query(
        `INSERT INTO ai_investigations (id, user_id, thread_id, trigger_type, service_name, title, status, execution_key, proposed_action)
         VALUES ($1, $2, $3, 'relay_failed', 'orders', 'Relay fail', 'approved', 'exec-relay-1', $4::jsonb)`,
        [
          invRelay,
          userA,
          `thr-${invRelay.slice(0, 8)}`,
          JSON.stringify({ action_type: 'replay_relay_deliveries', target_id: evId, payload: { event_ids: [evId] } }),
        ]
      );

      const relayRes = await callCb({
        user_id: userA,
        investigation_id: invRelay,
        execution_key: 'exec-relay-1',
        action_type: 'replay_relay_deliveries',
        target_id: evId,
        payload: { event_ids: [evId] },
      });
      assert.equal(relayRes.statusCode, 200);
      assert.equal(relayRes.body.deliveries_recovered, 1);
      assert.equal(received.length, 1);
      assert.equal(received[0].body.order, 77);
      assert.ok(String(received[0].headers['x-vigil-signature'] || '').startsWith('sha256='));
    } finally {
      if (prevAllowLocal === undefined) delete process.env.ALLOW_LOCAL_MONITOR_URLS;
      else process.env.ALLOW_LOCAL_MONITOR_URLS = prevAllowLocal;
      await new Promise((resolve) => mockSrv.close(() => resolve()));
    }

    // 6) Truthful escalation: no destination configured -> 422
    const invEsc = crypto.randomUUID();
    await pool.query(
      `INSERT INTO ai_investigations (id, user_id, thread_id, trigger_type, service_name, title, status, execution_key, proposed_action)
       VALUES ($1, $2, $3, 'manual', 'svc-esc', 'Escalate test', 'approved', 'exec-esc-1', $4::jsonb)`,
      [
        invEsc,
        userA,
        `thr-${invEsc.slice(0, 8)}`,
        JSON.stringify({ action_type: 'escalate_incident_report', target_id: invEsc, payload: { service_name: 'svc-esc' } }),
      ]
    );
    const prevSmtp = process.env.SMTP_HOST;
    delete process.env.SMTP_HOST;
    const escRes = await callCb({
      user_id: userA,
      investigation_id: invEsc,
      execution_key: 'exec-esc-1',
      action_type: 'escalate_incident_report',
      target_id: invEsc,
      payload: { service_name: 'svc-esc' },
    });
    if (prevSmtp !== undefined) process.env.SMTP_HOST = prevSmtp;
    assert.equal(escRes.statusCode, 422);

    // 7) Monitor chart IDOR check: User A cannot read User B's monitor chart
    const monitorsCtrl = require('../controllers/monitors');
    const chartRes = mockRes();
    await monitorsCtrl.chartData({ user: { id: userA }, params: { id: monB } }, chartRes);
    assert.equal(chartRes._out.statusCode, 404);
  } finally {
    await require('../workers/ping').closePingWorker().catch(() => {});
    await require('../config/db').pool.end().catch(() => {});
    await require('../config/redis').redis.quit().catch(() => require('../config/redis').redis.disconnect());
    await pool.end().catch(() => {});
    await redis.quit().catch(() => redis.disconnect());
  }
});
