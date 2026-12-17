const crypto = require('crypto');
const axios = require('axios');
const { Queue } = require('bullmq');
const { query } = require('../config/db');
const aiClient = require('../services/aiClient');
const { safeHttpRequest } = require('../utils/ssrfGuard');
const { sendIncidentEscalation } = require('../services/email');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_ACTION_TYPES = new Set([
  'replay_relay_deliveries',
  'trigger_monitor_check',
  'create_maintenance_window',
  'escalate_incident_report',
]);

function constantTimeSecretMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sortJsonKeys(val) {
  if (Array.isArray(val)) return val.map(sortJsonKeys);
  if (val && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      out[k] = sortJsonKeys(val[k]);
    }
    return out;
  }
  return val;
}

function canonicalJson(val) {
  return JSON.stringify(sortJsonKeys(val));
}

function computeProposalHash({
  investigationId,
  userId,
  actionType,
  targetId = '',
  payload = {},
  proposalVersion = 1,
}) {
  const canonical = {
    investigation_id: String(investigationId),
    user_id: String(userId),
    action_type: String(actionType),
    target_id: String(targetId || ''),
    payload: payload || {},
    proposal_version: Number(proposalVersion || 1),
  };
  return crypto.createHash('sha256').update(canonicalJson(canonical), 'utf8').digest('hex');
}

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
      mode = 'pipeline',
    } = req.body || {};

    if (!title || String(title).trim().length < 3) {
      return res.status(400).json({ error: 'title is required (min 3 chars)' });
    }
    const safeMode = mode === 'agent' ? 'agent' : 'pipeline';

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
      mode: safeMode,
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

// ── 1-Click Cascading Outage Simulator (Demo-only, gated by ENABLE_DEMO=true) ─
exports.simulateOutage = async (req, res) => {
  if (process.env.NODE_ENV === 'production' || process.env.ENABLE_DEMO !== 'true') {
    return res.status(404).json({ error: 'Demo outage simulator is disabled' });
  }
  const { simulateOutage } = require('../services/demoOutage');
  return simulateOutage(req, res);
};

