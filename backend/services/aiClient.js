const axios = require('axios');

const AI_SERVICE_URL = (process.env.AI_SERVICE_URL || 'http://localhost:8001').replace(/\/$/, '');
const INTERNAL_SECRET = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-secret-change-me';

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

async function triggerInvestigation({
  userId,
  triggerType = 'manual',
  triggerRefId = null,
  serviceName = null,
  title,
  symptom = '',
  windowMinutes = 60,
}) {
  try {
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
      },
      { timeout: 25_000 }
    );
    emitInvestigationEvent(userId, data);
    return data;
  } catch (err) {
    console.warn('[vigil-ai] triggerInvestigation skipped:', err.response?.data || err.message);
    return null;
  }
}

async function listInvestigations(userId, status = '', limit = 25) {
  const params = { user_id: String(userId), limit };
  if (status) params.status = status;
  const { data } = await axios.get(`${AI_SERVICE_URL}/investigations`, { params, timeout: 10_000 });
  return data;
}

async function getInvestigation(userId, investigationId) {
  const { data } = await axios.get(`${AI_SERVICE_URL}/investigations/${investigationId}`, {
    params: { user_id: String(userId) },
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
    { timeout: 25_000 }
  );
  emitInvestigationEvent(userId, data);
  return data;
}

async function getAiStatusAndTools() {
  const [healthRes, toolsRes] = await Promise.all([
    axios.get(`${AI_SERVICE_URL}/health`, { timeout: 4_000 }),
    axios.get(`${AI_SERVICE_URL}/mcp/tools`, { timeout: 6_000 }),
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

