require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const mqtt = require('mqtt');
const axios = require('axios');
const crypto = require('crypto');
const { scanOnce } = require('./alert-engine');
const { sendDigest, smtpConfigured, countToday, loadRecipients, isEmailEnabled, setEmailEnabled } = require('./alert-notify');

const app = express();
app.use(express.json());

// CORS 跨域设置
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

const port = process.env.AGENT_PORT || 3001;
// 默认保持原有 0.0.0.0 绑定；建议在服务器 .env 设 AGENT_HOST=127.0.0.1（nginx 同机反代）
const agentHost = process.env.AGENT_HOST || '0.0.0.0';

// ========== 配置本地大模型（llama-server，OpenAI 兼容接口） ==========
// 已移除豆包 / LLM_API_KEY 依赖：推理走本地 llama-server，取数走只读 MCP
const LOCAL_LLM_URL = process.env.LOCAL_LLM_URL || 'http://127.0.0.1:8081/v1/chat/completions';
const LOCAL_LLM_MODEL = process.env.LOCAL_LLM_MODEL || 'qwen2.5-0.5b-instruct';
const LOCAL_LLM_TIMEOUT_MS = Number(process.env.LOCAL_LLM_TIMEOUT_MS || 30000);
// 同一个接口既能连本地 llama-server，也能连外接 OpenAI 兼容 API：
// 本地时 API Key 留空；外接时填 Key，仅多一个 Authorization 头
const LOCAL_LLM_API_KEY = process.env.LOCAL_LLM_API_KEY || '';
const LOCAL_LLM_MAX_TOKENS = Number(process.env.LOCAL_LLM_MAX_TOKENS || 400);
const MAX_TOOL_ROUNDS = 3;

// 数据类问题默认走「确定性取数 + 模板成句」，从结构上杜绝编造；
// 设为 llm 才让模型自己挑工具（等模型微调稳定后再开）。
const AGENT_TOOL_MODE = (process.env.AGENT_TOOL_MODE || 'auto').toLowerCase();
// 默认关闭：0.5B 的润色收益低、风险高——它会说出「在线」「没有数据」这类与实测数据矛盾的话，
// 而纯数字校验拦不住（句子里没有数字，或数字对了但状态说反）。
// 微调验证通过后再设 AGENT_MODEL_PHRASING=1 打开。
const AGENT_MODEL_PHRASING = process.env.AGENT_MODEL_PHRASING === '1';

const { listTools, callTool } = require('./mcp-client');

// 启动时算一次源码指纹，用于确认服务器上跑的是不是最新代码
const BUILD_HASH = (() => {
  try {
    return require('crypto').createHash('sha256').update(require('fs').readFileSync(__filename)).digest('hex').slice(0, 12);
  } catch (err) {
    return 'unknown';
  }
})();

// ========== 数据库连接池 ==========
const dbPool = mysql.createPool({
  host: process.env.MYSQL_HOST || 'localhost',
  port: process.env.MYSQL_PORT || 3306,
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASS,
  database: process.env.MYSQL_DB
});

// Dust rows use the canonical schema: temperature (°C), humidity (%).
function normalizeDustRecord(record) {
  return record;
}

// ========== MQTT 客户端（用于下发指令） ==========
const mqttClient = mqtt.connect(process.env.MQTT_BROKER, {
  username: process.env.MQTT_USER,
  password: process.env.MQTT_PASS,
  clientId: `agent_${Math.random().toString(16).slice(2, 8)}`,
  clean: true,
});

mqttClient.on('connect', () => {
  console.log('[Agent] MQTT client connected');
});

mqttClient.on('error', (err) => {
  console.error('[Agent] MQTT error:', err);
});

// ========== 系统提示词 (System Prompt) ==========
const SYSTEM_PROMPT = `
你是一名工地环境监测数据助手，负责 Dust 设备（1 台）和 LoRa 节点（node_1 至 node_7）。

可读字段：
- 通用：温度(°C)、湿度(%)、PM2.5(μg/m³)、PM10(μg/m³)
- 仅 Dust：噪音(dB)、风速(m/s)、风向、气压(hPa)
- 仅 LoRa：CO2(ppm)、甲醛(μg/m³)、TVOC(μg/m³)、电压(V)

规则：
1. 只陈述对话中给出的实测数据，严禁编造、推测或自行补充任何数值。
2. 对话中没有数据时，直接回答“暂时没有数据”，不要用假设值填充。
3. 使用简体中文，一句话陈述事实，不使用 Markdown、分点列表或额外建议。
4. 用户说“节点N”指 LoRa 节点，说“扬尘”或“dust”指 Dust 设备。
`;

// ========== MCP 工具定义 -> OpenAI tools 格式 ==========
function toOpenAITool(tool) {
  let parameters = tool.inputSchema || { type: 'object', properties: {} };
  try {
    parameters = JSON.parse(JSON.stringify(parameters));
  } catch (err) {
    parameters = { type: 'object', properties: {} };
  }
  delete parameters.$schema;
  if (!parameters.type) parameters.type = 'object';
  if (!parameters.properties) parameters.properties = {};
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description || tool.title || tool.name,
      parameters,
    },
  };
}

async function loadOpenAITools() {
  try {
    const tools = await listTools();
    return tools.map(toOpenAITool).filter((tool) => tool.function && tool.function.name);
  } catch (err) {
    console.warn('[Agent] 获取 MCP 工具列表失败，本次只走规则兜底:', err.message);
    return [];
  }
}

// 带日志的工具调用：把「调了哪个工具、什么参数、返回多大、耗时多久」都打出来，
// 这是排查「工具调用对不对」最快的入口
async function callToolLogged(name, args) {
  const startedAt = Date.now();
  try {
    const data = await callTool(name, args);
    const bytes = Buffer.byteLength(JSON.stringify(data === undefined ? null : data), 'utf8');
    console.log(`[Agent] 工具 ${name} ${JSON.stringify(args)} -> ${bytes}B ${Date.now() - startedAt}ms`);
    return data;
  } catch (err) {
    console.warn(`[Agent] 工具 ${name} ${JSON.stringify(args)} -> 失败 ${Date.now() - startedAt}ms: ${err.message}`);
    throw err;
  }
}

const TOOL_PROMPT = `--- 工具 ---
你可以调用只读工具取数：get_latest_data（最新一条）、get_recent_records（最近 N 条）、get_history_data（按时间区间的历史）、get_network_overview（全网概览）、get_prediction（PM2.5预测）。
必须先调用工具再回答数值，不要编造；工具失败就直接说明暂时取不到数据。`;

// ========== 核心函数：调用本地大模型（支持 tool calling） ==========
async function callLLM(messages, tools, temperature = 0.2) {
  const payload = {
    model: LOCAL_LLM_MODEL,
    messages: messages,
    temperature: temperature,
    max_tokens: LOCAL_LLM_MAX_TOKENS,
    stream: false,
  };

  if (Array.isArray(tools) && tools.length > 0) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }

  const headers = { 'Content-Type': 'application/json' };
  if (LOCAL_LLM_API_KEY) headers.Authorization = `Bearer ${LOCAL_LLM_API_KEY}`;

  try {
    const response = await axios.post(LOCAL_LLM_URL, payload, {
      headers,
      timeout: LOCAL_LLM_TIMEOUT_MS,
    });

    const choice = response.data && Array.isArray(response.data.choices) ? response.data.choices[0] : null;
    const message = choice && choice.message ? choice.message : null;
    if (!message) throw new Error('大模型返回格式异常（缺少 choices[0].message）');
    return message;
  } catch (err) {
    // 把 401/429/超时之类的真实原因带出来，否则只看到 "Request failed with status code 401"
    if (err.response) {
      const body = JSON.stringify(err.response.data || {}).slice(0, 200);
      throw new Error(`大模型调用失败 HTTP ${err.response.status}: ${body}`);
    }
    throw new Error(`大模型调用失败：${err.message}`);
  }
}