// ── Internal Callback Executed ONLY After Human Approval ──────────
exports.executeInternalAction = async (req, res) => {
  const { INTERNAL_SECRET } = aiClient.getAiConfig();
  const provided = req.headers['x-internal-secret'];
  if (!constantTimeSecretMatch(provided, INTERNAL_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized internal action callback' });
  }

  const {
    user_id,
    investigation_id,
    execution_key,
    proposal_hash,
    proposal_version = 1,
    action_type,
    target_id,
    payload = {},
  } = req.body || {};

  // 1-2) Require valid investigation_id and action_type
  if (!investigation_id || !UUID_RE.test(String(investigation_id))) {
    return res.status(400).json({ error: 'Valid investigation_id UUID is required' });
  }
  if (!action_type || !ALLOWED_ACTION_TYPES.has(action_type)) {
    return res.status(400).json({ error: `Disallowed or missing action_type: ${action_type}` });
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ error: 'payload must be a JSON object' });
  }

  let execKey = execution_key ? String(execution_key).trim() : '';

  try {
    // 3) Load persisted investigation from PostgreSQL
    const { rows: invRows } = await query(
      `SELECT id, user_id, status, proposed_action, execution_key, action_result,
              proposal_version, proposal_hash, canonical_proposal, decided_by, decided_at
       FROM ai_investigations WHERE id=$1 LIMIT 1`,
      [investigation_id]
    );
    const inv = invRows[0];
    if (!inv) {
      return res.status(404).json({ error: 'Investigation not found' });
    }

    // 4) Verify owner (never trust caller-supplied user_id over persisted owner)
    const trustedUserId = String(inv.user_id);
    if (user_id && String(user_id) !== trustedUserId) {
      return res.status(403).json({ error: 'Investigation owner mismatch' });
    }

    // 5) Verify investigation is in an approved/executing state (or return idempotent completed result)
    if (inv.status === 'completed' && inv.action_result) {
      return res.status(409).json({ error: 'Action already executed for this investigation', result: inv.action_result });
    }
    if (!['approved', 'executing'].includes(inv.status)) {
      return res.status(409).json({ error: `Investigation is not approved for execution (status=${inv.status})` });
    }

    // 6) Verify requested action_type matches stored proposed_action
    const storedProposal = inv.proposed_action || {};
    if (!storedProposal.action_type || storedProposal.action_type !== action_type) {
      return res.status(409).json({ error: 'Requested action_type does not match persisted proposed_action' });
    }

    // 7) Verify target_id matches stored proposed_action.target_id (when persisted target_id is set)
    if (storedProposal.target_id && String(target_id || '') !== String(storedProposal.target_id)) {
      return res.status(409).json({ error: 'Requested target_id does not match persisted proposed_action' });
    }

    // 8) Canonicalize and compare the complete payload + verify proposal_hash
    const storedPayload = storedProposal.payload && typeof storedProposal.payload === 'object' ? storedProposal.payload : {};
    if (canonicalJson(payload) !== canonicalJson(storedPayload)) {
      return res.status(409).json({ error: 'Requested payload does not match persisted approved proposal' });
    }
    const effectiveVersion = Number(inv.proposal_version || proposal_version || 1);
    const expectedHash = computeProposalHash({
      investigationId: investigation_id,
      userId: trustedUserId,
      actionType: storedProposal.action_type,
      targetId: storedProposal.target_id || '',
      payload: storedPayload,
      proposalVersion: effectiveVersion,
    });
    if (inv.proposal_hash && !constantTimeSecretMatch(inv.proposal_hash, expectedHash)) {
      return res.status(409).json({ error: 'Persisted proposal_hash integrity mismatch' });
    }
    if (proposal_hash && !constantTimeSecretMatch(proposal_hash, expectedHash)) {
      return res.status(409).json({ error: 'Requested proposal_hash does not match approved proposal' });
    }

    // 9) Verify execution_key consistency
    if (inv.execution_key) {
      if (execKey && execKey !== inv.execution_key) {
        return res.status(409).json({ error: 'Execution key mismatch' });
      }
      execKey = inv.execution_key;
    } else if (!execKey) {
      execKey = `exec-${investigation_id}`;
    }

    // 10) Durable atomic lease claim in `action_executions`
    const leaseOwner = `node-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    await query(
      `INSERT INTO action_executions (investigation_id, user_id, execution_key, action_type, target_id, status)
       VALUES ($1, $2, $3, $4, $5, 'pending')
       ON CONFLICT (investigation_id, execution_key) DO NOTHING`,
      [investigation_id, trustedUserId, execKey, action_type, String(target_id || '')]
    );

    const { rows: claimedRows } = await query(
      `UPDATE action_executions
       SET status = 'executing',
           attempt_count = attempt_count + 1,
           last_attempt_at = NOW(),
           started_at = COALESCE(started_at, NOW()),
           lease_owner = $3,
           lease_expires_at = NOW() + INTERVAL '60 seconds'
       WHERE investigation_id = $1
         AND execution_key = $2
         AND (
           status IN ('pending', 'execution_failed')
           OR (status = 'executing' AND lease_expires_at IS NOT NULL AND lease_expires_at < NOW())
         )
       RETURNING *`,
      [investigation_id, execKey, leaseOwner]
    );

    if (!claimedRows[0]) {
      const { rows: existingExec } = await query(
        'SELECT status, result FROM action_executions WHERE investigation_id=$1 AND execution_key=$2 LIMIT 1',
        [investigation_id, execKey]
      );
      if (existingExec[0]?.status === 'completed') {
        return res.status(409).json({
          error: 'Action already executed for this investigation',
          result: existingExec[0].result,
        });
      }
      if (existingExec[0]?.status === 'uncertain') {
        return res.status(409).json({
          error: 'Previous execution outcome is uncertain; manual reconciliation required',
        });
      }
      return res.status(409).json({ error: 'Execution already in progress' });
    }

    // Mark investigation as executing before external side effects
    await query(
      "UPDATE ai_investigations SET status='executing' WHERE id=$1 AND user_id=$2 AND status='approved'",
      [investigation_id, trustedUserId]
    );

    const completeExecution = async (resultObj) => {
      await query(
        `UPDATE action_executions
         SET status='completed', completed_at=NOW(), last_error=NULL, result=$3::jsonb
         WHERE investigation_id=$1 AND execution_key=$2`,
        [investigation_id, execKey, JSON.stringify(resultObj)]
      );
      return res.json(resultObj);
    };

    const failExecution = async (statusCode, errorMsg) => {
      await query(
        `UPDATE action_executions
         SET status='execution_failed', last_error=$3
         WHERE investigation_id=$1 AND execution_key=$2`,
        [investigation_id, execKey, String(errorMsg).slice(0, 500)]
      );
      return res.status(statusCode).json({ error: errorMsg });
    };

    if (action_type === 'replay_relay_deliveries') {
      const rawIds = Array.isArray(payload.event_ids) && payload.event_ids.length
        ? payload.event_ids
        : (target_id ? [target_id] : []);
      const eventIds = rawIds.map((id) => String(id).trim()).filter((id) => UUID_RE.test(id));
      if (!eventIds.length || eventIds.length > 50) {
        return failExecution(400, 'Valid event_ids (1..50 UUIDs) required');
      }

      const { rows: ownedEvents } = await query(
        `SELECT re.*
         FROM relay_events re
         JOIN relay_channels rc ON rc.id = re.channel_id
         WHERE re.id = ANY($1::uuid[]) AND rc.user_id = $2`,
        [eventIds, trustedUserId]
      );
      if (ownedEvents.length !== eventIds.length) {
        return failExecution(404, 'One or more relay events not found for user');
      }

      const { deliverOnce } = require('./relay');
      let updatedCount = 0;
      let failedCount = 0;
      let simulatedUsed = false;

      for (const ev of ownedEvents) {
        const { rows: listeners } = await query(
          'SELECT * FROM relay_listeners WHERE channel_id=$1 AND is_active=TRUE',
          [ev.channel_id]
        );
        for (const listener of listeners) {
          const isDemoListener = String(listener.url).includes('vigil-demo.internal');
          if (isDemoListener) {
            if (process.env.ENABLE_DEMO === 'true' && process.env.NODE_ENV !== 'production') {
              simulatedUsed = true;
              const { rows } = await query(
                `UPDATE relay_deliveries
                 SET status='delivered', http_status=200, attempts=attempts+1, error=NULL, delivered_at=NOW()
                 WHERE event_id=$1 AND listener_id=$2 AND status IN ('failed', 'retrying')
                 RETURNING id`,
                [ev.id, listener.id]
              );
              updatedCount += rows.length;
            } else {
              failedCount += 1;
            }
            continue;
          }

          const { rows: delRows } = await query(
            'SELECT attempts FROM relay_deliveries WHERE event_id=$1 AND listener_id=$2 LIMIT 1',
            [ev.id, listener.id]
          );
          const nextAttempt = Number(delRows[0]?.attempts || 0) + 1;
          const resDelivery = await deliverOnce(ev, listener, nextAttempt);
          if (resDelivery.delivered) updatedCount += 1;
          else failedCount += 1;
        }
      }

      if (simulatedUsed) {
        await query(
          `UPDATE monitors SET last_status='up', last_response_ms=48, last_checked_at=NOW()
           WHERE user_id=$1 AND url='https://payments.vigil-demo.internal/checkout'`,
          [trustedUserId]
        );
        await query(
          `UPDATE incidents SET status='resolved', resolved_at=NOW(),
           duration_seconds=GREATEST(1, EXTRACT(EPOCH FROM (NOW()-started_at))::int)
           WHERE user_id=$1 AND status='open'
             AND monitor_id IN (SELECT id FROM monitors WHERE user_id=$1 AND url='https://payments.vigil-demo.internal/checkout')`,
          [trustedUserId]
        );
      }

      if (updatedCount === 0 && failedCount > 0) {
        return failExecution(502, `Relay redelivery failed for all ${failedCount} listener(s)`);
      }

      return completeExecution({
        action_type,
        replayed_events: eventIds,
        deliveries_recovered: updatedCount,
        deliveries_failed: failedCount,
      });
    }

    if (action_type === 'trigger_monitor_check') {
      const monId = String(payload.monitor_id || target_id || '').trim();
      if (!UUID_RE.test(monId)) {
        return failExecution(400, 'Valid monitor_id UUID is required');
      }
      const { rows } = await query(
        'SELECT * FROM monitors WHERE id=$1 AND user_id=$2 LIMIT 1',
        [monId, trustedUserId]
      );
      if (!rows[0]) return failExecution(404, 'Monitor not found');

      if (String(rows[0].url).includes('vigil-demo.internal')) {
        await query(
          "UPDATE monitors SET last_status='up', last_response_ms=42, last_checked_at=NOW() WHERE id=$1 AND user_id=$2",
          [monId, trustedUserId]
        );
        await query(
          "INSERT INTO monitor_results (monitor_id, is_up, status_code, response_ms) VALUES ($1, TRUE, 200, 42)",
          [monId]
        );
        await query(
          `UPDATE incidents SET status='resolved', resolved_at=NOW(),
           duration_seconds=GREATEST(1, EXTRACT(EPOCH FROM (NOW()-started_at))::int)
           WHERE monitor_id=$1 AND user_id=$2 AND status='open'`,
          [monId, trustedUserId]
        );
        return completeExecution({ action_type, monitor_id: monId, status: 'recovered_simulated' });
      }

      const { createRedisConnection } = require('../config/redis');
      const pingQueue = new Queue('monitor-pings', { connection: createRedisConnection() });
      await pingQueue.add('ping', { monitorId: monId }, { removeOnComplete: true, removeOnFail: true });
      await pingQueue.close();
      return completeExecution({ action_type, monitor_id: monId, status: 'queued_ping' });
    }

    if (action_type === 'create_maintenance_window') {
      const monId = String(payload.monitor_id || target_id || '').trim();
      if (!UUID_RE.test(monId)) {
        return failExecution(400, 'Valid monitor_id UUID is required');
      }
      const { rows: ownedMonitor } = await query(
        'SELECT id FROM monitors WHERE id=$1 AND user_id=$2 LIMIT 1',
        [monId, trustedUserId]
      );
      if (!ownedMonitor[0]) {
        return failExecution(404, 'Monitor not found');
      }
      const durationMinutes = Math.max(1, Math.min(Number(payload.duration_minutes || 30), 1440));
      const title = String(payload.title || 'AI-approved suppression window').slice(0, 200);
      const { rows } = await query(
        `INSERT INTO maintenance_windows (monitor_id, user_id, title, starts_at, ends_at)
         VALUES ($1, $2, $3, NOW(), NOW() + ($4 || ' minutes')::interval)
         RETURNING id`,
        [monId, trustedUserId, title, String(durationMinutes)]
      );
      return completeExecution({ action_type, window_id: rows[0]?.id, monitor_id: monId, duration_minutes: durationMinutes });
    }

    if (action_type === 'escalate_incident_report') {
      const targetLabel = String(req.body?.target_label || payload.service_name || 'incident').slice(0, 255);
      const serviceName = String(payload.service_name || '').slice(0, 255);

      const [{ rows: nsRows }, { rows: userRows }] = await Promise.all([
        query('SELECT slack_webhook_url FROM notification_settings WHERE user_id=$1 LIMIT 1', [trustedUserId]),
        query('SELECT email, name FROM users WHERE id=$1 LIMIT 1', [trustedUserId]),
      ]);

      let slackSent = false;
      let slackAttempts = 0;
      let slackError = null;
      const slackUrl = nsRows[0]?.slack_webhook_url;
      let configuredCount = 0;
      let deliveredCount = 0;

      if (slackUrl) {
        configuredCount += 1;
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          slackAttempts = attempt;
          try {
            await safeHttpRequest(slackUrl, {
              method: 'POST',
              data: {
                text: `:rotating_light: *VIGIL-AI Escalation* — ${targetLabel}\nInvestigation: \`${investigation_id || 'N/A'}\` | Service: \`${serviceName || 'unknown'}\``,
              },
              timeout: 5000,
              maxContentLength: 64 * 1024,
            });
            slackSent = true;
            slackError = null;
            deliveredCount += 1;
            break;
          } catch (postErr) {
            slackError = postErr.message;
          }
        }
      }

      let emailSent = false;
      let emailError = null;
      const smtpConfigured = Boolean(process.env.SMTP_HOST);
      if (smtpConfigured && userRows[0]?.email) {
        configuredCount += 1;
        try {
          const emailRes = await sendIncidentEscalation(userRows[0], {
            investigationId: investigation_id,
            serviceName,
            targetLabel,
          });
          emailSent = Boolean(emailRes?.sent);
          if (emailSent) deliveredCount += 1;
          else emailError = emailRes?.reason || 'smtp_not_sent';
        } catch (errMail) {
          emailError = errMail.message;
        }
      }

      if (configuredCount === 0) {
        return failExecution(422, 'no_destination_configured: configure Slack webhook or SMTP email');
      }
      if (deliveredCount === 0) {
        return failExecution(502, `Escalation failed across all ${configuredCount} destination(s)`);
      }

      const escalationStatus = deliveredCount === configuredCount ? 'delivered' : 'partially_delivered';
      return completeExecution({
        action_type,
        status: escalationStatus,
        target_label: targetLabel,
        slack_sent: slackSent,
        slack_attempts: slackAttempts,
        slack_error: slackError,
        email_sent: emailSent,
        email_error: emailError,
      });
    }
  } catch (err) {
    console.error('[executeInternalAction]', err);
    res.status(500).json({ error: 'Internal action execution failed' });
  }
};

