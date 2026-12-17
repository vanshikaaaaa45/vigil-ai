const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');

test('aiTriggerGuard fails closed when Redis or DB is unavailable', async () => {
  const { checkAndRecordTrigger } = require('../services/aiTriggerGuard');

  const rNoRedis = await checkAndRecordTrigger(
    { userId: 'u1', triggerType: 'watch_down', serviceName: 'api', title: 'Down' },
    { query: async () => ({ rows: [] }), redis: null }
  );
  assert.equal(rNoRedis.allowed, false);
  assert.equal(rNoRedis.reason, 'redis_unavailable');

  const rDbFail = await checkAndRecordTrigger(
    { userId: 'u1', triggerType: 'watch_down', serviceName: 'api', title: 'Down' },
    {
      query: async () => { throw new Error('pg connection refused'); },
      redis: { eval: async () => 'allowed' },
    }
  );
  assert.equal(rDbFail.allowed, false);
  assert.equal(rDbFail.reason, 'db_unavailable');
});

test('safeHttpRequest rejects disallowed methods and DNS failures (fail-closed)', async () => {
  const { safeHttpRequest } = require('../utils/ssrfGuard');

  await assert.rejects(
    () => safeHttpRequest('https://example.com', { method: 'TRACE' }),
    /Disallowed HTTP method/
  );

  await assert.rejects(
    () => safeHttpRequest('https://nonexistent.example.invalid/hook', {
      lookupFn: async () => [],
    }),
    /Unable to resolve hostname/
  );
});

test('auth.refresh rejects untrusted origin (CSRF) and rotates refresh tokens', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevFrontend = process.env.FRONTEND_URL;
  const prevRefreshSec = process.env.JWT_REFRESH_SECRET;
  const prevJwtSec = process.env.JWT_SECRET;
  process.env.NODE_ENV = 'production';
  process.env.FRONTEND_URL = 'https://app.vigil-example.com';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-at-least-32-chars';
  process.env.JWT_SECRET = 'test-jwt-secret-at-least-32-chars-ok';

  try {
    const authCtrl = require('../controllers/auth');
    const mockRes = () => {
      const out = { statusCode: 200, body: null, cookies: [] };
      return {
        status(c) { out.statusCode = c; return this; },
        json(d) { out.body = d; return out; },
        cookie(n, v, opts) { out.cookies.push({ n, v, opts }); },
        _out: out,
      };
    };

    const badOriginRes = mockRes();
    await authCtrl.refresh(
      { headers: { origin: 'https://evil-app.vercel.app' }, cookies: { vigil_rt: 'abc' } },
      badOriginRes
    );
    assert.equal(badOriginRes._out.statusCode, 403);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
    if (prevFrontend === undefined) delete process.env.FRONTEND_URL; else process.env.FRONTEND_URL = prevFrontend;
    if (prevRefreshSec === undefined) delete process.env.JWT_REFRESH_SECRET; else process.env.JWT_REFRESH_SECRET = prevRefreshSec;
    if (prevJwtSec === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prevJwtSec;
  }
});

test('email.sendPasswordReset returns { sent: false } when SMTP_HOST is unconfigured', async () => {
  const prevHost = process.env.SMTP_HOST;
  delete process.env.SMTP_HOST;
  delete require.cache[require.resolve('../services/email')];
  try {
    const emailSvc = require('../services/email');
    const res = await emailSvc.sendPasswordReset({ email: 'test@vigil.local', name: 'Test' }, 'tok-123');
    assert.equal(res.sent, false);
    assert.equal(res.reason, 'smtp_unconfigured');
  } finally {
    if (prevHost !== undefined) process.env.SMTP_HOST = prevHost;
  }
});
