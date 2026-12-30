// iot-mcp-server.mjs
// 只读 MCP 服务（Streamable HTTP, stateless）—— 供 agent-server.js 调用
// 约束：只绑 127.0.0.1；设备/字段/区间全部白名单化；绝不拼接模型提供的 SQL 或 URL。
import 'dotenv/config';
import mysql from 'mysql2/promise';
import axios from 'axios';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { z } from 'zod';

// Node 18 兼容：MCP SDK 1.3x 依赖全局 Web Crypto（Node 19+ 才默认暴露）
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;

// ---------------- 配置（一律来自环境变量） ----------------
const HOST = process.env.MCP_HOST || '127.0.0.1';
const PORT = Number(process.env.MCP_PORT || 3003);
const PREDICTION_URL = process.env.PREDICTION_URL || 'http://127.0.0.1:3002';
const DUST_DEVICE_ID = process.env.DUST_DEVICE_ID || 'NBIOT_BC26';

const NODE_IDS = ['node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6', 'node_7'];
const DEVICE_IDS = ['dust', ...NODE_IDS];

// 显式字段白名单：不使用 SELECT *
const LORA_FIELDS = ['created_at', 'temperature', 'humidity', 'co2', 'ch2o', 'tvoc', 'pm25', 'pm10', 'adc1'];
const DUST_FIELDS = ['created_at', 'temperature', 'humidity', 'noise', 'pm25', 'pm10', 'pressure', 'wind_speed', 'wind_direction'];

const ONLINE_MINUTES = Number(process.env.ONLINE_MINUTES || 30);
const MAX_RANGE_DAYS = 31;
const HISTORY_DEFAULT_LIMIT = 12; // 默认只回少量明细，避免撑爆 llama-server 的上下文
const HISTORY_MAX_LIMIT = 500;

const SUMMARY_METRICS = {
  dust: ['temperature', 'humidity', 'pm25', 'pm10', 'noise', 'pressure', 'wind_speed'],
  lora: ['temperature', 'humidity', 'co2', 'ch2o', 'tvoc', 'pm25', 'pm10', 'adc1'],
};

// 依据 CJ-702 规格书：CH2O / TVOC 单位为 μg/m³，分辨率 1 μg/m³ → 取整
const ROUND_DIGITS = {
  temperature: 1, humidity: 1, pm25: 1, pm10: 1, co2: 1,
  ch2o: 0, tvoc: 0, adc1: 2, adc2: 2, adc3: 2,
  noise: 1, pressure: 1, wind_speed: 1,
};

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASS,
  database: process.env.MYSQL_DB,
  waitForConnections: true,
  connectionLimit: 5,
});

// ---------------- 通用小工具 ----------------
function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function fail(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function roundValue(field, value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return value;
  const digits = ROUND_DIGITS[field];
  return digits === undefined ? num : Number(num.toFixed(digits));
}

function trimRecord(record) {
  const out = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = key === 'created_at' || key === 'wind_direction' ? value : roundValue(key, value);
  }
  return out;
}

// 注意：在线判定不要在 Node 里用 new Date(created_at) 减 Date.now()。
// mysql2 会按 Node 进程时区把 DATETIME 转成 Date，Node 与 MySQL 时区不一致时
// 会产生「未来时间」→ 差值变负 → 被钳到 0 → 永远显示在线。全部交给 MySQL 算。

function parseRange(startTime, endTime) {
  const end = endTime ? new Date(endTime) : new Date();
  const start = startTime ? new Date(startTime) : new Date(end.getTime() - 24 * 60 * 60 * 1000);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error('start_time / end_time 不是合法的 ISO 8601 时间。');
  }
  if (start >= end) {
    throw new Error('start_time 必须早于 end_time。');
  }
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
    throw new Error(`单次查询区间最长 ${MAX_RANGE_DAYS} 天，请缩小时间范围。`);
  }
  return { start, end };
}

