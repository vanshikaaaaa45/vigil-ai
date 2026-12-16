const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getGuardConfig() {
  return {
    rateLimitPerMin: Number(process.env.AI_USER_RATE_LIMIT_PER_MIN || 10),
    cooldownSeconds: Number(process.env.AI_SERVICE_COOLDOWN_SECONDS || 300),
    dailyBudget: Number(process.env.AI_DAILY_BUDGET_PER_USER || 50),
  };
}

/**
 * Enforce per-user rate limits, daily LLM budget, per-service cooldown, and
 * open-investigation deduplication (merging repeat triggers into the open investigation).
 */
async function checkAndRecordTrigger(
  { userId, triggerType = 'manual', triggerRefId = null, serviceName = null, title = '', symptom = '' },
  deps = {}
) {
  const dbQuery = deps.query || require('../config/db').query;
  const redisClient = deps.redis !== undefined ? deps.redis : require('../config/redis').redis;
  const cfg = getGuardConfig();
  const uid = String(userId);
  const isAutomated = !['manual', 'simulated'].includes(triggerType);

  // 1) Daily budget per user
  const dayKey = new Date().toISOString().slice(0, 10);
  const budgetKey = `ai:budget:${uid}:${dayKey}`;
  if (redisClient) {
    const currentBudget = Number((await redisClient.get(budgetKey)) || 0);
    if (currentBudget >= cfg.dailyBudget) {
      return { allowed: false, reason: 'daily_budget_exceeded' };
    }
  }

  // 2) Per-user rate limit (per minute)
  const rateKey = `ai:rate:${uid}`;
  if (redisClient) {
    const currentRate = await redisClient.incr(rateKey);
    if (currentRate === 1) {
      await redisClient.expire(rateKey, 60);
    }
    if (currentRate > cfg.rateLimitPerMin) {
      return { allowed: false, reason: 'rate_limited' };
    }
  }

  // 3) Deduplicate into open investigation for automated triggers
  if (isAutomated && (serviceName || triggerRefId)) {
    const refUuid = triggerRefId && UUID_RE.test(String(triggerRefId)) ? String(triggerRefId) : null;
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
    } catch (err) {
      console.warn('[aiTriggerGuard] open-investigation dedupe check failed:', err.message);
    }
  }

  // 4) Per-service cooldown for automated triggers
  if (isAutomated && redisClient) {
    const svcKey = (serviceName || triggerRefId || 'default').toString().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    const cooldownKey = `ai:cooldown:${uid}:${svcKey}`;
    const acquired = await redisClient.set(cooldownKey, '1', 'EX', cfg.cooldownSeconds, 'NX');
    if (!acquired) {
      return { allowed: false, reason: 'service_cooldown' };
    }
  }

  // 5) Record budget usage
  if (redisClient) {
    const used = await redisClient.incr(budgetKey);
    if (used === 1) {
      await redisClient.expire(budgetKey, 86400);
    }
  }

  return { allowed: true };
}

module.exports = {
  checkAndRecordTrigger,
  getGuardConfig,
};
