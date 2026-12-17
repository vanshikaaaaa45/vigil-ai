const test = require('node:test');
const assert = require('node:assert/strict');
const { checkAndRecordTrigger } = require('../services/aiTriggerGuard');

function createMockRedis() {
  const store = new Map();
  return {
    async get(k) {
      return store.has(k) ? String(store.get(k)) : null;
    },
    async incr(k) {
      const next = Number(store.get(k) || 0) + 1;
      store.set(k, String(next));
      return next;
    },
    async expire() {
      return 1;
    },
    async set(k, v, ...args) {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, String(v));
      return 'OK';
    },
    async eval(_script, _numKeys, rateKey, budgetKey, cooldownKey, rateLimit, dailyBudget, _cooldownSec, isAutomated) {
      const curBudget = Number(store.get(budgetKey) || 0);
      if (curBudget >= Number(dailyBudget)) return 'daily_budget_exceeded';
      const curRate = Number(store.get(rateKey) || 0);
      if (curRate >= Number(rateLimit)) return 'rate_limited';
      if (String(isAutomated) === '1' && store.has(cooldownKey)) return 'service_cooldown';
      store.set(rateKey, String(curRate + 1));
      store.set(budgetKey, String(curBudget + 1));
      if (String(isAutomated) === '1') store.set(cooldownKey, '1');
      return 'allowed';
    },
  };
}

test('trigger storm: 50 failures in a minute create 1 investigation and merge/cooldown the rest', async () => {
  const redis = createMockRedis();
  const openInvestigations = [];
  let mergeUpdates = 0;

  const mockQuery = async (sql, params) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id, merge_count, status FROM ai_investigations')) {
      return { rows: openInvestigations.slice(0, 1) };
    }
    if (s.startsWith('UPDATE ai_investigations SET merge_count')) {
      mergeUpdates += 1;
      openInvestigations[0].merge_count += 1;
      return { rows: [openInvestigations[0]] };
    }
    return { rows: [] };
  };

  let createdCount = 0;
  let blockedCount = 0;

  for (let i = 0; i < 50; i += 1) {
    const res = await checkAndRecordTrigger(
      {
        userId: '11111111-1111-1111-1111-111111111111',
        triggerType: 'watch_down',
        triggerRefId: '22222222-2222-2222-2222-222222222222',
        serviceName: 'payments-api',
        title: `payments-api is DOWN #${i}`,
      },
      { query: mockQuery, redis }
    );

    if (res.allowed) {
      createdCount += 1;
      openInvestigations.push({
        id: '33333333-3333-3333-3333-333333333333',
        merge_count: 0,
        status: 'awaiting_approval',
      });
    } else {
      blockedCount += 1;
    }
  }

  assert.equal(createdCount, 1);
  assert.equal(blockedCount, 49);
  assert.ok(mergeUpdates >= 1);
});

test('daily budget blocks automated triggers after limit is reached', async () => {
  const redis = createMockRedis();
  const prevBudget = process.env.AI_DAILY_BUDGET_PER_USER;
  process.env.AI_DAILY_BUDGET_PER_USER = '2';

  try {
    const mockQuery = async () => ({ rows: [] });
    const r1 = await checkAndRecordTrigger(
      { userId: 'u-budget', triggerType: 'watch_down', serviceName: 'svc-1', title: 'Down 1' },
      { query: mockQuery, redis }
    );
    const r2 = await checkAndRecordTrigger(
      { userId: 'u-budget', triggerType: 'watch_down', serviceName: 'svc-2', title: 'Down 2' },
      { query: mockQuery, redis }
    );
    const r3 = await checkAndRecordTrigger(
      { userId: 'u-budget', triggerType: 'watch_down', serviceName: 'svc-3', title: 'Down 3' },
      { query: mockQuery, redis }
    );

    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, false);
    assert.equal(r3.reason, 'daily_budget_exceeded');
  } finally {
    if (prevBudget === undefined) delete process.env.AI_DAILY_BUDGET_PER_USER;
    else process.env.AI_DAILY_BUDGET_PER_USER = prevBudget;
  }
});

test('executeInternalAction rejects missing/wrong secret, unknown action_type, and invalid UUID', async () => {
  const aiCtrl = require('../controllers/ai');
  const { INTERNAL_SECRET } = require('../services/aiClient').getAiConfig();

  const mockRes = () => {
    const out = { statusCode: 200, body: null };
    return {
      status(code) { out.statusCode = code; return this; },
      json(data) { out.body = data; return out; },
      _out: out,
    };
  };

  const r1 = mockRes();
  await aiCtrl.executeInternalAction({ headers: {}, body: {} }, r1);
  assert.equal(r1._out.statusCode, 401);

  const r2 = mockRes();
  await aiCtrl.executeInternalAction(
    { headers: { 'x-internal-secret': 'wrong-secret' }, body: {} },
    r2
  );
  assert.equal(r2._out.statusCode, 401);

  const r3 = mockRes();
  await aiCtrl.executeInternalAction(
    {
      headers: { 'x-internal-secret': INTERNAL_SECRET },
      body: {
        user_id: '11111111-1111-1111-1111-111111111111',
        investigation_id: '22222222-2222-2222-2222-222222222222',
        action_type: 'drop_all_tables',
      },
    },
    r3
  );
  assert.equal(r3._out.statusCode, 400);
  assert.match(r3._out.body.error, /Disallowed or missing action_type/);

  const r4 = mockRes();
  await aiCtrl.executeInternalAction(
    {
      headers: { 'x-internal-secret': INTERNAL_SECRET },
      body: {
        user_id: '11111111-1111-1111-1111-111111111111',
        action_type: 'create_maintenance_window',
        target_id: 'not-a-uuid',
        payload: { monitor_id: 'not-a-uuid' },
      },
    },
    r4
  );
  assert.equal(r4._out.statusCode, 400);
});

