const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RESERVE_LUA_SCRIPT = `
local rateKey = KEYS[1]
local budgetKey = KEYS[2]
local cooldownKey = KEYS[3]

local rateLimit = tonumber(ARGV[1])
local dailyBudget = tonumber(ARGV[2])
local cooldownSec = tonumber(ARGV[3])
local isAutomated = tonumber(ARGV[4])

local curBudget = tonumber(redis.call('GET', budgetKey) or '0')
if curBudget >= dailyBudget then
  return 'daily_budget_exceeded'
end

local curRate = tonumber(redis.call('GET', rateKey) or '0')
if curRate >= rateLimit then
  return 'rate_limited'
end

if isAutomated == 1 and redis.call('EXISTS', cooldownKey) == 1 then
  return 'service_cooldown'
end

local newRate = redis.call('INCR', rateKey)
if newRate == 1 then
  redis.call('EXPIRE', rateKey, 60)
end

local newBudget = redis.call('INCR', budgetKey)
if newBudget == 1 then
  redis.call('EXPIRE', budgetKey, 86400)
end

if isAutomated == 1 then
  redis.call('SET', cooldownKey, '1', 'EX', cooldownSec)
end

return 'allowed'
`;

function getGuardConfig() {
  return {
    rateLimitPerMin: Number(process.env.AI_USER_RATE_LIMIT_PER_MIN || 10),
    cooldownSeconds: Number(process.env.AI_SERVICE_COOLDOWN_SECONDS || 300),
    dailyBudget: Number(process.env.AI_DAILY_BUDGET_PER_USER || 50),
  };
}

function advisoryLockKey(uid, svcKey) {
  const digest = crypto.createHash('sha256').update(`${uid}:${svcKey}`).digest();
  return digest.readInt32BE(0);
}

/**
 * Enforce atomic per-user rate limits, daily LLM budget, per-service cooldown, and
 * open-investigation deduplication. Fails closed if Redis or PostgreSQL is unavailable.
 */
async function checkAndRecordTrigger(
  { userId, triggerType = 'manual', triggerRefId = null, serviceName = null, title = '', symptom = '' },
  deps = {}
) {
  const dbQuery = deps.query || require('../config/db').query;
  const redisClient = deps.redis !== undefined ? deps.redis : require('../config/redis').redis;
  const cfg = getGuardConfig();
  const uid = String(userId || '').trim();
  if (!uid) {
    return { allowed: false, reason: 'missing_user_id' };
  }
  if (!redisClient) {
    return { allowed: false, reason: 'redis_unavailable' };
  }

  const isAutomated = !['manual', 'simulated'].includes(triggerType);
  const svcKey = (serviceName || triggerRefId || 'default').toString().toLowerCase().replace(/[^a-z0-9_-]/g, '_');

  // 1) Open-investigation deduplication with advisory lock (fail-closed on DB error)
  if (isAutomated && (serviceName || triggerRefId)) {
    const refUuid = triggerRefId && UUID_RE.test(String(triggerRefId)) ? String(triggerRefId) : null;
    try {
      await dbQuery('SELECT pg_advisory_lock($1)', [advisoryLockKey(uid, svcKey)]);
      try {
        const { rows } = await dbQuery(
          `SELECT id, merge_count, status
           FROM ai_investigations
           WHERE user_id = $1
             AND status IN ('investigating', 'awaiting_approval')
             AND (
               ($2::text IS NOT NULL AND service_name = $2)
               OR ($3::uuid IS NOT NULL AND trigger_ref_id = $3::uuid)
             )
           ORDER BY created_at DESC
           LIMIT 1`,
          [uid, serviceName || null, refUuid]
        );

        if (rows[0]) {
          const mergeEntry = JSON.stringify([
            {
              step: 'merged_trigger',
              at: new Date().toISOString(),
              detail: `Merged repeat ${triggerType} trigger: ${String(title || symptom).slice(0, 160)}`,
            },
          ]);
          const updated = await dbQuery(
            `UPDATE ai_investigations
             SET merge_count = merge_count + 1,
                 timeline = timeline || $2::jsonb
             WHERE id = $1 AND user_id = $3
             RETURNING id, merge_count, status`,
            [rows[0].id, mergeEntry, uid]
          );
          return {
            allowed: false,
            reason: 'merged_into_open',
            merged_investigation_id: updated.rows[0]?.id || rows[0].id,
            merge_count: updated.rows[0]?.merge_count ?? (rows[0].merge_count + 1),
          };
        }
      } finally {
        await dbQuery('SELECT pg_advisory_unlock($1)', [advisoryLockKey(uid, svcKey)]).catch(() => {});
      }
    } catch (err) {
      console.error('[aiTriggerGuard] DB dedupe check failed (fail-closed):', err.message);
      return { allowed: false, reason: 'db_unavailable' };
    }
  }

  // 2) Atomic Redis Lua reservation (rate limit + daily budget + cooldown)
  const dayKey = new Date().toISOString().slice(0, 10);
  const rateKey = `ai:rate:${uid}`;
  const budgetKey = `ai:budget:${uid}:${dayKey}`;
  const cooldownKey = `ai:cooldown:${uid}:${svcKey}`;

  try {
    const decision = await redisClient.eval(
      RESERVE_LUA_SCRIPT,
      3,
      rateKey,
      budgetKey,
      cooldownKey,
      String(cfg.rateLimitPerMin),
      String(cfg.dailyBudget),
      String(cfg.cooldownSeconds),
      isAutomated ? '1' : '0'
    );
    if (decision !== 'allowed') {
      return { allowed: false, reason: String(decision) };
    }
  } catch (err) {
    console.error('[aiTriggerGuard] Redis reservation failed (fail-closed):', err.message);
    return { allowed: false, reason: 'redis_unavailable' };
  }

  return { allowed: true };
}

module.exports = {
  checkAndRecordTrigger,
  getGuardConfig,
  RESERVE_LUA_SCRIPT,
};
