// scripts/dev-fake-mcp.mjs —— 仅供本地调试，不要部署到服务器
// 作用：不连 MySQL，返回一份固定的假数据，用来验证 agent 的取数与成句链路。
// 用法：node scripts/dev-fake-mcp.mjs   （默认 127.0.0.1:3013/mcp）
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { z } from 'zod';
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const PORT = Number(process.env.FAKE_MCP_PORT || 3013);
const HOST = '127.0.0.1';
const IDS = ['dust', 'node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6', 'node_7'];

// FAKE_STALE=1 时返回一份「14 天前、已离线」的记录，用来复现线上那个问题
const STALE = process.env.FAKE_STALE === '1';

const LATEST = STALE
  ? {
    device_id: 'node_1',
    found: true,
    online: false,
    age_seconds: 1208608,
    minutes_since_last_update: 20143,
    data: {
      created_at: '2026-10-29T10:30:42.000Z',
      temperature: 25.7, humidity: 45.2, co2: 430,
      ch2o: 2, tvoc: 17, pm25: 17, pm10: 21, adc1: 1.42,
    },
  }
  : {
    device_id: 'node_1',
    found: true,
    online: true,
    age_seconds: 120,
    minutes_since_last_update: 2,
    data: {
      created_at: '2026-11-11 17:20:00',
      temperature: 19.4, humidity: 51.2, co2: 487.0,
      ch2o: 0.041, tvoc: 0.087, pm25: 31.6, pm10: 44.2, adc1: 3.71,
    },
  };

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

// FAKE_EMPTY=1 时所有历史查询都返回 0 条（复现线上「数据停更后问最后几条」的场景）
const EMPTY = process.env.FAKE_EMPTY === '1';

// 生成 limit 条递增时间的假记录
function synthRecords(limit) {
  const records = [];
  for (let i = limit - 1; i >= 0; i -= 1) {
    records.push({
      created_at: new Date(Date.now() - i * 5 * 60000).toISOString(),
      temperature: Number((25.7 - i * 0.1).toFixed(1)),
      humidity: Number((45.2 + i * 0.2).toFixed(1)),
      co2: 430 + i, ch2o: 2, tvoc: 17,
      pm25: Number((17 + i).toFixed(1)), pm10: Number((21 + i).toFixed(1)), adc1: 1.42,
    });
  }
  return records;
}

function createServer() {
  const server = new McpServer({ name: 'fake-iot-mcp', version: '0.0.1' });

  server.registerTool('get_latest_data', {
    description: 'fake latest', inputSchema: { device_id: z.enum(IDS) },
  }, async () => ok(LATEST));

  server.registerTool('get_history_data', {
    description: 'fake history',
    inputSchema: {
      device_id: z.enum(IDS),
      start_time: z.string().optional(), end_time: z.string().optional(), limit: z.number().optional(),
    },
  }, async (args) => {
    console.log('[fake-mcp] get_history_data args =', JSON.stringify(args));
    if (EMPTY) {
      // 复现线上：区间内没有记录，只有一份很久以前的最后上报时间
      return ok({
        device_id: 'node_1', count: 0, records: [], summary: {},
        start_time: args.start_time || new Date(Date.now() - 86400000).toISOString(),
        end_time: args.end_time || new Date().toISOString(),
        last_record_at: '2026-10-29T10:30:42.000Z', last_record_age_seconds: 1208608,
      });
    }
    const limit = Math.max(1, Math.min(Number(args.limit) || 12, 50));
    const records = synthRecords(limit);
    const pm25Values = records.map((r) => r.pm25);
    return ok({
      device_id: 'node_1', count: records.length, records,
      summary: {
        temperature: { min: 25.7 - (limit - 1) * 0.1, max: 25.7, avg: 25.2 },
        pm25: { min: Math.min(...pm25Values), max: Math.max(...pm25Values), avg: 17 + (limit - 1) / 2 },
      },
    });
  });

  server.registerTool('get_recent_records', {
    description: 'fake recent',
    inputSchema: { device_id: z.enum(IDS), limit: z.number().optional() },
  }, async (args) => {
    console.log('[fake-mcp] get_recent_records args =', JSON.stringify(args));
    if (EMPTY) {
      return ok({
        device_id: 'node_1', count: 0, records: [], summary: {},
        last_record_at: '2026-10-29T10:30:42.000Z', last_record_age_seconds: 1208608,
      });
    }
    const limit = Math.max(1, Math.min(Number(args.limit) || 5, 50));
    const records = synthRecords(limit);
    return ok({
      device_id: 'node_1', count: records.length, records,
      summary: { pm25: { min: 17, max: 17 + limit - 1, avg: 17 + (limit - 1) / 2 } },
      last_record_at: new Date().toISOString(), last_record_age_seconds: 0,
    });
  });

  server.registerTool('get_network_overview', {
    description: 'fake overview', inputSchema: {},
  }, async () => ok({
    dust: { ...LATEST, device_id: 'dust' },
    nodes: [LATEST],
    onlineNodes: ['node_1'], offlineNodes: [], missingDevices: ['node_2'],
    summary_text: 'fake overview',
  }));

  server.registerTool('get_prediction', {
    description: 'fake prediction',
    inputSchema: { device_id: z.string().optional(), steps: z.number().optional() },
  }, async () => ok({
    device_id: 'node_1',
    predictions: [
      { time: '2026-11-11T17:25:00', value: 32.1, lower: 29.8, upper: 34.6 },
      { time: '2026-11-11T17:30:00', value: 32.8, lower: 30.1, upper: 35.9 },
    ],
  }));

  return server;
}

const app = createMcpExpressApp({ host: HOST });
app.post('/mcp', async (req, res) => {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: String(err) }, id: null });
  }
});
app.all('/mcp', (_req, res) => res.status(405).json({ error: 'method not allowed' }));

app.listen(PORT, HOST, () => console.log(`[fake-mcp] http://${HOST}:${PORT}/mcp`));
