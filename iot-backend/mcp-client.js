// mcp-client.js
// agent-server.js 侧的 MCP 客户端封装（CommonJS，与 agent-server.js 同构）
// 只依赖 @modelcontextprotocol/sdk 的 Client + StreamableHTTPClientTransport
'use strict';

const MCP_URL = process.env.MCP_URL || 'http://127.0.0.1:3003/mcp';
const CALL_TIMEOUT_MS = Number(process.env.MCP_TIMEOUT_MS || 5000);
const TOOLS_CACHE_MS = Number(process.env.MCP_TOOLS_CACHE_MS || 60000);

// Node 18 兼容：MCP SDK 1.3x 依赖全局 Web Crypto（Node 19+ 才默认暴露）
if (!globalThis.crypto) {
  globalThis.crypto = require('node:crypto').webcrypto;
}

let cachedClient = null;
let connecting = null;
let cachedTools = null;
let cachedToolsAt = 0;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function createClient() {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');

  const client = new Client({ name: 'iot-agent-server', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL));
  await client.connect(transport);
  return client;
}

// 单例复用连接；连接失败不缓存半成品，下次调用重建
async function getClient() {
  if (cachedClient) return cachedClient;
  if (!connecting) {
    connecting = createClient()
      .then((client) => {
        cachedClient = client;
        return client;
      })
      .finally(() => { connecting = null; });
  }
  return connecting;
}

async function resetClient() {
  const stale = cachedClient;
  cachedClient = null;
  connecting = null;
  cachedTools = null;
  cachedToolsAt = 0;
  if (stale) {
    await Promise.resolve(stale.close()).catch(() => {});
  }
}

// 执行一次并对失败重试一次（工具均为只读，重试安全）
async function run(task) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const client = await getClient();
      return await withTimeout(task(client), CALL_TIMEOUT_MS, 'MCP 调用');
    } catch (err) {
      lastError = err;
      await resetClient();
      if (attempt === 0) {
        console.warn('[MCP] 调用失败，正在重试一次:', err.message);
      }
    }
  }
  throw lastError;
}

async function listTools() {
  if (cachedTools && Date.now() - cachedToolsAt < TOOLS_CACHE_MS) {
    return cachedTools;
  }
  const result = await run((client) => client.listTools());
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  cachedTools = tools;
  cachedToolsAt = Date.now();
  return tools;
}

function extractText(response) {
  const items = Array.isArray(response?.content) ? response.content : [];
  const text = items
    .filter((item) => item && item.type === 'text')
    .map((item) => item.text || '')
    .join('\n')
    .trim();
  return text;
}

async function callTool(name, args = {}) {
  const response = await run((client) => client.callTool({ name, arguments: args }));
  const text = extractText(response);

  if (response?.isError) {
    throw new Error(text || `MCP 工具 ${name} 执行失败`);
  }
  if (!text) {
    // 没有 text 内容时退回 structuredContent
    if (response && response.structuredContent) return response.structuredContent;
    throw new Error(`MCP 工具 ${name} 未返回内容`);
  }

  try {
    return JSON.parse(text);
  } catch (err) {
    return { raw: text };
  }
}

async function closeClient() {
  await resetClient();
}

module.exports = { listTools, callTool, closeClient, MCP_URL, CALL_TIMEOUT_MS };