// ========== 规则兜底：意图识别 + 答案组织 ==========
const METRIC_META = {
  temperature: { label: '温度', unit: '°C', digits: 1 },
  humidity: { label: '湿度', unit: '%', digits: 1 },
  pm25: { label: 'PM2.5', unit: 'μg/m³', digits: 1 },
  pm10: { label: 'PM10', unit: 'μg/m³', digits: 1 },
  co2: { label: 'CO2', unit: 'ppm', digits: 1 },
  ch2o: { label: '甲醛', unit: 'μg/m³', digits: 0 },
  tvoc: { label: 'TVOC', unit: 'μg/m³', digits: 0 },
  adc1: { label: '电压', unit: 'V', digits: 2 },
  noise: { label: '噪音', unit: 'dB', digits: 1 },
  pressure: { label: '气压', unit: 'hPa', digits: 1 },
  wind_speed: { label: '风速', unit: 'm/s', digits: 1 },
};

function fmt(value, digits = 1) {
  const num = Number(value);
  return Number.isFinite(num) ? num.toFixed(digits) : '--';
}

function deviceLabel(deviceId) {
  if (!deviceId || deviceId === 'dust') return 'Dust设备';
  const matched = String(deviceId).match(/node_(\d)/);
  return matched ? `节点${matched[1]}` : String(deviceId);
}

const CN_NUMERALS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

// 从「最后 3 条 / 最近五条」里解析出要几条；没有明确条数返回 null
function parseRecordCount(text) {
  const matched = String(text || '').match(/(?:最近|最后|前|近)\s*([0-9]+|[一二两三四五六七八九十])\s*(?:条|个|次)/);
  if (!matched) return null;
  const raw = matched[1];
  const value = CN_NUMERALS[raw] !== undefined ? CN_NUMERALS[raw] : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(value, 50); // 上限 50 条，避免把上下文撑爆
}

function detectIntent(userInput) {
  const text = String(userInput || '');
  let kind = 'chat';
  if (/预测|未来|预报|走势/.test(text)) kind = 'prediction';
  else if (/历史|昨天|前天|过去|趋势|最近几次|前几次|这几天的/.test(text)) kind = 'history';
  else if (/网络|全网|整体|概况|汇总|所有设备|全部节点|几个节点/.test(text)) kind = 'overview';
  else if (/当前|现在|最新|状态|怎么样|如何|情况|在线|多少|数据|读数|数值|查一下|看一下/.test(text)) kind = 'latest';

  // 「最后 N 条 / 最近 N 条」要的是历史明细，不能落到单条最新上
  const recordCount = parseRecordCount(text);
  if (recordCount !== null && kind !== 'prediction') kind = 'history';

  let deviceId = null;
  if (/扬尘|粉尘|dust/i.test(text)) {
    deviceId = 'dust';
  } else {
    const matched = text.match(/节点\s*([1-7])|node[_\s]*([1-7])/i);
    if (matched) deviceId = `node_${matched[1] || matched[2]}`;
  }

  // 没指明具体设备时不要默认套到 Dust 设备上：
  // 否则问「Lora 节点在线吗」会拿到 Dust 的状态，就会出现"实际离线却回答在线"
  if (!deviceId && kind === 'latest') kind = 'overview';

  return { kind, deviceId, recordCount };
}

