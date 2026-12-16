const { query } = require('../config/db');
const aiClient = require('./aiClient');

/**
 * 1-Click Cascading Outage Simulator (Watch + Stream + Relay + AI).
 * Demo-only module: must only run when ENABLE_DEMO=true and NODE_ENV !== 'production'.
 */
async function simulateOutage(req, res) {
  try {
    const userId = req.dataUserId || req.user.id;
    const scenario = (req.body?.scenario || 'checkout_db_cascade').trim();
    const io = req.app.get('io');
    if (io) aiClient.setSocketIo(io);

    // 1) Watch pillar: find/create Payments Checkout API monitor & record 503 failure
    const monitorUrl = 'https://payments.vigil-demo.internal/checkout';
    const { rows: mons } = await query(
      'SELECT * FROM monitors WHERE user_id=$1 AND url=$2 LIMIT 1',
      [userId, monitorUrl]
    );
    let monitor = mons[0];
    if (!monitor) {
      const inserted = await query(
        `INSERT INTO monitors (user_id, name, url, method, interval_seconds, timeout_ms, expected_status, sla_ms, status, last_status, last_checked_at, last_response_ms)
         VALUES ($1, 'payments-api Checkout', $2, 'GET', 60, 5000, 200, 1000, 'active', 'down', NOW(), 5140)
         RETURNING *`,
        [userId, monitorUrl]
      );
      monitor = inserted.rows[0];
    } else {
      const updated = await query(
        `UPDATE monitors
         SET name='payments-api Checkout', last_status='down', last_checked_at=NOW(), last_response_ms=5140
         WHERE id=$1 RETURNING *`,
        [monitor.id]
      );
      monitor = updated.rows[0];
    }

    await query(
      `INSERT INTO monitor_results (monitor_id, is_up, status_code, response_ms, error_message)
       VALUES ($1, FALSE, 503, 5140, 'HTTP 503: upstream PostgreSQL connection pool exhausted')`,
      [monitor.id]
    );

    const { rows: openInc } = await query(
      "SELECT id FROM incidents WHERE monitor_id=$1 AND status='open' LIMIT 1",
      [monitor.id]
    );
    if (!openInc[0]) {
      await query(
        'INSERT INTO incidents (monitor_id, user_id, title) VALUES ($1, $2, $3)',
        [monitor.id, userId, 'Payments Checkout API is down — HTTP 503: upstream PostgreSQL connection pool exhausted']
      );
    }

    // 2) Stream pillar: emit burst of correlated DB pool errors + alert event
    const errorMessages = [
      'PostgreSQL connection pool exhausted after 5000ms (active=50/50, waiting=118)',
      'SQLSTATE 53300: remaining connection slots are reserved for superuser roles',
      'POST /v1/checkout failed with HTTP 503 downstream of pg-primary-01',
      'Webhook dispatcher could not persist idempotency lock: DB pool timeout',
      'Retry queue backpressure rising on payments-api (queue_depth=412)',
    ];
    for (const msg of errorMessages) {
      await query(
        `INSERT INTO log_entries (user_id, service, level, message, meta)
         VALUES ($1, 'payments-api', 'error', $2, $3::jsonb)`,
        [userId, msg, JSON.stringify({ scenario, region: 'ap-south-1', pool: 'pg-primary-01' })]
      );
    }

    const { rows: rules } = await query(
      "SELECT id FROM alert_rules WHERE user_id=$1 AND service='payments-api' LIMIT 1",
      [userId]
    );
    let ruleId = rules[0]?.id;
    if (!ruleId) {
      const ruleIns = await query(
        `INSERT INTO alert_rules (user_id, name, service, level, threshold, window_seconds, last_triggered)
         VALUES ($1, 'Payments DB 5xx Spike', 'payments-api', 'error', 3, 300, NOW())
         RETURNING id`,
        [userId]
      );
      ruleId = ruleIns.rows[0].id;
    }
    const { rows: alertRows } = await query(
      'INSERT INTO alert_events (rule_id, user_id, count, notified) VALUES ($1, $2, $3, FALSE) RETURNING *',
      [ruleId, userId, errorMessages.length]
    );

    // 3) Relay pillar: create failed webhook delivery downstream of the outage
    const { rows: channels } = await query(
      "SELECT * FROM relay_channels WHERE user_id=$1 AND slug='billing-webhooks' LIMIT 1",
      [userId]
    );
    let channel = channels[0];
    if (!channel) {
      const chIns = await query(
        `INSERT INTO relay_channels (user_id, name, slug, description)
         VALUES ($1, 'Billing Webhooks', 'billing-webhooks', 'Checkout and ledger webhook stream')
         RETURNING *`,
        [userId]
      );
      channel = chIns.rows[0];
    }

    const { rows: listeners } = await query(
      'SELECT * FROM relay_listeners WHERE channel_id=$1 LIMIT 1',
      [channel.id]
    );
    let listener = listeners[0];
    if (!listener) {
      const lIns = await query(
        `INSERT INTO relay_listeners (channel_id, name, url, is_active)
         VALUES ($1, 'Ledger Accounting Service', 'https://ledger.vigil-demo.internal/webhooks/billing', TRUE)
         RETURNING *`,
        [channel.id]
      );
      listener = lIns.rows[0];
    }

    const { rows: evRows } = await query(
      `INSERT INTO relay_events (channel_id, event_type, payload, headers)
       VALUES ($1, 'invoice.payment_failed', $2::jsonb, $3::jsonb)
       RETURNING *`,
      [
        channel.id,
        JSON.stringify({ invoice_id: 'inv_sim_9042', service: 'payments-api', amount_cents: 49900 }),
        JSON.stringify({ 'x-vigil-simulated': 'true' }),
      ]
    );
    const relayEvent = evRows[0];

    await query(
      `INSERT INTO relay_deliveries (event_id, listener_id, status, attempts, http_status, error)
       VALUES ($1, $2, 'failed', 3, 502, 'HTTP 502 Bad Gateway while payments-api DB pool saturated')`,
      [relayEvent.id, listener.id]
    );

    // 4) Trigger autonomous LangGraph investigation via MCP
    const investigation = await aiClient.triggerInvestigation({
      userId,
      triggerType: 'simulated',
      triggerRefId: monitor.id,
      serviceName: 'payments-api',
      title: 'Cascading Payments Checkout 503 & Billing Webhook Failure',
      symptom: 'Watch monitor down (HTTP 503), Stream DB connection pool exhaustion burst, Relay billing-webhooks 502 failure',
      windowMinutes: 30,
    });

    if (!investigation) {
      return res.status(503).json({
        error: 'Simulated telemetry inserted, but AI service on port 8001 is unreachable.',
      });
    }

    return res.status(201).json({
      investigation,
      simulated: {
        monitor_id: monitor.id,
        logs_inserted: errorMessages.length,
        alert_event_id: alertRows[0]?.id,
        relay_event_id: relayEvent.id,
      },
    });
  } catch (err) {
    console.error('[simulateOutage]', err);
    return res.status(500).json({ error: 'Failed to run outage simulation' });
  }
}

module.exports = { simulateOutage };
