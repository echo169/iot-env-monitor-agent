// scripts/dev-fake-llm.mjs —— 仅供本地调试，不要部署到服务器
// 作用：模拟 OpenAI 兼容接口，用来验证「模型编造数字会被拦下」。
// 用法：
//   node scripts/dev-fake-llm.mjs                       # 默认返回编造数字
//   FAKE_MODE=grounded node scripts/dev-fake-llm.mjs    # 返回与假数据一致的句子
// 也可以由 agent 侧 LOCAL_LLM_MODEL=grounded 来切换（本脚本读 body.model）。
import http from 'node:http';

const PORT = Number(process.env.FAKE_LLM_PORT || 8091);
const HOST = '127.0.0.1';

// 故意照抄旧提示词里的示例数字，用来验证拦截是否生效
const FABRICATED = '节点1在线。温度24.5°C、湿度45%、CO2 520ppm、PM2.5 35μg/m³、电压3.7V。';
// 与 dev-fake-mcp 的假数据一致
const GROUNDED = '节点1在线，温度19.4°C、湿度51.2%、CO2 487ppm、PM2.5 31.6μg/m³、电压3.71V。';
// 数字全对、但把「离线」说成「在线」——复现线上状态说反的情况（配合 FAKE_STALE=1）
const STATUS_WRONG = '节点1在线，温度25.7°C、湿度45.2%、CO2 430ppm、PM2.5 17μg/m³。';
// 一个数字都不给，却断言"没有数据"
const NO_DATA_CLAIM = '节点1暂时没有数据。';

const server = http.createServer((req, res) => {
  // FAKE_REQUIRE_AUTH=1 时模拟云端 API：没有 Authorization 头一律 401
  if (process.env.FAKE_REQUIRE_AUTH === '1' && !String(req.headers.authorization || '').startsWith('Bearer ')) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'missing api key', type: 'invalid_request_error' } }));
    return;
  }
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    let parsed = {};
    try { parsed = JSON.parse(body); } catch (err) { parsed = {}; }
    const model = String(parsed.model || process.env.FAKE_MODE || 'fabricated');
    let content = FABRICATED;
    if (/nodata/i.test(model)) content = NO_DATA_CLAIM;
    else if (/statuswrong/i.test(model)) content = STATUS_WRONG;
    else if (/grounded/i.test(model)) content = GROUNDED;
    const payload = {
      id: 'fake-1', object: 'chat.completion', model,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
});

server.listen(PORT, HOST, () => console.log(`[fake-llm] http://${HOST}:${PORT}/v1/chat/completions`));