function formatTime(value) {
  if (!value) return '未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatAge(ageSeconds) {
  const seconds = Number(ageSeconds);
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return `${Math.round(seconds)} 秒前`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86400)} 天前`;
}

function formatLatest(latest) {
  if (!latest || !latest.found) return `${deviceLabel(latest && latest.device_id)}暂无监测数据。`;

  const data = latest.data || {};
  const ageText = formatAge(latest.age_seconds);
  const status = latest.online
    ? '在线'
    : `离线，最后更新 ${formatTime(data.created_at)}${ageText ? `（${ageText}）` : ''}`;
  const parts = [
    `温度${fmt(data.temperature)}°C`,
    `湿度${fmt(data.humidity)}%`,
    `PM2.5 ${fmt(data.pm25)}μg/m³`,
    `PM10 ${fmt(data.pm10)}μg/m³`,
  ];

  if (latest.device_id === 'dust') {
    parts.push(`噪音${fmt(data.noise)}dB`, `风速${fmt(data.wind_speed)}m/s`);
    if (data.wind_direction) parts.push(`风向${data.wind_direction}`);
    parts.push(`气压${fmt(data.pressure)}hPa`);
  } else {
    parts.push(
      `CO2 ${fmt(data.co2)}ppm`,
      `甲醛${fmt(data.ch2o, 0)}μg/m³`,
      `TVOC ${fmt(data.tvoc, 0)}μg/m³`,
      `电压${fmt(data.adc1, 2)}V`,
    );
  }

  return `${deviceLabel(latest.device_id)}${status}。${parts.join('、')}。`;
}

function formatRecordLine(deviceId, record) {
  const parts = [
    `温度${fmt(record.temperature)}°C`,
    `湿度${fmt(record.humidity)}%`,
    `PM2.5 ${fmt(record.pm25)}μg/m³`,
  ];
  if (deviceId === 'dust') {
    parts.push(`PM10 ${fmt(record.pm10)}μg/m³`, `噪音${fmt(record.noise)}dB`, `风速${fmt(record.wind_speed)}m/s`);
  } else {
    parts.push(`CO2 ${fmt(record.co2)}ppm`, `TVOC ${fmt(record.tvoc, 0)}μg/m³`, `电压${fmt(record.adc1, 2)}V`);
  }
  return `${formatTime(record.created_at)} ${parts.join('、')}`;
}

function formatHistory(deviceId, history, requested) {
  if (!history || !history.count) {
    const label = deviceLabel(deviceId);
    // 带时间区间（get_history_data）和「最近 N 条」（get_recent_records）的说法要区分开
    const head = history && history.start_time && history.end_time
      ? `${label}在查询范围内没有记录`
      : `${label}没有查到记录`;
    if (history && history.last_record_at) {
      const age = formatAge(history.last_record_age_seconds);
      return `${head}；最后一次上报是 ${formatTime(history.last_record_at)}${age ? `（${age}）` : ''}。`;
    }
    return `${head}。`;
  }

  const records = history.records || [];
  const asked = Number(requested);

  // 用户明确说了「最后 N 条」→ 尽量逐条列；没说时最多列 5 条，其余用统计摘要
  const detailLimit = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 10) : 5;

  if (records.length <= detailLimit) {
    const lines = records.map((record) => formatRecordLine(deviceId, record));
    return `${deviceLabel(deviceId)}最近 ${records.length} 条记录：${lines.join('；')}。`;
  }

  if (Number.isFinite(asked) && asked > 0) {
    const shown = records.slice(-detailLimit).map((record) => formatRecordLine(deviceId, record));
    return `${deviceLabel(deviceId)}共 ${records.length} 条，仅列最近 ${detailLimit} 条：${shown.join('；')}。`;
  }

  const first = records.length ? records[0].created_at : '';
  const last = records.length ? records[records.length - 1].created_at : '';
  const parts = [];

  Object.keys(history.summary || {}).forEach((metric) => {
    const meta = METRIC_META[metric];
    if (!meta) return;
    const stat = history.summary[metric];
    parts.push(`${meta.label} ${fmt(stat.min, meta.digits)}~${fmt(stat.max, meta.digits)}${meta.unit}（均${fmt(stat.avg, meta.digits)}）`);
  });

  const range = first && last ? `${formatTime(first)} 至 ${formatTime(last)}` : '';
  const body = parts.length ? parts.join('、') : '暂无可用指标';
  return `${deviceLabel(deviceId)}最近 ${history.count} 条记录（${range}）：${body}。`;
}

function formatPrediction(deviceId, result) {
  const predictions = result && Array.isArray(result.predictions) ? result.predictions : [];
  if (!predictions.length) return `${deviceLabel(deviceId)}暂时没有可用的预测结果。`;

  const items = predictions.map((item) => {
    const time = item.time ? String(item.time).slice(11, 16) : '';
    return `${time} 预测 ${fmt(item.value)}（${fmt(item.lower)}~${fmt(item.upper)}）`;
  });

  return `${deviceLabel(deviceId)}未来 ${predictions.length} 步 PM2.5 预测（μg/m³）：${items.join('；')}。`;
}

function formatOverview(overview) {
  const dust = overview ? overview.dust : null;
  const dustText = dust && dust.found
    ? `Dust设备${dust.online ? '在线' : '离线'}（温度${fmt(dust.data.temperature)}°C、湿度${fmt(dust.data.humidity)}%、PM2.5 ${fmt(dust.data.pm25)}μg/m³）`
    : 'Dust设备暂无数据';

  const nodes = overview && Array.isArray(overview.nodes) ? overview.nodes : [];
  const onlineNodes = overview && Array.isArray(overview.onlineNodes) ? overview.onlineNodes : [];
  const offlineNodes = overview && Array.isArray(overview.offlineNodes) ? overview.offlineNodes : [];

  const nodeParts = nodes
    .filter((node) => node.found)
    .map((node) => `${deviceLabel(node.device_id)}${node.online ? '在线' : '离线'}`);

  const tail = nodeParts.length ? `${nodeParts.join('、')}。` : '';
  return `${dustText}；Lora在线${onlineNodes.length}个、离线${offlineNodes.length}个。${tail}`;
}

// ========== 数据类问题：确定性取数 + 成句 ==========
const DATA_INTENTS = ['latest', 'history', 'prediction', 'overview'];

const PHRASE_PROMPT = `下面给出的是设备实测数据（JSON）。请用一句简洁的简体中文回答用户问题。
只能使用该数据里出现的数值，不得引入其它任何数字，不得编造；数据不足以回答时，照实说明。`;

// 把「昨天/前天/今天/最近N小时」解析成明确的时间区间，避免所有历史问题都退化成「最近 24 小时」
function resolveHistoryRange(text) {
  const now = new Date();
  const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dayRange = (offsetDays) => {
    const dayStart = startOfDay(new Date(now.getTime() - offsetDays * 86400000));
    return {
      start_time: dayStart.toISOString(),
      end_time: new Date(dayStart.getTime() + 86400000 - 1000).toISOString(),
    };
  };

  if (/前天/.test(text)) return dayRange(2);
  if (/昨天|昨日/.test(text)) return dayRange(1);
  if (/今天|今日/.test(text)) {
    return { start_time: startOfDay(now).toISOString(), end_time: now.toISOString() };
  }

  const matched = String(text).match(/(\d+)\s*(小时|钟头|天)/);
  if (matched) {
    const amount = Number(matched[1]);
    const unitMs = matched[2] === '天' ? 86400000 : 3600000;
    if (Number.isFinite(amount) && amount > 0 && amount * unitMs <= 31 * 86400000) {
      return {
        start_time: new Date(now.getTime() - amount * unitMs).toISOString(),
        end_time: now.toISOString(),
      };
    }
  }

  return {};
}

async function collectIntentData(intent, userInput) {
  const deviceId = intent.deviceId || (intent.kind === 'prediction' ? 'node_1' : 'dust');
  if (intent.kind === 'prediction') {
    return { deviceId, data: await callToolLogged('get_prediction', { device_id: deviceId, steps: 6 }) };
  }
  if (intent.kind === 'history') {
    const range = resolveHistoryRange(userInput);
    const hasRange = Object.keys(range).length > 0;
    const limit = intent.recordCount ?? 12;   // 用户说「最后3条」就只取 3 条

    // 「最后 N 条」且没带时间词 → 取最近 N 条，不套 24 小时窗口。
    // 否则数据一旦停更就会答「该时间段内没有数据」，而其实有历史记录。
    if (intent.recordCount && !hasRange) {
      return { deviceId, data: await callToolLogged('get_recent_records', { device_id: deviceId, limit }) };
    }
    return { deviceId, data: await callToolLogged('get_history_data', { device_id: deviceId, limit, ...range }) };
  }
  if (intent.kind === 'latest') {
    return { deviceId, data: await callToolLogged('get_latest_data', { device_id: deviceId }) };
  }
  return { deviceId, data: await callToolLogged('get_network_overview', {}) };
}

function formatIntentData(intent, deviceId, data) {
  if (intent.kind === 'prediction') return formatPrediction(deviceId, data);
  if (intent.kind === 'history') return formatHistory(deviceId, data, intent.recordCount);
  if (intent.kind === 'latest') return formatLatest(data);
  return formatOverview(data);
}

// ========== 数值一致性校验：模型只许复述工具返回的数字 ==========
const METRIC_LABEL_PATTERN = /PM\s*2[.．]5|PM\s*10|CO2|CO₂|TVOC/gi;
const TIMESTAMP_PATTERN = /\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?/g;
const ALLOWED_NUMBERS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 24, 30, 31, 60, 100, 200, 500];

function extractNumbers(text) {
  const cleaned = String(text).replace(TIMESTAMP_PATTERN, ' ').replace(METRIC_LABEL_PATTERN, ' ');
  return (cleaned.match(/\d+(?:\.\d+)?/g) || []).map(Number);
}

// 答案里每个数字都必须能在工具返回的数据中找到（或属于允许的常量），否则视为编造。
// 数据里有数字、答案里一个数字都没有，同样判为不合格——否则「没有数据」这种空话会静默通过。
function isGroundedInData(answer, data) {
  const pool = extractNumbers(JSON.stringify(data));
  const answerNumbers = extractNumbers(answer);
  if (!pool.length) return false;
  if (!answerNumbers.length) return false;
  return answerNumbers.every((value) => {
    if (ALLOWED_NUMBERS.includes(value)) return true;
    return pool.some((source) => Math.abs(source - value) <= Math.max(0.05, Math.abs(source) * 0.02));
  });
}

// 状态词一致性：数据说离线，答案就不能说在线（数字对了但状态说反，截图级错误）
function isStatusConsistent(answer, data) {
  if (!data || typeof data.online !== 'boolean') return true;
  const text = String(answer || '');
  const saysOffline = /离线|不在线|掉线/.test(text);
  const saysOnline = /在线/.test(text) && !saysOffline;
  return data.online ? !saysOffline : !saysOnline;
}

// 数据有无的一致性：明明查到了记录，就不能回答"没有数据"
// （"节点1" 里的数字会让纯数值校验误判通过，所以必须单独判）
function isAvailabilityConsistent(answer, data) {
  const text = String(answer || '');
  if (!/没有数据|暂无数据|无数据|查不到|获取不到|暂时没有/.test(text)) return true;
  const hasData = Boolean(data) && (data.found === true || Number(data.count) > 0);
  return !hasData;
}

// 给模型看的精简版：历史记录只保留最近 3 条 + 统计摘要，避免撑爆上下文
function compactForModel(data) {
  if (!data || !Array.isArray(data.records)) return data;
  const records = data.records;
  if (records.length <= 3) return data;
  return { ...data, records: records.slice(-3), records_note: `共 ${records.length} 条，此处仅给最近 3 条` };
}

// 模型跑飞时常见的表现：整段英文 / 重复。这里做语言与长度兜底
function looksEnglish(answer) {
  const text = String(answer || '');
  if (text.length < 20) return false;
  const letters = (text.match(/[A-Za-z]/g) || []).length;
  return letters >= 12 && letters / text.length > 0.4;
}

async function tryModelPhrasing(userInput, data) {
  if (!AGENT_MODEL_PHRASING) return null;
  try {
    const message = await callLLM([
      { role: 'system', content: `${SYSTEM_PROMPT}\n${PHRASE_PROMPT}` },
      { role: 'user', content: `实测数据：${JSON.stringify(compactForModel(data))}\n\n用户问题：${userInput}` },
    ], null, 0);
    const answer = (message && message.content ? message.content : '').trim();
    // 超过 400 字基本是模型跑飞/复读，不是一句话
    if (!answer || answer.length > 400) return null;
    if (looksEnglish(answer)) {
      console.warn('[Agent] 模型输出成英文，改用模板答案');
      return null;
    }
    if (!isGroundedInData(answer, data)) {
      console.warn('[Agent] 模型成句与实测数据不一致，改用模板答案');
      return null;
    }
    if (!isStatusConsistent(answer, data)) {
      console.warn('[Agent] 模型把在线状态说反了，改用模板答案');
      return null;
    }
    if (!isAvailabilityConsistent(answer, data)) {
      console.warn('[Agent] 模型谎称没有数据，改用模板答案');
      return null;
    }
    return answer;
  } catch (err) {
    console.warn('[Agent] 模型成句失败，改用模板答案:', err.message);
    return null;
  }
}

// ========== 可选：模型自主调用工具（AGENT_TOOL_MODE=llm 时启用） ==========
async function runModelToolLoop(userInput) {
  const tools = await loadOpenAITools();
  if (!tools.length) return null;

  const messages = [
    { role: 'system', content: `${SYSTEM_PROMPT}\n${TOOL_PROMPT}` },
    { role: 'user', content: userInput },
  ];
  const payloads = [];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    let message;
    try {
      message = await callLLM(messages, tools);
    } catch (err) {
      console.warn('[Agent] 本地大模型调用失败:', err.message);
      return null;
    }

    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (calls.length === 0) {
      const answer = (message.content || '').trim();
      if (!answer || !payloads.length) return null;          // 没取到数就作答，弃用
      if (!isGroundedInData(answer, payloads)) {             // 数字对不上，弃用
        console.warn('[Agent] 模型答案与工具数据不一致，弃用');
        return null;
      }
      if (!payloads.every((payload) => isStatusConsistent(answer, payload))) {
        console.warn('[Agent] 模型把在线状态说反了，弃用');
        return null;
      }
      return answer;
    }

    messages.push({ role: 'assistant', content: message.content || '', tool_calls: calls });

    for (const call of calls) {
      const fn = (call && call.function) || {};
      const name = fn.name;
      let args = {};
      if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
        try {
          args = JSON.parse(fn.arguments);
        } catch (err) {
          args = {};
        }
      } else if (fn.arguments && typeof fn.arguments === 'object') {
        args = fn.arguments;
      }

      let payload;
      try {
        payload = { ok: true, data: await callToolLogged(name, args) };
      } catch (err) {
        payload = { ok: false, error: err.message };
      }
      if (payload.ok) payloads.push(payload.data);

      messages.push({
        role: 'tool',
        tool_call_id: (call && call.id) || `call_${Date.now()}`,
        name: name,
        content: JSON.stringify(payload.ok ? payload.data : { error: payload.error }),
      });
    }
  }

  return null;
}

// ========== 核心函数：Agent 对话 ==========
async function handleAgentChat(userInput) {
  const intent = detectIntent(userInput);
  console.log(`[Agent] 意图解析: kind=${intent.kind} device=${intent.deviceId || '(未指定)'} n=${intent.recordCount ?? '-'}`);

  // 非数据类问题：不提供工具，避免模型乱调工具
  if (!DATA_INTENTS.includes(intent.kind)) {
    try {
      const message = await callLLM([
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userInput },
      ], null, 0.3);
      const answer = (message.content || '').trim();
      // 闲聊不涉及数据：模型若擅自报数（多位数字）或整段英文，视为越界，改用固定话术
      if (answer && !/\d{2,}/.test(answer) && !looksEnglish(answer)) return answer;
      if (answer) console.warn('[Agent] 闲聊回复含数值或英文，已拦截');
    } catch (err) {
      console.warn('[Agent] 模型不可用:', err.message);
    }
    return '我只负责环境监测数据，可以问我某个设备的最新数据、历史趋势或 PM2.5 预测。';
  }

  // 微调稳定后可切回「模型自己挑工具」
  if (AGENT_TOOL_MODE === 'llm') {
    const viaModel = await runModelToolLoop(userInput);
    if (viaModel) return viaModel;
  }

  // 数据类问题：先取确定性的真实数据，模型只在通过数值校验时才被采用
  let collected;
  try {
    collected = await collectIntentData(intent, userInput);
  } catch (err) {
    console.error('[Agent] 取数失败:', err.message);
    return `暂时取不到数据：${err.message}`;
  }

  const deterministic = formatIntentData(intent, collected.deviceId, collected.data);
  const phrased = await tryModelPhrasing(userInput, collected.data);
  return phrased || deterministic;
}

// ========== 辅助函数：获取单个 Lora 节点最新数据 ==========
async function getNodeLatestData(nodeId) {
  const [rows] = await dbPool.execute(
    `SELECT * FROM device_lora WHERE node_id = ? ORDER BY created_at DESC LIMIT 1`, [nodeId]
  );
  if (rows && rows.length > 0) return rows[0];
  return null;
}

// ========== 辅助函数：获取 Dust 设备最新数据 ==========
async function getDustLatestData() {
  const dustDeviceId = process.env.DUST_DEVICE_ID || 'NBIOT_BC26';
  const [rows] = await dbPool.execute(
    `SELECT * FROM device_dust WHERE device_id = ? ORDER BY created_at DESC LIMIT 1`, [dustDeviceId]
  );
  if (rows && rows.length > 0) return normalizeDustRecord(rows[0]);
  return null;
}

// ========== 辅助函数：获取历史数据（支持两种设备） ==========
async function getHistoryData(deviceType, identifier) {
  console.log('[Agent] getHistoryData 被调用:', { deviceType, identifier });
  
  let rows = [];
  
  try {
    if (deviceType === 'lora') {
      console.log('[Agent] 查询 Lora 节点历史数据...');
      [rows] = await dbPool.execute(
        `SELECT * FROM device_lora WHERE node_id = ? ORDER BY created_at DESC LIMIT 10`,
        [identifier]
      );
    } else if (deviceType === 'dust') {
      console.log('[Agent] 查询 Dust 设备历史数据...');
      [rows] = await dbPool.execute(
        `SELECT * FROM device_dust WHERE device_id = ? ORDER BY created_at DESC LIMIT 10`,
        [identifier]
      );
    }
    
    console.log('[Agent] 历史数据查询结果条数:', rows.length);
    return rows;
  } catch (err) {
    console.error('[Agent] 历史数据查询失败:', err);
    return [];
  }
}

// ========== 辅助函数：获取全网概览数据 ==========
async function getSystemOverview() {
  const overview = {
    loraNodes: [],
    dustDevice: null
  };
  
  // 1. 获取 Lora 节点数据
  const nodeIds = ['node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6', 'node_7'];
  console.log('[Agent] 开始获取 Lora 节点数据...');
  
  for (const id of nodeIds) {
    try {
      const data = await getNodeLatestData(id);
      if (data) {
        const lastUpdate = new Date(data.created_at);
        const now = new Date();
        const isOnline = (now - lastUpdate) / 1000 / 60 < 30;
        overview.loraNodes.push({
          nodeId: id,
          type: 'lora',
          data,
          isOnline
        });
        console.log(`[Agent] ${id} 数据获取成功`);
      } else {
        console.log(`[Agent] ${id} 暂无数据`);
      }
    } catch (err) {
      console.error(`[Agent] ${id} 数据获取失败:`, err.message);
      // 即使单个节点失败，也继续尝试其他节点
    }
  }
  
  // 2. 获取 Dust 设备数据
  console.log('[Agent] 开始获取 Dust 设备数据...');
  try {
    const dustData = await getDustLatestData();
    if (dustData) {
      const lastUpdate = new Date(dustData.created_at);
      const now = new Date();
      const isOnline = (now - lastUpdate) / 1000 / 60 < 30;
      overview.dustDevice = {
        deviceId: process.env.DUST_DEVICE_ID || 'NBIOT_BC26',
        type: 'dust',
        data: dustData,
        isOnline
      };
      console.log('[Agent] Dust 设备数据获取成功');
    } else {
      console.log('[Agent] Dust 设备暂无数据');
    }
  } catch (err) {
    console.error('[Agent] Dust 设备数据获取失败:', err.message);
  }
  
  console.log('[Agent] 数据获取完成');
  return overview;
}

// ========== 健康检查接口 ==========
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: '4G Gateway Agent (Local LLM + MCP)',
    version: '2.1',
    build: BUILD_HASH,
    features: [
      'deterministic-data-path',
      'grounding-check',
      'intent-router',
      'history-range-resolver',
      'db-side-time-math',
    ],
    tool_mode: AGENT_TOOL_MODE,
    model_phrasing: AGENT_MODEL_PHRASING,
    llm_url: LOCAL_LLM_URL,
    llm_model: LOCAL_LLM_MODEL,
    llm_auth: Boolean(LOCAL_LLM_API_KEY),
    auth_configured: authConfigured(),
    smtp_configured: smtpConfigured(),
  });
});

// ========== 智能体接口：获取节点最新数据 (保持原有逻辑，用于小程序卡片) ==========
app.get('/api/agent/getLatestNodeData', async (req, res) => {
  const nodeId = req.query.nodeId;
  if (!nodeId) return res.status(400).json({ error: 'nodeId参数必传' });

  try {
    const data = await getNodeLatestData(nodeId);
    if (!data) return res.status(404).json({ error: '没查到该设备的数据' });
    
    const lastUpdate = new Date(data.created_at);
    const now = new Date();
    const timeDiffMinutes = (now - lastUpdate) / (1000 * 60);
    const online = timeDiffMinutes < 30;

    res.json({
      status: 'ok',
      nodeId,
      online,
      temperature: Number(data.temperature).toFixed(1),
      humidity: Number(data.humidity).toFixed(1),
      co2: Number(data.co2).toFixed(1),
      ch2o: Number(data.ch2o).toFixed(0),
      tvoc: Number(data.tvoc).toFixed(0),
      pm25: Number(data.pm25).toFixed(1),
      pm10: Number(data.pm10).toFixed(1),
      adc1: Number(data.adc1).toFixed(2),
      adc2: Number(data.adc2).toFixed(2),
      adc3: Number(data.adc3).toFixed(2),
      sw1: data.sw1, sw2: data.sw2, sw3: data.sw3, sw4: data.sw4,
      lastUpdateTime: data.created_at,
      timeSinceLastUpdateMinutes: Math.round(timeDiffMinutes)
    });
  } catch (err) {
    console.error('[Agent] MySQL查询失败:', err);
    return res.status(500).json({ error: 'MySQL查询失败' });
  }
});

// ========== 智能体接口：获取历史数据 ==========
app.get('/api/agent/getNodeHistory', async (req, res) => {
  const { nodeId, startTime, endTime } = req.query;
  if (!nodeId || !startTime || !endTime) {
    return res.status(400).json({ error: '缺少必要参数' });
  }

  const formatLocalTime = (ts) => {
    const d = new Date(Number(ts));
    const offset = d.getTimezoneOffset() * 60000;
    const localISOTime = new Date(d.getTime() - offset).toISOString().slice(0, 19).replace('T', ' ');
    return localISOTime;
  };

  try {
    const [rows] = await dbPool.execute(
      `SELECT * FROM device_lora WHERE node_id = ? AND created_at BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 100`,
      [nodeId, formatLocalTime(startTime), formatLocalTime(endTime)]
    );
    const formatted = rows.map(item => ({
      ...item,
      temperature: Number(item.temperature).toFixed(1),
      humidity: Number(item.humidity).toFixed(1),
      co2: Number(item.co2).toFixed(1),
      ch2o: Number(item.ch2o).toFixed(0),
      tvoc: Number(item.tvoc).toFixed(0),
      pm25: Number(item.pm25).toFixed(1),
      pm10: Number(item.pm10).toFixed(1),
      adc1: Number(item.adc1).toFixed(2)
    }));
    return res.json({ status: 'ok', records: formatted });
  } catch (err) {
    console.error('[Agent] 历史数据查询失败:', err);
    res.status(500).json({ error: '数据库查询失败' });
  }
});

// ========== 智能体接口：设置上报间隔 ==========
app.post('/api/agent/setReportInterval', (req, res) => {
  const { deviceId, intervalSeconds } = req.body;
  if (!deviceId || intervalSeconds === undefined) {
    return res.status(400).json({ error: '缺少参数' });
  }

  const intervalSec = parseInt(intervalSeconds);
  if (isNaN(intervalSec) || intervalSec < 0) {
    return res.status(400).json({ error: '无效的间隔值' });
  }

  const payload = JSON.stringify({ cmd: 'set_interval', value: intervalSec });
  const controlTopic = 'lora/control/esp32';

  mqttClient.publish(controlTopic, payload, { qos: 1 }, (err) => {
    if (err) {
      console.error('[Agent] MQTT publish error:', err);
      return res.status(500).json({ error: '指令下发失败' });
    }
    console.log(`[Agent] Control command sent: ${payload}`);
    res.json({ status: 'ok', message: '指令已下发', intervalSeconds: intervalSec });
  });
});

function evaluateNodeHealth(data, online) {
  const alerts = [];
  let healthSummary = '节点状态正常';

  if (!online) {
    healthSummary = '节点可能离线';
    alerts.push('节点离线或通信异常');
  }

  // 阈值依据 CJ-702 规格书（CH2O/TVOC 单位 μg/m³）与 GB/T 18883-2022 室内空气质量标准
  const thresholds = [
    { key: 'pm25', limit: 75, unit: 'μg/m³', label: 'PM2.5', summaryLabel: 'PM2.5超标' },
    { key: 'pm10', limit: 150, unit: 'μg/m³', label: 'PM10', summaryLabel: 'PM10超标' },
    { key: 'co2', limit: 1000, unit: 'ppm', label: 'CO2', summaryLabel: 'CO2浓度偏高' },
    { key: 'ch2o', limit: 80, unit: 'μg/m³', label: '甲醛', summaryLabel: '甲醛超标' },
    { key: 'tvoc', limit: 600, unit: 'μg/m³', label: 'TVOC', summaryLabel: 'TVOC超标' },
  ];

  thresholds.forEach((item) => {
    const value = Number(data[item.key]);
    if (!Number.isFinite(value)) return;

    if (value > item.limit) {
      if (item.key === 'pm25' || item.key === 'pm10') {
        healthSummary = '空气质量异常';
      }
      alerts.push(`${item.summaryLabel}（>${item.limit}${item.unit}）`);
    }
  });

  return { alerts, healthSummary };
}

// ========== 健康诊断接口 ==========
app.get('/api/agent/analyzeNodeHealth', async (req, res) => {
  const nodeId = req.query.nodeId;
  if (!nodeId) return res.status(400).json({ error: 'nodeId参数必传' });

  try {
    const data = await getNodeLatestData(nodeId);
    if (!data) return res.status(404).json({ error: '没查到该设备的数据' });

    const lastUpdate = new Date(data.created_at);
    const now = new Date();
    const timeDiffMinutes = (now - lastUpdate) / (1000 * 60);
    const online = timeDiffMinutes < 30;

    const { alerts, healthSummary } = evaluateNodeHealth(data, online);

    res.json({
      status: 'ok', nodeId, online, healthSummary, alerts,
      lastData: {
        temperature: Number(data.temperature).toFixed(1), humidity: Number(data.humidity).toFixed(1),
        co2: Number(data.co2).toFixed(1), pm25: Number(data.pm25).toFixed(1), pm10: Number(data.pm10).toFixed(1),
        createdAt: data.created_at
      }
    });
  } catch (err) {
    console.error('[Agent] MySQL查询失败:', err);
    return res.status(500).json({ error: 'MySQL查询失败' });
  }
});

// ========== 全网概览接口 ==========
app.get('/api/agent/summarizeGatewayStatus', async (req, res) => {
  try {
    const overviewData = await getSystemOverview();
    
    // 处理 Lora 节点
    const onlineNodes = overviewData.loraNodes.filter(n => n.isOnline).map(n => n.nodeId);
    const offlineNodes = ['node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6', 'node_7'].filter(id => !onlineNodes.includes(id));
    
    // 处理 Dust 设备
    const dustOnline = overviewData.dustDevice ? overviewData.dustDevice.isOnline : false;
    
    const summaryText = `当前系统运行概览：Dust设备${dustOnline ? '在线' : '离线'}，Lora在线节点${onlineNodes.length}个，离线节点${offlineNodes.length}个。`;

    res.json({
      status: 'ok', onlineNodes, offlineNodes, summaryText,
      loraNodes: overviewData.loraNodes,
      dustDevice: overviewData.dustDevice
    });
  } catch (err) {
    console.error('[Agent] 概览查询失败:', err);
    res.status(500).json({ error: '查询失败' });
  }
});

// ========== 大模型聊天接口（本地 llama-server + MCP 只读工具） ==========
app.post('/api/agent/chat', async (req, res) => {
  const { userInput } = req.body;
  if (!userInput) return res.status(400).json({ error: 'userInput参数必传' });

  console.log('[Agent] 收到用户问题:', userInput);

  try {
    const answer = await handleAgentChat(userInput);
    res.json({ status: 'ok', answer: answer });
  } catch (err) {
    console.error('[Agent] Chat处理整体失败:', err);
    res.status(500).json({ error: '处理失败' });
  }
});


// ========== 管理员认证（替代前端硬编码 admin/admin123） ==========
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const ADMIN_TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || '';
const ADMIN_TOKEN_TTL = Number(process.env.ADMIN_TOKEN_TTL || 43200);
const loginAttempts = new Map();

function authConfigured() {
  return Boolean(ADMIN_PASSWORD_HASH && ADMIN_TOKEN_SECRET);
}

function authMissingMessage() {
  return '管理员凭证未配置：请在服务器 .env 设置 ADMIN_PASSWORD_HASH 与 ADMIN_TOKEN_SECRET，然后重启 iot-agent';
}

function verifyPassword(password) {
  const parts = String(ADMIN_PASSWORD_HASH).split(':');
  if (parts.length !== 2) return false;
  const salt = Buffer.from(parts[0], 'hex');
  const expected = Buffer.from(parts[1], 'hex');
  if (!salt.length || !expected.length) return false;
  const actual = crypto.scryptSync(String(password || ''), salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', ADMIN_TOKEN_SECRET).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function readToken(token) {
  const [body, signature] = String(token || '').split('.');
  if (!body || !signature || !ADMIN_TOKEN_SECRET) return null;
  const expected = crypto.createHmac('sha256', ADMIN_TOKEN_SECRET).update(body).digest('base64url');
  const given = Buffer.from(signature);
  const target = Buffer.from(expected);
  if (given.length !== target.length || !crypto.timingSafeEqual(given, target)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (err) {
    return null;
  }
}

function requireAuth(req, res, next) {
  if (!authConfigured()) return res.status(503).json({ error: authMissingMessage() });
  const header = String(req.headers.authorization || '');
  const payload = readToken(header.startsWith('Bearer ') ? header.slice(7) : '');
  if (!payload) return res.status(401).json({ error: '登录已过期，请重新登录' });
  req.admin = payload;
  return next();
}

app.post('/api/agent/auth/login', (req, res) => {
  if (!authConfigured()) return res.status(503).json({ error: authMissingMessage() });
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const record = loginAttempts.get(ip);
  if (record && record.resetAt > now && record.count >= 5) {
    return res.status(429).json({ error: '尝试次数过多，请 5 分钟后再试' });
  }
  const { username, password } = req.body || {};
  const ok = String(username || '') === ADMIN_USER && verifyPassword(password);
  if (!ok) {
    loginAttempts.set(ip, record && record.resetAt > now
      ? { count: record.count + 1, resetAt: record.resetAt }
      : { count: 1, resetAt: now + 5 * 60 * 1000 });
    return res.status(401).json({ error: '账号或密码不正确' });
  }
  loginAttempts.delete(ip);
  const exp = Math.floor(now / 1000) + ADMIN_TOKEN_TTL;
  return res.json({ status: 'ok', token: signToken({ u: ADMIN_USER, exp }), expires_at: exp, user: ADMIN_USER });
});

app.get('/api/agent/auth/check', requireAuth, (req, res) => {
  res.json({ status: 'ok', user: req.admin.u, expires_at: req.admin.exp });
});

// ========== 告警中心（只读查询 + 确认/恢复） ==========
const ALERT_DEVICE_IDS = ['*', 'dust', 'node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6', 'node_7'];
const ALERT_STATUSES = ['open', 'ack', 'resolved'];
const ALERT_LEVELS = ['high', 'warn', 'info'];
const RULE_METRICS = ['offline', 'temperature', 'humidity', 'co2', 'ch2o', 'tvoc', 'pm25', 'pm10', 'adc1'];
const RULE_OPERATORS = ['gt', 'gte', 'lt', 'lte', 'eq'];

function toInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

app.get('/api/agent/alerts', requireAuth, async (req, res) => {
  try {
    const status = ALERT_STATUSES.includes(req.query.status) ? req.query.status : null;
    const level = ALERT_LEVELS.includes(req.query.level) ? req.query.level : null;
    const device = req.query.device !== '*' && ALERT_DEVICE_IDS.includes(req.query.device) ? req.query.device : null;
    const limit = Math.min(Math.max(toInt(req.query.limit, 50), 1), 200);
    const offset = Math.max(toInt(req.query.offset, 0), 0);

    const where = [];
    const params = [];
    if (status) { where.push('a.status = ?'); params.push(status); }
    if (level) { where.push('a.level = ?'); params.push(level); }
    if (device) { where.push('a.device_id = ?'); params.push(device); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [rows] = await dbPool.execute(
      `SELECT a.*, r.name AS rule_name FROM alerts a LEFT JOIN alert_rules r ON r.id = a.rule_id ` +
      `${whereSql} ` +
      `ORDER BY FIELD(a.status, 'open', 'ack', 'resolved'), FIELD(a.level, 'high', 'warn', 'info'), a.last_seen DESC ` +
      `LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const [[countRow]] = await dbPool.execute(`SELECT COUNT(*) AS total FROM alerts a ${whereSql}`, params);
    res.json({ status: 'ok', total: Number(countRow.total || 0), items: rows });
  } catch (err) {
    console.error('[Agent] 告警查询失败:', err.message);
    res.status(500).json({ error: `告警查询失败：${err.message}` });
  }
});

