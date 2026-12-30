// alert-engine.js —— 告警判定核心（供常驻扫描器与 /api/agent/alerts/scan 共用）
// 设计要点：
// 1) 一切时间由 MySQL 的 NOW() 计算，不受 Node 时区影响；
// 2) 同一规则+设备最多一条未恢复告警（alerts.dedupe_key 唯一索引兜底）；
// 3) 条件不再满足时自动恢复，恢复后释放 dedupe_key，下次异常才会新建。
'use strict';

const NODE_IDS = ['node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6', 'node_7'];
const ALL_DEVICES = ['dust', ...NODE_IDS];
const METRIC_COLUMNS = new Set([
  'temperature', 'humidity', 'co2', 'ch2o', 'tvoc', 'pm25', 'pm10', 'adc1',
]);

const OPERATORS = {
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
  eq: (a, b) => Number(a) === Number(b),
};

function dustDeviceId() {
  return process.env.DUST_DEVICE_ID || 'NBIOT_BC26';
}

async function latestFor(pool, deviceId) {
  const isDust = deviceId === 'dust';
  const table = isDust ? 'device_dust' : 'device_lora';
  const key = isDust ? 'device_id' : 'node_id';
  const value = isDust ? dustDeviceId() : deviceId;
  // table / key 来自常量白名单，不是外部输入
  const [rows] = await pool.execute(
    `SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_seconds ` +
    `FROM ${table} WHERE ${key} = ? ORDER BY created_at DESC LIMIT 1`,
    [value],
  );
  return rows.length ? rows[0] : null;
}

function evaluate(rule, latest) {
  const compare = OPERATORS[rule.operator];
  if (!compare) return { matched: false, skipped: 'unknown operator' };

  if (rule.metric === 'offline') {
    // 没有任何记录也视为离线
    if (!latest) return { matched: true, value: null };
    const ageMinutes = Number(latest.age_seconds) / 60;
    return {
      matched: compare(ageMinutes, Number(rule.threshold)),
      value: Number(ageMinutes.toFixed(1)),
    };
  }

  if (!METRIC_COLUMNS.has(rule.metric)) return { matched: false, skipped: 'unknown metric' };
  if (!latest) return { matched: false };
  const raw = latest[rule.metric];
  if (raw === null || raw === undefined) return { matched: false };
  const value = Number(raw);
  if (!Number.isFinite(value)) return { matched: false };
  return { matched: compare(value, Number(rule.threshold)), value };
}

async function upsertAlert(pool, rule, deviceId, value) {
  const [result] = await pool.execute(
    `INSERT INTO alerts (rule_id, device_id, metric, level, status, dedupe_key, trigger_value, threshold, first_seen, last_seen)
     VALUES (?, ?, ?, ?, 'open', ?, ?, ?, NOW(), NOW())
     ON DUPLICATE KEY UPDATE
       last_seen = NOW(),
       occurrences = occurrences + 1,
       trigger_value = VALUES(trigger_value),
       level = VALUES(level)`,
    [rule.id, deviceId, rule.metric, rule.level, `${rule.id}:${deviceId}`, value, Number(rule.threshold)],
  );
  // affectedRows: 1=新建, 2=更新已有（MySQL 约定）
  return result.affectedRows === 1 ? 'opened' : 'updated';
}

async function resolveAlert(pool, ruleId, deviceId) {
  const [result] = await pool.execute(
    `UPDATE alerts SET status = 'resolved', resolved_at = NOW(), dedupe_key = NULL
     WHERE rule_id = ? AND device_id = ? AND status <> 'resolved'`,
    [ruleId, deviceId],
  );
  return result.affectedRows;
}

/**
 * 执行一轮扫描。
 * @param {object} pool mysql2/promise 连接池
 * @param {{pending?: Map<string, number>, logger?: Console}} options
 *   pending 用于 duration_sec 的跨轮次计时；扫描器须复用同一个 Map
 */
