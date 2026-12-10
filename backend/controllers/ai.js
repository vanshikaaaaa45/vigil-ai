const { Queue } = require('bullmq');
const { query } = require('../config/db');
const { createRedisConnection } = require('../config/redis');
const aiClient = require('../services/aiClient');

const handleProxyError = (res, err, fallbackMsg) => {
  if (err.response) {
    return res.status(err.response.status).json(err.response.data || { error: fallbackMsg });
  }
  console.error('[ai-controller]', err.message);
  return res.status(503).json({
    error: `${fallbackMsg} (AI service offline at ${aiClient.getAiConfig().AI_SERVICE_URL})`,
  });
};

exports.status = async (req, res) => {
  try {
    const data = await aiClient.getAiStatusAndTools();
    res.json({ online: true, ...data });
  } catch (err) {
    res.json({
      online: false,
      error: err.message,
      tools: { count: 0, tools: [] },
    });
  }
};

exports.list = async (req, res) => {
  try {
    const userId = req.dataUserId || req.user.id;
    const data = await aiClient.listInvestigations(
      userId,
      req.query.status || '',
      Number(req.query.limit || 25)
    );
    res.json(data);
  } catch (err) {
    handleProxyError(res, err, 'Failed to load AI investigations');
  }
};

exports.get = async (req, res) => {
  try {
    const userId = req.dataUserId || req.user.id;
    const data = await aiClient.getInvestigation(userId, req.params.id);
    res.json(data);
  } catch (err) {
    handleProxyError(res, err, 'Failed to load investigation');
  }
};

exports.investigate = async (req, res) => {
  try {
    const userId = req.dataUserId || req.user.id;
    const {
      title,
      service_name = null,
      symptom = '',
      trigger_type = 'manual',
      trigger_ref_id = null,
      window_minutes = 60,
    } = req.body || {};

    if (!title || String(title).trim().length < 3) {
      return res.status(400).json({ error: 'title is required (min 3 chars)' });
    }

    const io = req.app.get('io');
    if (io) aiClient.setSocketIo(io);

    const data = await aiClient.triggerInvestigation({
      userId,
      triggerType: trigger_type,
      triggerRefId: trigger_ref_id,
      serviceName: service_name,
      title: String(title).trim(),
      symptom: String(symptom || ''),
      windowMinutes: Number(window_minutes || 60),
    });

    if (!data) {
      return res.status(503).json({ error: 'AI investigation service is unreachable' });
    }
    res.status(201).json(data);
  } catch (err) {
    handleProxyError(res, err, 'Failed to start AI investigation');
  }
};

exports.approve = async (req, res) => {
  try {
    const userId = req.dataUserId || req.user.id;
    const { decision, comment = '' } = req.body || {};
    if (!['approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be approved or rejected' });
    }

    const io = req.app.get('io');
    if (io) aiClient.setSocketIo(io);

    const data = await aiClient.approveInvestigation(userId, req.params.id, {
      decision,
      comment: String(comment || ''),
      decidedBy: req.user.id,
    });
    res.json(data);
  } catch (err) {
    handleProxyError(res, err, 'Failed to process approval');
  }
};