app.get('/api/agent/alerts/stats', requireAuth, async (req, res) => {
  try {
    const [[row]] = await dbPool.query(
      `SELECT
         SUM(status = 'open') AS open_count,
         SUM(status = 'ack') AS ack_count,
         SUM(status <> 'resolved') AS active_count,
         SUM(status <> 'resolved' AND level = 'high') AS high_count,
         SUM(status <> 'resolved' AND level = 'warn') AS warn_count,
         SUM(DATE(first_seen) = CURDATE()) AS today_new,
         SUM(status = 'resolved' AND DATE(resolved_at) = CURDATE()) AS today_resolved
       FROM alerts`,
    );
    const pick = (v) => Number(v || 0);
    res.json({
      status: 'ok',
      stats: {
        open: pick(row.open_count),
        ack: pick(row.ack_count),
        active: pick(row.active_count),
        high: pick(row.high_count),
        warn: pick(row.warn_count),
        todayNew: pick(row.today_new),
        todayResolved: pick(row.today_resolved),
      },
    });
  } catch (err) {
    console.error('[Agent] 告警统计失败:', err.message);
    res.status(500).json({ error: `告警统计失败：${err.message}` });
  }
});

app.post('/api/agent/alerts/:id/ack', requireAuth, async (req, res) => {
  try {
    const id = toInt(req.params.id, 0);
    if (id <= 0) return res.status(400).json({ error: '告警 ID 不合法' });
    const note = String((req.body && req.body.note) || '').slice(0, 240);
    const [result] = await dbPool.execute(
      "UPDATE alerts SET status = 'ack', ack_by = ?, ack_at = NOW(), ack_note = ?, dedupe_key = NULL WHERE id = ? AND status = 'open'",
      [req.admin.u, note, id],
    );
    if (!result.affectedRows) {
      const [[current]] = await dbPool.execute('SELECT status FROM alerts WHERE id = ?', [id]);
      if (!current) return res.status(404).json({ error: '告警不存在' });
      return res.status(409).json({ error: `当前状态为 ${current.status}，不能重复确认` });
    }
    console.info(`[Agent] 告警 ${id} 已确认，操作人 ${req.admin.u}`);
    res.json({ status: 'ok', id, state: 'ack' });
  } catch (err) {
    res.status(500).json({ error: `确认失败：${err.message}` });
  }
});