async function scanOnce(pool, options = {}) {
  const logger = options.logger || console;
  const pending = options.pending instanceof Map ? options.pending : new Map();
  const startedAt = Date.now();
  const summary = { rules: 0, devices: 0, opened: 0, updated: 0, resolved: 0, errors: 0 };

  const [rules] = await pool.execute('SELECT * FROM alert_rules WHERE enabled = 1');
  summary.rules = rules.length;

  const deviceSet = new Set();
  for (const rule of rules) {
    if (rule.device_id === '*') ALL_DEVICES.forEach((d) => deviceSet.add(d));
    else deviceSet.add(rule.device_id);
  }
  // 已有未恢复告警的设备也要扫，才能判断是否该恢复
  const [openRows] = await pool.execute("SELECT DISTINCT device_id FROM alerts WHERE status <> 'resolved'");
  openRows.forEach((row) => deviceSet.add(row.device_id));

  // 确认后的冷却期：这段时间内不重建同一规则+设备的告警
  const ackCooldownMin = Number(process.env.ALERT_ACK_COOLDOWN_MIN || 10);
  let coolingKeys = new Set();
  if (ackCooldownMin > 0) {
    const [ackRows] = await pool.execute(
      "SELECT rule_id, device_id FROM alerts WHERE status = 'ack' AND ack_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE) " +
      'GROUP BY rule_id, device_id',
      [ackCooldownMin],
    );
    coolingKeys = new Set(ackRows.map((row) => `${row.rule_id}:${row.device_id}`));
  }

  for (const deviceId of deviceSet) {
    if (!ALL_DEVICES.includes(deviceId)) continue; // 规则里写了未知设备则忽略
    const applicable = rules.filter((r) => r.device_id === '*' || r.device_id === deviceId);
    if (!applicable.length) continue;

    let latest;
    try {
      latest = await latestFor(pool, deviceId);
    } catch (err) {
      summary.errors += 1;
      logger.error(`[alert-engine] 读取 ${deviceId} 最新数据失败: ${err.message}`);
      continue;
    }
    summary.devices += 1;

    for (const rule of applicable) {
      const pendingKey = `${rule.id}:${deviceId}`;
      let evaluation;
      try {
        evaluation = evaluate(rule, latest);
      } catch (err) {
        summary.errors += 1;
        continue;
      }
      if (evaluation.skipped) continue;

      if (!evaluation.matched) {
        pending.delete(pendingKey);
        try {
          const resolved = await resolveAlert(pool, rule.id, deviceId);
          summary.resolved += resolved;
        } catch (err) {
          summary.errors += 1;
          logger.error(`[alert-engine] 恢复告警失败: ${err.message}`);
        }
        continue;
      }

      // 冷却期内不重建：刚被确认（ack）的规则+设备先安静一段时间
      if (coolingKeys.has(pendingKey)) continue;

      // duration_sec：条件必须持续满足才建告警
      const durationSec = Number(rule.duration_sec) || 0;
      if (durationSec > 0) {
        const since = pending.get(pendingKey);
        if (since === undefined) {
          pending.set(pendingKey, Date.now());
          continue;
        }
        if (Date.now() - since < durationSec * 1000) continue;
      }

      try {
        const action = await upsertAlert(pool, rule, deviceId, evaluation.value);
        if (action === 'opened') summary.opened += 1;
        else summary.updated += 1;
      } catch (err) {
        summary.errors += 1;
        logger.error(`[alert-engine] 写入告警失败: ${err.message}`);
      }
    }
  }

  // 规则被禁用或删除后，遗留的未恢复告警要收尾
  try {
    const [orphan] = await pool.execute(
      `UPDATE alerts a LEFT JOIN alert_rules r ON r.id = a.rule_id
       SET a.status = 'resolved', a.resolved_at = NOW(), a.dedupe_key = NULL
       WHERE a.status <> 'resolved' AND (r.id IS NULL OR r.enabled = 0)`,
    );
    summary.resolved += orphan.affectedRows;
  } catch (err) {
    summary.errors += 1;
    logger.error(`[alert-engine] 清理孤儿告警失败: ${err.message}`);
  }

  summary.duration_ms = Date.now() - startedAt;
  return summary;
}

module.exports = { scanOnce, evaluate, ALL_DEVICES, NODE_IDS, METRIC_COLUMNS, OPERATORS };