// ── 1-Click Cascading Outage Simulator (Watch + Stream + Relay + AI) ─
exports.simulateOutage = async (req, res) => {
  try {
    const userId = req.dataUserId || req.user.id;
    const scenario = (req.body?.scenario || 'checkout_db_cascade').trim();
    const io = req.app.get('io');
    if (io) aiClient.setSocketIo(io);

    // 1) Watch pillar: find/create Payments Checkout API monitor & record 503 failure
    const monitorUrl = 'https://payments.vigil-demo.internal/checkout';
    let { rows: mons } = await query(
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

    let { rows: rules } = await query(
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
    let { rows: channels } = await query(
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

    let { rows: listeners } = await query(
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

    res.status(201).json({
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
    res.status(500).json({ error: 'Failed to run outage simulation' });
  }
};

// ── Internal Callback Executed ONLY After Human Approval ──────────
exports.executeInternalAction = async (req, res) => {
  const { INTERNAL_SECRET } = aiClient.getAiConfig();
  const provided = req.headers['x-internal-secret'];
  if (!provided || provided !== INTERNAL_SECRET) {
    return res.status(401).json({ error: 'Unauthorized internal action callback' });
  }

  try {
    const { user_id, action_type, target_id, payload = {} } = req.body || {};
    if (!user_id || !action_type) {
      return res.status(400).json({ error: 'user_id and action_type are required' });
    }

    if (action_type === 'replay_relay_deliveries') {
      const eventIds = Array.isArray(payload.event_ids) && payload.event_ids.length
        ? payload.event_ids
        : (target_id ? [target_id] : []);

      let updatedCount = 0;
      for (const eid of eventIds) {
        const { rows } = await query(
          `UPDATE relay_deliveries rd
           SET status='delivered', http_status=200, attempts=attempts+1, error=NULL, delivered_at=NOW()
           FROM relay_events re
           JOIN relay_channels rc ON rc.id = re.channel_id
           WHERE rd.event_id = re.id
             AND re.id = $1
             AND rc.user_id = $2
             AND rd.status IN ('failed', 'retrying')
           RETURNING rd.id`,
          [eid, user_id]
        );
        updatedCount += rows.length;
      }

      // Also recover simulated monitor if part of the cascade
      await query(
        `UPDATE monitors SET last_status='up', last_response_ms=48, last_checked_at=NOW()
         WHERE user_id=$1 AND url='https://payments.vigil-demo.internal/checkout'`,
        [user_id]
      );
      await query(
        `UPDATE incidents SET status='resolved', resolved_at=NOW(),
         duration_seconds=GREATEST(1, EXTRACT(EPOCH FROM (NOW()-started_at))::int)
         WHERE user_id=$1 AND status='open'
           AND monitor_id IN (SELECT id FROM monitors WHERE user_id=$1 AND url='https://payments.vigil-demo.internal/checkout')`,
        [user_id]
      );

      return res.json({
        action_type,
        replayed_events: eventIds,
        deliveries_recovered: updatedCount,
      });
    }

    if (action_type === 'trigger_monitor_check') {
      const monId = payload.monitor_id || target_id;
      const { rows } = await query(
        'SELECT * FROM monitors WHERE id=$1 AND user_id=$2 LIMIT 1',
        [monId, user_id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'Monitor not found' });

      if (String(rows[0].url).includes('vigil-demo.internal')) {
        await query(
          "UPDATE monitors SET last_status='up', last_response_ms=42, last_checked_at=NOW() WHERE id=$1",
          [monId]
        );
        await query(
          "INSERT INTO monitor_results (monitor_id, is_up, status_code, response_ms) VALUES ($1, TRUE, 200, 42)",
          [monId]
        );
        await query(
          `UPDATE incidents SET status='resolved', resolved_at=NOW(),
           duration_seconds=GREATEST(1, EXTRACT(EPOCH FROM (NOW()-started_at))::int)
           WHERE monitor_id=$1 AND status='open'`,
          [monId]
        );
        return res.json({ action_type, monitor_id: monId, status: 'recovered_simulated' });
      }

      const pingQueue = new Queue('monitor-pings', { connection: createRedisConnection() });
      await pingQueue.add('ping', { monitorId: monId }, { removeOnComplete: true, removeOnFail: true });
      await pingQueue.close();
      return res.json({ action_type, monitor_id: monId, status: 'queued_ping' });
    }

    if (action_type === 'create_maintenance_window') {
      const monId = payload.monitor_id || target_id;
      const { rows } = await query(
        `INSERT INTO maintenance_windows (monitor_id, user_id, title, starts_at, ends_at)
         VALUES ($1, $2, 'AI-approved suppression window', NOW(), NOW() + INTERVAL '30 minutes')
         RETURNING id`,
        [monId, user_id]
      );
      return res.json({ action_type, window_id: rows[0]?.id });
    }

    return res.json({ action_type, status: 'acknowledged' });
  } catch (err) {
    console.error('[executeInternalAction]', err);
    res.status(500).json({ error: 'Internal action execution failed' });
  }
};