app.post('/api/agent/alerts/:id/resolve', requireAuth, async (req, res) => {
  try {
    const id = toInt(req.params.id, 0);
    if (id <= 0) return res.status(400).json({ error: '告警 ID 不合法' });
    const note = String((req.body && req.body.note) || '').slice(0, 240);
    const [result] = await dbPool.execute(
      "UPDATE alerts SET status = 'resolved', resolved_at = NOW(), dedupe_key = NULL, " +
      "ack_note = CONCAT_WS(' | ', NULLIF(ack_note, ''), ?) WHERE id = ? AND status <> 'resolved'",
      [note ? `手动恢复：${note}` : '手动恢复', id],
    );
    if (!result.affectedRows) {
      const [[current]] = await dbPool.execute('SELECT status FROM alerts WHERE id = ?', [id]);
      if (!current) return res.status(404).json({ error: '告警不存在' });
      return res.status(409).json({ error: `告警已是 ${current.status} 状态` });
    }
    console.info(`[Agent] 告警 ${id} 已手动恢复，操作人 ${req.admin.u}`);
    res.json({ status: 'ok', id, state: 'resolved' });
  } catch (err) {
    res.status(500).json({ error: `恢复失败：${err.message}` });
  }
});

app.post('/api/agent/alerts/scan', requireAuth, async (req, res) => {
  try {
    const result = await scanOnce(dbPool, { logger: console });
    res.json({ status: 'ok', result });
  } catch (err) {
    res.status(500).json({ error: `扫描失败：${err.message}` });
  }
});

