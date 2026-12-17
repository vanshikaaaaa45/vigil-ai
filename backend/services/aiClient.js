const axios = require('axios');
const { query } = require('../config/db');
const { sendSlack } = require('./email');
const { checkAndRecordTrigger } = require('./aiTriggerGuard');

const AI_SERVICE_URL = (process.env.AI_SERVICE_URL || 'http://localhost:8001').replace(/\/$/, '');
const INTERNAL_SECRET = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-secret-change-me';

function internalHeaders() {
  return { 'x-internal-secret': INTERNAL_SECRET };
}

let _io = null;

function setSocketIo(io) {
  _io = io;
}

function getAiConfig() {
  return { AI_SERVICE_URL, INTERNAL_SECRET };
}

function emitInvestigationEvent(userId, payload) {
  if (_io && userId) {
    _io.to(`user:${userId}`).emit('ai:investigation', payload);
  }
}

async function notifyHitlChannels(userId, investigation) {
  if (!investigation || investigation.status !== 'awaiting_approval') return;
  try {
    const { rows } = await query(
      'SELECT slack_webhook_url, discord_webhook_url FROM notification_settings WHERE user_id=$1 LIMIT 1',
      [userId]
    );
    const ns = rows[0];
    if (!ns) return;

    const appUrl = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
    const warRoomUrl = `${appUrl}/investigate`;
    const actionLabel = investigation.proposed_action?.target_label || 'Review remediation';
    const rootCause = String(investigation.root_cause || '').slice(0, 260);
    const pct = Math.round(Number(investigation.confidence || 0) * 100);

    if (ns.slack_webhook_url) {
      await sendSlack(
        ns.slack_webhook_url,
        `*AI SRE Approval Required* (${String(investigation.severity || 'high').toUpperCase()}, ${pct}% conf)\n` +
          `*Incident:* ${investigation.title}\n` +
          `*Root Cause:* ${rootCause}\n` +
          `*Proposed Fix:* ${actionLabel}\n` +
          `<${warRoomUrl}|Open AI War Room to Approve →>`,
        ':robot_face:'
      );
    }

    if (ns.discord_webhook_url) {
      const { safeHttpRequest } = require('../utils/ssrfGuard');
      await safeHttpRequest(ns.discord_webhook_url, {
        method: 'POST',
        timeout: 5000,
        maxContentLength: 64 * 1024,
        data: {
          embeds: [
            {
              title: `🤖 AI SRE Approval Required: ${investigation.title}`,
              description: `${rootCause}\n\n**Proposed Action:** ${actionLabel}\n[Open AI War Room](${warRoomUrl})`,
              color: 16351232,
              fields: [
                { name: 'Severity', value: String(investigation.severity || 'high').toUpperCase(), inline: true },
                { name: 'Confidence', value: `${pct}%`, inline: true },
                { name: 'Trigger', value: String(investigation.trigger_type || 'auto'), inline: true },
              ],
              footer: { text: 'VIGIL-AI Human-in-the-Loop Gate' },
              timestamp: new Date().toISOString(),
            },
          ],
        },
      });
    }
  } catch (err) {
    console.warn('[vigil-ai] HITL webhook notify failed:', err.message);
  }
}

async function triggerInvestigation({
  userId,
  triggerType = 'manual',
  triggerRefId = null,
  serviceName = null,
  title,
  symptom = '',
  windowMinutes = 60,
  mode = 'pipeline',
}) {
  try {
    const guard = await checkAndRecordTrigger({
      userId,
      triggerType,
      triggerRefId,
      serviceName,
      title,
      symptom,
    });
    if (!guard.allowed) {
      return {
        skipped: true,
        reason: guard.reason,
        merged_investigation_id: guard.merged_investigation_id || null,
        merge_count: guard.merge_count || 0,
      };
    }

    const { data } = await axios.post(
      `${AI_SERVICE_URL}/investigate`,
      {
        user_id: String(userId),
        trigger_type: triggerType,
        trigger_ref_id: triggerRefId ? String(triggerRefId) : null,
        service_name: serviceName || null,
        title,
        symptom,
        window_minutes: windowMinutes,
        mode,
      },
      { headers: internalHeaders(), timeout: 25_000 }
    );
    emitInvestigationEvent(userId, data);
    notifyHitlChannels(userId, data).catch(() => {});
    return data;
  } catch (err) {
    console.warn('[vigil-ai] triggerInvestigation skipped:', err.response?.data || err.message);
    return null;
  }
}

async function listInvestigations(userId, status = '', limit = 25) {
  const params = { user_id: String(userId), limit };
  if (status) params.status = status;
  const { data } = await axios.get(`${AI_SERVICE_URL}/investigations`, {
    params,
    headers: internalHeaders(),
    timeout: 10_000,
  });
  return data;
}

async function getInvestigation(userId, investigationId) {
  const { data } = await axios.get(`${AI_SERVICE_URL}/investigations/${investigationId}`, {
    params: { user_id: String(userId) },
    headers: internalHeaders(),
    timeout: 10_000,
  });
  return data;
}

async function approveInvestigation(userId, investigationId, { decision, comment = '', decidedBy = null }) {
  const { data } = await axios.post(
    `${AI_SERVICE_URL}/investigations/${investigationId}/approve`,
    {
      user_id: String(userId),
      decision,
      comment,
      decided_by: decidedBy ? String(decidedBy) : String(userId),
    },
    { headers: internalHeaders(), timeout: 25_000 }
  );
  emitInvestigationEvent(userId, data);
  return data;
}

async function getAiStatusAndTools() {
  const [healthRes, toolsRes] = await Promise.all([
    axios.get(`${AI_SERVICE_URL}/health`, { timeout: 4_000 }),
    axios.get(`${AI_SERVICE_URL}/mcp/tools`, { headers: internalHeaders(), timeout: 6_000 }),
  ]);
  return {
    health: healthRes.data,
    tools: toolsRes.data,
  };
}

module.exports = {
  setSocketIo,
  getAiConfig,
  triggerInvestigation,
  listInvestigations,
  getInvestigation,
  approveInvestigation,
  getAiStatusAndTools,
};