function summarize(records, deviceId) {
  const metrics = SUMMARY_METRICS[deviceId === 'dust' ? 'dust' : 'lora'];
  const summary = {};
  for (const metric of metrics) {
    const values = records.map((r) => Number(r[metric])).filter((v) => Number.isFinite(v));
    if (!values.length) continue;
    const sum = values.reduce((acc, v) => acc + v, 0);
    const digits = ROUND_DIGITS[metric] ?? 1;
    summary[metric] = {
      min: Number(Math.min(...values).toFixed(digits)),
      max: Number(Math.max(...values).toFixed(digits)),
      avg: Number((sum / values.length).toFixed(digits)),
    };
  }
  return summary;
}

// ---------------- 查询实现 ----------------
async function getLatest(deviceId) {
  const isDust = deviceId === 'dust';
  const fields = isDust ? DUST_FIELDS : LORA_FIELDS;
  const table = isDust ? 'device_dust' : 'device_lora';
  const keyColumn = isDust ? 'device_id' : 'node_id';
  const keyValue = isDust ? DUST_DEVICE_ID : deviceId;

  const [rows] = await pool.execute(
    `SELECT ${fields.join(', ')}, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_seconds ` +
    `FROM ${table} WHERE ${keyColumn} = ? ORDER BY created_at DESC LIMIT 1`,
    [keyValue],
  );

  if (!rows.length) {
    return { device_id: deviceId, found: false, online: false, age_seconds: null };
  }

  const ageSeconds = Number(rows[0].age_seconds);
  const record = { ...rows[0] };
  delete record.age_seconds;
  const data = trimRecord(record);

  // 同上：年龄由 MySQL 的 NOW() 计算，判定为 0 ≤ age ≤ 阈值
  const fresh = Number.isFinite(ageSeconds) && ageSeconds >= 0 && ageSeconds <= ONLINE_MINUTES * 60;

  return {
    device_id: deviceId,
    found: true,
    online: fresh,
    age_seconds: Number.isFinite(ageSeconds) ? ageSeconds : null,
    minutes_since_last_update: Number.isFinite(ageSeconds) ? Math.round(ageSeconds / 60) : null,
    data,
  };
}

// 设备最后一次上报时间（不看查询区间），用于「区间内没数据」时给出有意义的说明
async function getLastRecordMeta(table, keyColumn, keyValue) {
  const [rows] = await pool.execute(
    `SELECT MAX(created_at) AS last_at, TIMESTAMPDIFF(SECOND, MAX(created_at), NOW()) AS age_seconds ` +
    `FROM ${table} WHERE ${keyColumn} = ?`,
    [keyValue],
  );
  if (!rows.length || !rows[0].last_at) return { last_record_at: null, last_record_age_seconds: null };
  const age = Number(rows[0].age_seconds);
  return {
    last_record_at: rows[0].last_at,
    last_record_age_seconds: Number.isFinite(age) ? age : null,
  };
}

async function getHistory(deviceId, startTime, endTime, limit) {
  const { start, end } = parseRange(startTime, endTime);
  const isDust = deviceId === 'dust';
  const fields = isDust ? DUST_FIELDS : LORA_FIELDS;
  const table = isDust ? 'device_dust' : 'device_lora';
  const keyColumn = isDust ? 'device_id' : 'node_id';
  const keyValue = isDust ? DUST_DEVICE_ID : deviceId;

  // 区间同样交给 MySQL 换算：FROM_UNIXTIME 用会话时区还原成与 created_at 同一套墙上时间
  const startEpoch = Math.floor(start.getTime() / 1000);
  const endEpoch = Math.floor(end.getTime() / 1000);

  const [rows] = await pool.execute(
    `SELECT ${fields.join(', ')} FROM ${table} ` +
    `WHERE ${keyColumn} = ? AND created_at >= FROM_UNIXTIME(?) AND created_at <= FROM_UNIXTIME(?) ` +
    `ORDER BY created_at DESC LIMIT ?`,
    [keyValue, startEpoch, endEpoch, limit],
  );

  // 查询按时间倒序取最近的 N 条，返回前翻正为时间正序，便于判断趋势
  const records = rows.slice().reverse().map(trimRecord);

  const result = {
    device_id: deviceId,
    start_time: start.toISOString(),
    end_time: end.toISOString(),
    count: records.length,
    records,
    summary: summarize(records, deviceId),
  };

  // 区间内没有记录时，补上「最后一次上报是什么时候」，让回答有信息量
  if (!records.length) {
    Object.assign(result, await getLastRecordMeta(table, keyColumn, keyValue));
  }

  return result;
}