// ========== 邮件通知：收件人管理 + 汇总发送 ==========
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

app.get('/api/agent/notify-channels', requireAuth, async (req, res) => {
  try {
    const [rows] = await dbPool.query('SELECT * FROM notify_channels ORDER BY id');
    res.json({ status: 'ok', items: rows, smtp_configured: smtpConfigured() });
  } catch (err) {
    res.status(500).json({ error: `收件人查询失败：${err.message}` });
  }
});

app.post('/api/agent/notify-channels', requireAuth, async (req, res) => {
  const body = req.body || {};
  const address = String(body.address || '').trim();
  const minLevel = ALERT_LEVELS.includes(body.min_level) ? body.min_level : 'warn';
  if (!EMAIL_PATTERN.test(address)) return res.status(400).json({ error: '邮箱格式不正确' });
  try {
    const [result] = await dbPool.execute(
      "INSERT INTO notify_channels (type, address, min_level) VALUES ('email', ?, ?)",
      [address, minLevel],
    );
    res.status(201).json({ status: 'ok', id: result.insertId });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '该邮箱已存在' });
    res.status(500).json({ error: `添加失败：${err.message}` });
  }
});

app.delete('/api/agent/notify-channels/:id', requireAuth, async (req, res) => {
  const id = toInt(req.params.id, 0);
  if (id <= 0) return res.status(400).json({ error: 'ID 不合法' });
  try {
    const [result] = await dbPool.execute('DELETE FROM notify_channels WHERE id = ?', [id]);
    if (!result.affectedRows) return res.status(404).json({ error: '收件人不存在' });
    res.json({ status: 'ok', id });
  } catch (err) {
    res.status(500).json({ error: `删除失败：${err.message}` });
  }
});

