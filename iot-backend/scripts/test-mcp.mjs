// scripts/test-mcp.mjs
// 验收脚本：连接 iot-mcp-server，打印 tools/list，并调用一次 get_latest_data('node_1')
// 用法：node scripts/test-mcp.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const MCP_URL = process.env.MCP_URL || 'http://127.0.0.1:3003/mcp';

function textOf(result) {
  const items = Array.isArray(result?.content) ? result.content : [];
  return items.filter((item) => item && item.type === 'text').map((item) => item.text || '').join('\n');
}

const client = new Client({ name: 'iot-mcp-smoke-test', version: '1.0.0' });

try {
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)));
  console.log(`[1/2] 已连接 ${MCP_URL}`);

  const { tools } = await client.listTools();
  console.log(`[2/2] 工具数量：${tools.length}`);
  for (const tool of tools) {
    const props = tool.inputSchema && tool.inputSchema.properties ? Object.keys(tool.inputSchema.properties) : [];
    console.log(`  - ${tool.name}`);
    console.log(`    描述：${(tool.description || '').slice(0, 80)}`);
    console.log(`    参数：${props.length ? props.join(', ') : '(无)'}`);
  }

  const result = await client.callTool({ name: 'get_latest_data', arguments: { device_id: 'node_1' } });
  console.log(`\n[调用] get_latest_data(node_1) -> isError=${Boolean(result.isError)}`);
  console.log(textOf(result) || JSON.stringify(result.structuredContent));
} catch (err) {
  console.error(`[失败] ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
