const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const net = require('net');
const axios = require('axios');

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
]);

function isPrivateOrUnsafeIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Cloud IMDS (AWS/GCP/Azure)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isPrivateOrUnsafeIp(ip) {
  const clean = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(clean)) return isPrivateOrUnsafeIpv4(clean);
  if (net.isIPv6(clean)) {
    if (clean === '::1' || clean === '::') return true;
    if (clean.startsWith('::ffff:')) {
      return isPrivateOrUnsafeIpv4(clean.slice(7));
    }
    if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80')) {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Validate user-supplied monitor/webhook URLs against SSRF targets.
 * Blocks private RFC1918 networks, loopback, link-local cloud metadata (169.254.169.254),
 * and internal hostnames.
 */
async function resolveAndPinUrl(rawUrl, options = {}) {
  const allowLocalDev = options.allowLocalDev ?? process.env.ALLOW_LOCAL_MONITOR_URLS === 'true';
  const lookupFn = options.lookupFn || ((host) => dns.lookup(host, { all: true }));

  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Invalid URL format');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http:// and https:// URLs are allowed');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('URL hostname is required');

  // Always block cloud metadata & .internal hostnames even in dev mode
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.internal')
  ) {
    throw new Error('Blocked unsafe internal or cloud metadata URL (SSRF protection)');
  }

  if (allowLocalDev && (host === 'localhost' || host === '127.0.0.1' || host === '::1')) {
    const ip = host === 'localhost' ? '127.0.0.1' : host;
    return {
      url: parsed.toString(),
      parsed,
      pinnedIp: ip,
      family: net.isIPv6(ip) ? 6 : 4,
    };
  }

  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('Blocked unsafe localhost/private hostname (SSRF protection)');
  }

  // Block alternate numeric/hex/octal IP encodings (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || /^0[0-7]+\./.test(host)) {
    throw new Error('Blocked alternate IP encoding (SSRF protection)');
  }

  if (net.isIP(host)) {
    if (isPrivateOrUnsafeIp(host)) {
      throw new Error('Blocked private or loopback IP address (SSRF protection)');
    }
    return {
      url: parsed.toString(),
      parsed,
      pinnedIp: host,
      family: net.isIPv6(host) ? 6 : 4,
    };
  }

  try {
    const records = await lookupFn(host);
    if (!records || records.length === 0) {
      throw new Error(`Unable to resolve hostname: ${host}`);
    }
    for (const rec of records) {
      if (isPrivateOrUnsafeIp(rec.address)) {
        throw new Error('Blocked hostname resolving to private/internal IP (SSRF protection)');
      }
    }
    return {
      url: parsed.toString(),
      parsed,
      pinnedIp: records[0].address,
      family: records[0].family || (net.isIPv6(records[0].address) ? 6 : 4),
    };
  } catch (err) {
    if (err.message.includes('SSRF protection') || err.message.includes('Unable to resolve')) {
      throw err;
    }
    throw new Error(`Unable to resolve hostname: ${host}`);
  }
}

async function assertSafeOutboundUrl(rawUrl, options = {}) {
  const res = await resolveAndPinUrl(rawUrl, options);
  return res.url;
}

function createPinnedLookup(pinnedIp, family) {
  return (_hostname, opts, cb) => {
    if (typeof opts === 'function') {
      return opts(null, pinnedIp, family);
    }
    if (opts && opts.all) {
      return cb(null, [{ address: pinnedIp, family }]);
    }
    return cb(null, pinnedIp, family);
  };
}

/**
 * Centralized SSRF-safe outbound HTTP transport.
 * Resolves DNS once, pins the validated IP onto the socket lookup while preserving
 * TLS SNI & hostname verification, disables redirects, and enforces timeouts & size caps.
 */
async function safeHttpRequest(rawUrl, options = {}) {
  const {
    method = 'GET',
    data = undefined,
    headers = {},
    timeout = 8000,
    maxContentLength = 2 * 1024 * 1024,
    maxBodyLength = 2 * 1024 * 1024,
    validateStatus = undefined,
    responseType = 'json',
    allowLocalDev = undefined,
    lookupFn = undefined,
  } = options;

  const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
  const upperMethod = String(method || 'GET').toUpperCase();
  if (!allowedMethods.has(upperMethod)) {
    throw new Error(`Disallowed HTTP method: ${upperMethod}`);
  }

  const resolved = await resolveAndPinUrl(rawUrl, { allowLocalDev, lookupFn });
  const pinnedLookup = createPinnedLookup(resolved.pinnedIp, resolved.family);

  const httpAgent = new http.Agent({ lookup: pinnedLookup });
  const httpsAgent = new https.Agent({ lookup: pinnedLookup, servername: resolved.parsed.hostname });

  return axios({
    method: upperMethod,
    url: resolved.url,
    data,
    headers,
    timeout,
    maxRedirects: 0,
    maxContentLength,
    maxBodyLength,
    responseType,
    httpAgent,
    httpsAgent,
    ...(validateStatus ? { validateStatus } : {}),
  });
}

module.exports = {
  assertSafeOutboundUrl,
  resolveAndPinUrl,
  createPinnedLookup,
  safeHttpRequest,
  isPrivateOrUnsafeIp,
};