app.get('/api/agent/notify-status', requireAuth, async (req, res) => {
  try {
    const today = await countToday(dbPool);
    const recipients = await loadRecipients(dbPool);
    res.json({
      status: 'ok',
      smtp_configured: smtpConfigured(),
      email_enabled: await isEmailEnabled(dbPool),
      recipients: recipients.length,
      today_count: today.count,
      max_per_day: Number(process.env.ALERT_EMAIL_MAX_PER_DAY || 3),
      last_sent_at: today.lastAt,
    });
  } catch (err) {
    res.status(500).json({ error: `状态查询失败：${err.message}` });
  }
});

// 开关邮件通知（网页上随时切换；关闭后自动与手动都不发）
app.post('/api/agent/notify-settings', requireAuth, async (req, res) => {
  const raw = req.body ? req.body.email_enabled : undefined;
  if (raw === undefined) return res.status(400).json({ error: '缺少 email_enabled' });
  const enabled = raw === true || raw === 1 || raw === '1' || raw === 'true';
  try {
    await setEmailEnabled(dbPool, enabled);
    res.json({ status: 'ok', email_enabled: enabled });
  } catch (err) {
    res.status(500).json({ error: `保存失败：${err.message}` });
  }
});

// 手动触发一封汇总邮件（force=true 表示忽略"已通知过"，但仍受每日上限约束）
app.post('/api/agent/alerts/notify', requireAuth, async (req, res) => {
  try {
    const result = await sendDigest(dbPool, { force: Boolean(req.body && req.body.force), logger: console });
    res.json({ status: 'ok', ...result });
  } catch (err) {
    res.status(500).json({ error: `发送失败：${err.message}` });
  }
});

// ========== 设备台账（站点 / 网关 / 设备） ==========
app.get('/api/agent/ledger', requireAuth, async (req, res) => {
  try {
    const [sites] = await dbPool.query('SELECT * FROM sites ORDER BY id');
    const [gateways] = await dbPool.query('SELECT * FROM gateways ORDER BY id');
    const [devices] = await dbPool.query(
      'SELECT d.id, d.name, d.type, d.site_id, s.name AS site_name, ' +
      'd.gateway_id, g.name AS gateway_name, d.model, d.install_position, d.comm_type, ' +
      'd.expected_interval_seconds, ' +
      "DATE_FORMAT(d.install_date, '%Y-%m-%d') AS install_date, " +
      "DATE_FORMAT(d.warranty_until, '%Y-%m-%d') AS warranty_until, " +
      "DATE_FORMAT(d.battery_replaced_at, '%Y-%m-%d') AS battery_replaced_at, " +
      'd.owner, d.contact, d.note, d.enabled, d.created_at, d.updated_at ' +
      'FROM devices d LEFT JOIN sites s ON s.id = d.site_id ' +
      'LEFT JOIN gateways g ON g.id = d.gateway_id ' +
      "ORDER BY FIELD(d.type, 'dust', 'lora'), d.id",
    );
    res.json({ status: 'ok', sites, gateways, devices });
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.status(500).json({ error: '台账表不存在，请先在服务器执行 sql/ledger.sql' });
    }
    res.status(500).json({ error: `台账查询失败：${err.message}` });
  }
});

