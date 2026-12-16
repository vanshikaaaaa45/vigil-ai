const dns = require('dns').promises;
const net = require('net');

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
async function assertSafeOutboundUrl(rawUrl, options = {}) {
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
    return parsed.toString();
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
    return parsed.toString();
  }

  try {
    const records = await lookupFn(host);
    for (const rec of records || []) {
      if (isPrivateOrUnsafeIp(rec.address)) {
        throw new Error('Blocked hostname resolving to private/internal IP (SSRF protection)');
      }
    }
  } catch (err) {
    if (err.message.includes('SSRF protection')) throw err;
    // Allow unresolvable domains only if explicit option disables strict DNS; otherwise reject unreachable hosts
    if (options.requireDnsResolution) {
      throw new Error(`Unable to resolve hostname: ${host}`);
    }
  }

  return parsed.toString();
}

module.exports = {
  assertSafeOutboundUrl,
  isPrivateOrUnsafeIp,
};