// 不限定时间范围，直接取最近 N 条——「最后 3 条数据」说的就是这个
async function getRecentRecords(deviceId, limit) {
  const isDust = deviceId === 'dust';
  const fields = isDust ? DUST_FIELDS : LORA_FIELDS;
  const table = isDust ? 'device_dust' : 'device_lora';
  const keyColumn = isDust ? 'device_id' : 'node_id';
  const keyValue = isDust ? DUST_DEVICE_ID : deviceId;

  const [rows] = await pool.execute(
    `SELECT ${fields.join(', ')} FROM ${table} WHERE ${keyColumn} = ? ` +
    `ORDER BY created_at DESC LIMIT ?`,
    [keyValue, limit],
  );

  const records = rows.slice().reverse().map(trimRecord);
  const meta = await getLastRecordMeta(table, keyColumn, keyValue);

  return {
    device_id: deviceId,
    count: records.length,
    records,
    summary: summarize(records, deviceId),
    last_record_at: meta.last_record_at,
    last_record_age_seconds: meta.last_record_age_seconds,
  };
}

async function getNetworkOverview() {
  const latest = await Promise.all(DEVICE_IDS.map(async (deviceId) => {
    try {
      return await getLatest(deviceId);
    } catch (err) {
      return { device_id: deviceId, found: false, online: false, error: err.message };
    }
  }));

  const onlineNodes = latest.filter((d) => d.device_id !== 'dust' && d.online).map((d) => d.device_id);
  const offlineNodes = latest.filter((d) => d.device_id !== 'dust' && d.found && !d.online).map((d) => d.device_id);
  const missingDevices = latest.filter((d) => !d.found).map((d) => d.device_id);
  const dust = latest.find((d) => d.device_id === 'dust');

  return {
    generated_at: new Date().toISOString(),
    dust,
    nodes: latest.filter((d) => d.device_id !== 'dust'),
    onlineNodes,
    offlineNodes,
    missingDevices,
    summary_text: `Dust设备${dust?.online ? '在线' : '离线'}；Lora在线${onlineNodes.length}个、离线${offlineNodes.length}个` +
      `${missingDevices.length ? `、无数据${missingDevices.length}个` : ''}。`,
  };
}

async function getPrediction(deviceId, steps) {
  const response = await axios.post(
    `${PREDICTION_URL}/api/prediction/pm25`,
    { deviceId, steps },
    { timeout: 15000 },
  );
  return response.data;
}

