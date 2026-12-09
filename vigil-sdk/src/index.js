'use strict';

const axios = require('axios');

/**
 * VIGIL SDK
 *
 * Usage:
 *   const Vigil = require('vigil-sdk');
 *   const vigil = new Vigil('vgl_live_your_api_key');
 *
 *   vigil.log('error', 'Payment failed', { orderId: 123 });
 *   vigil.event('payments', 'payment.created', { amount: 9900 });
 */
class Vigil {
  /**
   * @param {string} apiKey   - Your VIGIL API key (vgl_live_...)
   * @param {object} [opts]
   * @param {string} [opts.baseUrl]   - Override API base URL (default: https://api.vigil.dev)
   * @param {string} [opts.service]   - Default service name for all logs
   * @param {boolean}[opts.silent]    - Suppress console errors on send failure (default: false)
   * @param {number} [opts.timeout]   - Request timeout ms (default: 5000)
   */
  constructor(apiKey, opts = {}) {
    if (!apiKey || typeof apiKey !== 'string') {
      throw new Error('[vigil-sdk] API key is required. Pass it as the first argument: new Vigil("vgl_live_...")');
    }

    this._apiKey  = apiKey;
    this._service = opts.service || 'app';
    this._silent  = opts.silent  || false;
    this._timeout = opts.timeout || 5000;

    this._http = axios.create({
      baseURL: (opts.baseUrl || 'https://api.vigil.dev').replace(/\/$/, '') + '/api',
      timeout: this._timeout,
      headers: {
        'X-API-Key':    apiKey,
        'Content-Type': 'application/json',
        'User-Agent':   `vigil-sdk/1.0.0 node/${process.version}`,
      },
    });
  }

  // ── LOGS ──────────────────────────────────────────────────────────

  /**
   * Send a log entry to VIGIL Stream.
   * @param {'debug'|'info'|'warn'|'error'} level
   * @param {string} message
   * @param {object} [meta]   - Any extra JSON metadata
   * @param {string} [service] - Override default service name for this entry
   * @returns {Promise<void>}
   */
  async log(level, message, meta = {}, service) {
    const VALID = ['debug', 'info', 'warn', 'error'];
    if (!VALID.includes(level)) {
      if (!this._silent) console.error(`[vigil-sdk] Invalid level "${level}". Use: ${VALID.join(', ')}`);
      return;
    }
    return this._send('/logs/ingest', {
      service: service || this._service,
      level,
      message: String(message),
      meta: meta || {},
    });
  }

  /** Convenience wrappers */
  debug(msg, meta, svc) { return this.log('debug', msg, meta, svc); }
  info (msg, meta, svc) { return this.log('info',  msg, meta, svc); }
  warn (msg, meta, svc) { return this.log('warn',  msg, meta, svc); }
  error(msg, meta, svc) { return this.log('error', msg, meta, svc); }

  // ── RELAY EVENTS ──────────────────────────────────────────────────

  /**
   * Send a webhook event into a Relay channel.
   * @param {string} channelSlug   - The channel slug (e.g. "payments")
   * @param {string} eventType     - Event name (e.g. "payment.created")
   * @param {object} [payload]     - Event data
   * @returns {Promise<{ eventId: string, deliveriesScheduled: number }>}
   */
  async event(channelSlug, eventType, payload = {}) {
    if (!channelSlug) throw new Error('[vigil-sdk] channelSlug is required');
    if (!eventType)   throw new Error('[vigil-sdk] eventType is required');
    return this._send(`/relay/in/${channelSlug}`, { eventType, payload });
  }

  // ── INTERNAL ──────────────────────────────────────────────────────

  async _send(path, body) {
    try {
      const { data } = await this._http.post(path, body);
      return data;
    } catch (err) {
      if (!this._silent) {
        const msg = err.response?.data?.error || err.message;
        console.error(`[vigil-sdk] Failed to send to ${path}: ${msg}`);
      }
      // Never throw — SDK should never crash the host app
    }
  }
}

module.exports = Vigil;
module.exports.default = Vigil; // ESM default interop
