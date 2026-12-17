const test = require('node:test');
const assert = require('node:assert/strict');
const { assertSafeOutboundUrl, createPinnedLookup, isPrivateOrUnsafeIp } = require('../utils/ssrfGuard');

test('isPrivateOrUnsafeIp blocks loopback, RFC1918, and AWS IMDS', () => {
  assert.equal(isPrivateOrUnsafeIp('127.0.0.1'), true);
  assert.equal(isPrivateOrUnsafeIp('10.0.0.5'), true);
  assert.equal(isPrivateOrUnsafeIp('172.16.4.2'), true);
  assert.equal(isPrivateOrUnsafeIp('192.168.1.10'), true);
  assert.equal(isPrivateOrUnsafeIp('169.254.169.254'), true);
  assert.equal(isPrivateOrUnsafeIp('::1'), true);
  assert.equal(isPrivateOrUnsafeIp('1.1.1.1'), false);
  assert.equal(isPrivateOrUnsafeIp('8.8.8.8'), false);
});

test('assertSafeOutboundUrl rejects metadata, internal, and non-HTTP schemes', async () => {
  await assert.rejects(
    () => assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data', { allowLocalDev: true }),
    /SSRF protection/
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('http://payments.vigil-demo.internal/health', { allowLocalDev: true }),
    /SSRF protection/
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('http://localhost:8001/investigate', { allowLocalDev: false }),
    /SSRF protection/
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('file:///etc/passwd'),
    /Only http:\/\/ and https:\/\//
  );
});

test('assertSafeOutboundUrl blocks DNS rebinding to private IP and allows public IP', async () => {
  await assert.rejects(
    () =>
      assertSafeOutboundUrl('https://evil-rebind.example.com/hook', {
        allowLocalDev: false,
        lookupFn: async () => [{ address: '10.20.30.40', family: 4 }],
      }),
    /SSRF protection/
  );

  const ok = await assertSafeOutboundUrl('https://api.github.com/zen', {
    allowLocalDev: false,
    lookupFn: async () => [{ address: '140.82.121.6', family: 4 }],
  });
  assert.equal(ok, 'https://api.github.com/zen');
});


test('isPrivateOrUnsafeIp and assertSafeOutboundUrl block alternate IP encodings and IPv4-mapped IPv6', async () => {
  assert.equal(isPrivateOrUnsafeIp('::ffff:127.0.0.1'), true);
  await assert.rejects(
    () => assertSafeOutboundUrl('http://2130706433/admin'),
    /SSRF protection/
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('http://0x7f000001/admin'),
    /SSRF protection/
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('http://0177.0.0.1/admin'),
    /SSRF protection/
  );
});

test('createPinnedLookup handles Node 20+ autoSelectFamily (all: true) and single-address callbacks', () => {
  const lookup = createPinnedLookup('93.184.216.34', 4);

  lookup('example.com', (err, address, family) => {
    assert.equal(err, null);
    assert.equal(address, '93.184.216.34');
    assert.equal(family, 4);
  });

  lookup('example.com', { all: false }, (err, address, family) => {
    assert.equal(err, null);
    assert.equal(address, '93.184.216.34');
    assert.equal(family, 4);
  });

  lookup('example.com', { all: true }, (err, addresses) => {
    assert.equal(err, null);
    assert.deepEqual(addresses, [{ address: '93.184.216.34', family: 4 }]);
  });
});