// ---------------- MCP server ----------------
function createServer() {
  const server = new McpServer({ name: 'iot-readonly-data', version: '1.1.0' });

  const readonly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool('get_latest_data', {
    title: '获取设备最新数据',
    description: '读取 Dust 设备或某个 LoRa 节点的最新一条监测记录。只读、无副作用。',
    inputSchema: {
      device_id: z.enum(DEVICE_IDS).describe('dust 或 node_1 ~ node_7'),
    },
    annotations: readonly,
  }, async ({ device_id: deviceId }) => {
    try {
      return ok(await getLatest(deviceId));
    } catch (err) {
      return fail(`最新数据查询失败：${err.message}`);
    }
  });

  server.registerTool('get_history_data', {
    title: '获取设备历史数据',
    description: '读取指定时间区间内的历史记录，按时间正序返回，并附带 min/max/avg 统计摘要。默认最近 24 小时、12 条。',
    inputSchema: {
      device_id: z.enum(DEVICE_IDS).describe('dust 或 node_1 ~ node_7'),
      start_time: z.string().datetime().optional().describe('ISO 8601 起始时间，默认 end_time 前 24 小时'),
      end_time: z.string().datetime().optional().describe('ISO 8601 结束时间，默认当前时间'),
      limit: z.number().int().min(1).max(HISTORY_MAX_LIMIT).optional().default(HISTORY_DEFAULT_LIMIT)
        .describe(`返回条数上限，默认 ${HISTORY_DEFAULT_LIMIT}，最大 ${HISTORY_MAX_LIMIT}`),
    },
    annotations: readonly,
  }, async ({ device_id: deviceId, start_time: startTime, end_time: endTime, limit }) => {
    try {
      return ok(await getHistory(deviceId, startTime, endTime, limit ?? HISTORY_DEFAULT_LIMIT));
    } catch (err) {
      return fail(`历史数据查询失败：${err.message}`);
    }
  });

  server.registerTool('get_recent_records', {
    title: '获取设备最近 N 条记录',
    description: '不限定时间范围，直接取该设备最近的 N 条监测记录（按时间正序返回）。用于「最后 3 条数据」这类问题。只读、无副作用。',
    inputSchema: {
      device_id: z.enum(DEVICE_IDS).describe('dust 或 node_1 ~ node_7'),
      limit: z.number().int().min(1).max(50).optional().default(5).describe('返回条数，默认 5，最大 50'),
    },
    annotations: readonly,
  }, async ({ device_id: deviceId, limit }) => {
    try {
      return ok(await getRecentRecords(deviceId, limit ?? 5));
    } catch (err) {
      return fail(`最近记录查询失败：${err.message}`);
    }
  });

  server.registerTool('get_network_overview', {
    title: '获取全网概览',
    description: '读取 Dust 设备与 7 个 LoRa 节点的在线状态、关键指标，以及在线/离线/无数据设备清单。只读、无副作用。',
    inputSchema: {},
    annotations: readonly,
  }, async () => {
    try {
      return ok(await getNetworkOverview());
    } catch (err) {
      return fail(`全网概览查询失败：${err.message}`);
    }
  });

  server.registerTool('get_prediction', {
    title: '获取 PM2.5 预测',
    description: '读取指定 LoRa 节点的 PM2.5 短期预测（每步 5 分钟）。仅支持 node_1 ~ node_7。只读、无副作用。',
    inputSchema: {
      device_id: z.enum(NODE_IDS).optional().default('node_1').describe('node_1 ~ node_7，默认 node_1'),
      steps: z.number().int().min(1).max(24).optional().default(6).describe('预测步数，默认 6，最大 24'),
    },
    annotations: readonly,
  }, async ({ device_id: deviceId, steps }) => {
    try {
      return ok(await getPrediction(deviceId ?? 'node_1', steps ?? 6));
    } catch (err) {
      const detail = err.response?.data?.detail || err.message;
      const reason = err.code === 'ECONNREFUSED'
        ? `预测服务不可用（${PREDICTION_URL} 未启动）`
        : String(detail);
      return fail(`预测查询失败：${reason}`);
    }
  });

  return server;
}

const app = createMcpExpressApp({ host: HOST });

// stateless：每个请求一个独立的 server + transport
app.post('/mcp', async (req, res) => {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[MCP] 请求处理失败:', err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  } finally {
    res.on('close', () => { Promise.allSettled([transport.close(), server.close()]); });
  }
});

// 只允许 POST：GET（SSE 长连接）/DELETE（结束会话）一律 405
app.all('/mcp', (_req, res) => {
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method Not Allowed' }, id: null });
});

app.get('/health', async (_req, res) => {
  try {
    const [[clock]] = await pool.query(
      'SELECT NOW() AS db_now, @@session.time_zone AS db_tz, @@system_time_zone AS db_system_tz',
    );
    // 这两个时钟不一致，就是「假在线 / 查不到数据」的根因
    res.json({
      status: 'ok',
      service: 'iot-readonly-mcp',
      tools: 5,
      online_minutes: ONLINE_MINUTES,
      db_now: clock.db_now,
      db_time_zone: clock.db_tz,
      db_system_time_zone: clock.db_system_tz,
      node_now: new Date().toISOString(),
      node_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  } catch (err) {
    res.status(503).json({ status: 'error', error: err.message });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`[MCP] 只读服务已启动: http://${HOST}:${PORT}/mcp`);
  console.log(`[MCP] 预测服务: ${PREDICTION_URL} | Dust 设备: ${DUST_DEVICE_ID}`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[MCP] 收到 ${signal}，正在关闭...`);
  try {
    await pool.end();
  } catch (err) {
    console.error('[MCP] 关闭连接池失败:', err.message);
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
