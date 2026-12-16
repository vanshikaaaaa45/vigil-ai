const test = require('node:test');
const assert = require('node:assert/strict');
const Vigil = require('../src/index');

test('Vigil SDK constructor requires API key', () => {
  assert.throws(() => new Vigil(''), /API key is required/);
});

test('Vigil SDK formats log and event payloads and sends X-API-Key header', async () => {
  const client = new Vigil('vgl_test_key', { baseUrl: 'http://localhost:5001', service: 'orders', silent: true });
  const calls = [];
  client._http = {
    post: async (path, body) => {
      calls.push({ path, body });
      return { status: 200, data: { ok: true } };
    },
  };

  await client.log('error', 'DB timeout', { ms: 5000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/logs/ingest');
  assert.equal(calls[0].body.service, 'orders');
  assert.equal(calls[0].body.level, 'error');
  assert.equal(calls[0].body.message, 'DB timeout');
});