app.put('/api/agent/ledger/devices/:id', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    const [[device]] = await dbPool.execute('SELECT id, type FROM devices WHERE id = ?', [id]);
    if (!device) return res.status(404).json({ error: '设备不存在' });

    const body = req.body || {};
    const name = String(body.name || '').trim().slice(0, 100);
    if (!name) return res.status(400).json({ error: '设备名称不能为空' });

    const interval = Math.trunc(Number(body.expected_interval_seconds));
    if (!Number.isFinite(interval) || interval < 10 || interval > 86400) {
      return res.status(400).json({ error: '上报周期需在 10 ~ 86400 秒之间' });
    }

    const dateOrNull = (value) => {
      const text = String(value || '').trim();
      if (!text) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error('日期格式应为 YYYY-MM-DD');
      return text;
    };
    let installDate;
    let warrantyUntil;
    let batteryDate;
    try {
      installDate = dateOrNull(body.install_date);
      warrantyUntil = dateOrNull(body.warranty_until);
      batteryDate = dateOrNull(body.battery_replaced_at);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    let siteId = body.site_id === undefined || body.site_id === '' || body.site_id === null
      ? null : toInt(body.site_id, 0);
    if (siteId) {
      const [[site]] = await dbPool.execute('SELECT id FROM sites WHERE id = ?', [siteId]);
      if (!site) return res.status(400).json({ error: '站点不存在' });
    }

    let gatewayId = body.gateway_id === undefined || body.gateway_id === '' || body.gateway_id === null
      ? null : toInt(body.gateway_id, 0);
    if (device.type === 'dust') {
      gatewayId = null; // NB-IoT 直连，不归属 LoRa 网关
    } else if (!gatewayId) {
      return res.status(400).json({ error: 'LoRa 节点必须关联一个网关' });
    }
    if (gatewayId) {
      const [[gateway]] = await dbPool.execute('SELECT id FROM gateways WHERE id = ?', [gatewayId]);
      if (!gateway) return res.status(400).json({ error: '网关不存在' });
    }

    const enabled = body.enabled === false || body.enabled === 0 || body.enabled === '0' ? 0 : 1;
    await dbPool.execute(
      'UPDATE devices SET name = ?, site_id = ?, gateway_id = ?, install_position = ?, ' +
      'expected_interval_seconds = ?, install_date = ?, warranty_until = ?, battery_replaced_at = ?, ' +
      'owner = ?, contact = ?, note = ?, enabled = ? WHERE id = ?',
      [
        name, siteId, gatewayId,
        String(body.install_position || '').trim().slice(0, 128),
        interval, installDate, warrantyUntil, batteryDate,
        String(body.owner || '').trim().slice(0, 64),
        String(body.contact || '').trim().slice(0, 64),
        String(body.note || '').trim().slice(0, 255),
        enabled, id,
      ],
    );
    res.json({ status: 'ok', id });
  } catch (err) {
    res.status(500).json({ error: `台账保存失败：${err.message}` });
  }
});

// ========== 告警规则 CRUD ==========
function validateRule(body) {
  const name = String((body && body.name) || '').trim();
  if (!name) return { error: '规则名称不能为空' };
  const deviceId = ALERT_DEVICE_IDS.includes(body.device_id) ? body.device_id : null;
  if (!deviceId) return { error: 'device_id 不合法（* / dust / node_1~node_7）' };
  const metric = RULE_METRICS.includes(body.metric) ? body.metric : null;
  if (!metric) return { error: `metric 不合法，可选：${RULE_METRICS.join(' / ')}` };
  const operator = RULE_OPERATORS.includes(body.operator) ? body.operator : 'gt';
  const level = ALERT_LEVELS.includes(body.level) ? body.level : 'warn';
  const threshold = Number(body.threshold);
  if (!Number.isFinite(threshold)) return { error: 'threshold 必须是数字' };
  return {
    value: {
      name: name.slice(0, 64),
      device_id: deviceId,
      metric,
      operator,
      level,
      threshold,
      duration_sec: Math.min(Math.max(toInt(body.duration_sec, 0), 0), 86400),
      remind_minutes: Math.min(Math.max(toInt(body.remind_minutes, 360), 0), 10080),
      notify: body.notify === false || body.notify === 0 ? 0 : 1,
      enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
    },
  };
}

app.get('/api/agent/alert-rules', requireAuth, async (req, res) => {
  try {
    const [rows] = await dbPool.query('SELECT * FROM alert_rules ORDER BY metric, device_id, id');
    res.json({ status: 'ok', items: rows });
  } catch (err) {
    res.status(500).json({ error: `规则查询失败：${err.message}` });
  }
});

app.post('/api/agent/alert-rules', requireAuth, async (req, res) => {
  const checked = validateRule(req.body || {});
  if (checked.error) return res.status(400).json({ error: checked.error });
  const r = checked.value;
  try {
    const [result] = await dbPool.execute(
      'INSERT INTO alert_rules (name, device_id, metric, operator, threshold, level, duration_sec, remind_minutes, notify, enabled) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [r.name, r.device_id, r.metric, r.operator, r.threshold, r.level, r.duration_sec, r.remind_minutes, r.notify, r.enabled],
    );
    res.status(201).json({ status: 'ok', id: result.insertId });
  } catch (err) {
    res.status(500).json({ error: `规则创建失败：${err.message}` });
  }
});

app.put('/api/agent/alert-rules/:id', requireAuth, async (req, res) => {
  const id = toInt(req.params.id, 0);
  if (id <= 0) return res.status(400).json({ error: '规则 ID 不合法' });
  const checked = validateRule(req.body || {});
  if (checked.error) return res.status(400).json({ error: checked.error });
  const r = checked.value;
  try {
    const [result] = await dbPool.execute(
      'UPDATE alert_rules SET name=?, device_id=?, metric=?, operator=?, threshold=?, level=?, ' +
      'duration_sec=?, remind_minutes=?, notify=?, enabled=? WHERE id=?',
      [r.name, r.device_id, r.metric, r.operator, r.threshold, r.level, r.duration_sec, r.remind_minutes, r.notify, r.enabled, id],
    );
    if (!result.affectedRows) return res.status(404).json({ error: '规则不存在' });
    res.json({ status: 'ok', id });
  } catch (err) {
    res.status(500).json({ error: `规则更新失败：${err.message}` });
  }
});

app.delete('/api/agent/alert-rules/:id', requireAuth, async (req, res) => {
  const id = toInt(req.params.id, 0);
  if (id <= 0) return res.status(400).json({ error: '规则 ID 不合法' });
  try {
    const [result] = await dbPool.execute('DELETE FROM alert_rules WHERE id = ?', [id]);
    if (!result.affectedRows) return res.status(404).json({ error: '规则不存在' });
    res.json({ status: 'ok', id });
  } catch (err) {
    res.status(500).json({ error: `规则删除失败：${err.message}` });
  }
});

app.listen(port, agentHost, () => {
  console.log('');
  console.log('[Agent] 4G Gateway Smart Agent 已启动');
  console.log(`[Agent] 监听: http://${agentHost}:${port}`);
  console.log(`[Agent] 本地大模型: ${LOCAL_LLM_URL}`);
  console.log(`[Agent] MCP 只读服务: ${process.env.MCP_URL || 'http://127.0.0.1:3003/mcp'}`);
  console.log('');
});