test('demo outage simulator returns 404 when ENABLE_DEMO is not true or in production', async () => {
  const aiCtrl = require('../controllers/ai');
  const prevDemo = process.env.ENABLE_DEMO;
  const prevEnv = process.env.NODE_ENV;

  try {
    process.env.ENABLE_DEMO = 'false';
    process.env.NODE_ENV = 'development';
    const out1 = { statusCode: 200, body: null };
    await aiCtrl.simulateOutage(
      { user: { id: 'u1' }, body: {} },
      { status(c) { out1.statusCode = c; return this; }, json(d) { out1.body = d; return out1; } }
    );
    assert.equal(out1.statusCode, 404);

    process.env.ENABLE_DEMO = 'true';
    process.env.NODE_ENV = 'production';
    const out2 = { statusCode: 200, body: null };
    await aiCtrl.simulateOutage(
      { user: { id: 'u1' }, body: {} },
      { status(c) { out2.statusCode = c; return this; }, json(d) { out2.body = d; return out2; } }
    );
    assert.equal(out2.statusCode, 404);
  } finally {
    if (prevDemo === undefined) delete process.env.ENABLE_DEMO;
    else process.env.ENABLE_DEMO = prevDemo;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});

test('approval proxy (controllers/ai.js) enforces req.dataUserId || req.user.id and validates decision', async () => {
  const aiCtrl = require('../controllers/ai');
  const aiClient = require('../services/aiClient');
  const origApprove = aiClient.approveInvestigation;
  const origGet = aiClient.getInvestigation;
  const calls = [];

  aiClient.approveInvestigation = async (userId, id, opts) => {
    calls.push({ fn: 'approve', userId, id, opts });
    return { id, user_id: userId, status: 'completed' };
  };
  aiClient.getInvestigation = async (userId, id) => {
    calls.push({ fn: 'get', userId, id });
    return { id, user_id: userId };
  };

  const mockRes = () => {
    const out = { statusCode: 200, body: null };
    return {
      status(c) { out.statusCode = c; return this; },
      json(d) { out.body = d; return out; },
      _out: out,
    };
  };

  try {
    const badRes = mockRes();
    await aiCtrl.approve(
      { user: { id: 'user-A' }, params: { id: 'inv-1' }, body: { decision: 'auto_execute' }, app: { get: () => null } },
      badRes
    );
    assert.equal(badRes._out.statusCode, 400);

    const okRes = mockRes();
    await aiCtrl.approve(
      {
        user: { id: 'user-A' },
        dataUserId: 'team-owner-A',
        params: { id: 'inv-1' },
        body: { decision: 'approved', comment: 'LGTM', user_id: 'attacker-B' },
        app: { get: () => null },
      },
      okRes
    );
    assert.equal(okRes._out.statusCode, 200);
    assert.equal(calls[0].userId, 'team-owner-A');
    assert.equal(calls[0].opts.decidedBy, 'user-A');

    const getRes = mockRes();
    await aiCtrl.get(
      { user: { id: 'user-A' }, params: { id: 'inv-1' }, query: { user_id: 'attacker-B' } },
      getRes
    );
    assert.equal(calls[1].userId, 'user-A');
  } finally {
    aiClient.approveInvestigation = origApprove;
    aiClient.getInvestigation = origGet;
  }
});

test('requireTeamWriteAccess blocks team viewers with 403 and allows members/admins/owners', () => {
  const { requireTeamWriteAccess } = require('../middlewares/team');

  const makeRes = () => {
    const out = { statusCode: 200, body: null };
    return {
      status(c) { out.statusCode = c; return this; },
      json(d) { out.body = d; return out; },
      _out: out,
    };
  };

  let nextCalled = false;
  const viewerRes = makeRes();
  requireTeamWriteAccess({ teamRole: 'viewer' }, viewerRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(viewerRes._out.statusCode, 403);

  for (const role of ['member', 'admin', 'owner']) {
    let passed = false;
    const okRes = makeRes();
    requireTeamWriteAccess({ teamRole: role }, okRes, () => { passed = true; });
    assert.equal(passed, true, `Expected role ${role} to pass`);
  }
});
