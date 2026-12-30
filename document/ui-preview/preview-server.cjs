/* Local-only UI preview for the static web admin.
 * Serves the real app.js/styles.css with deterministic stub API responses.
 * Not for production and never upload to the server.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const webRoot = path.resolve(__dirname, '../../iot-web-admin');
const port = Number(process.env.PREVIEW_PORT || 4174);
const indexHtml = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');

const stub = `<script>
(() => {
  const query = new URLSearchParams(location.search);
  const page = query.get('page') || 'prediction';
  const selectedNode = query.get('node') || 'node_3';
  const selectedSteps = Number(query.get('steps')) || 24;
  const theme = query.get('theme') || 'indigo';
  const healthDown = query.get('health') === 'down';
  const summaryDown = query.get('summary') === 'down';
  localStorage.setItem('iot-admin-settings', JSON.stringify({
    deviceApi: location.origin,
    agentApi: location.origin,
    predictionApi: location.origin,
    refresh: 10,
    autoRefresh: true,
    startPage: page,
    compact: query.get('compact') === '1',
    reduceMotion: false,
    theme,
    predictionDevice: selectedNode,
    predictionSteps: selectedSteps,
    interval: 1800,
    alerting: true,
  }));
  localStorage.setItem('iot-admin-token', JSON.stringify({ token: 'preview-token', exp: Math.floor(Date.now() / 1000) + 7200 }));

  window.__previewErrors = [];
  const reportError = (message) => {
    window.__previewErrors.push(String(message));
    document.title = 'PREVIEW ERROR: ' + message;
  };
  window.addEventListener('error', event => reportError(event.message));
  window.addEventListener('unhandledrejection', event => reportError(event.reason?.message || event.reason));

  const DEVICE_IDS = ['node_1','node_2','node_3','node_4','node_5','node_6','node_7'];
  const names = { node_1:'LoRa 节点 1', node_2:'LoRa 节点 2', node_3:'LoRa 节点 3', node_4:'LoRa 节点 4', node_5:'LoRa 节点 5', node_6:'LoRa 节点 6', node_7:'LoRa 节点 7' };
  const baseByNode = { node_1:30, node_2:39, node_3:62, node_4:70, node_5:34, node_6:47, node_7:37 };
  const now = Date.now();
  const FIVE_MINUTES = 5 * 60 * 1000;

  function pointFor(nodeId, sequence) {
    const base = baseByNode[nodeId] || 36;
    const value = base - 12 + 7 * Math.sin(sequence / 4) + sequence * 0.25;
    return {
      pm25: Number(value.toFixed(1)),
      pm10: Number((value * 1.32 + sequence * 0.08).toFixed(1)),
      temperature: Number((21 + 3 * Math.sin(sequence / 7) + (base - 40) * 0.02).toFixed(1)),
      humidity: Number((55 + 8 * Math.cos(sequence / 6)).toFixed(1)),
      co2: Math.round(650 + 80 * Math.sin(sequence / 5)),
      ch2o: 21,
      tvoc: 140,
      adc1: 1.24,
    };
  }

  function historyFor(nodeId) {
    const records = [];
    for (let i = 0; i < 24; i += 1) {
      const sequence = 23 - i;
      const at = now - i * FIVE_MINUTES;
      records.push({ created_at: new Date(at).toISOString(), ...pointFor(nodeId, sequence) });
    }
    return records;
  }

  function json(payload, status = 200) {
    return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
  }

  function predictionsFor(nodeId, steps) {
    const base = pointFor(nodeId, 23).pm25;
    const result = [];
    for (let i = 1; i <= steps; i += 1) {
      const value = base + i * 0.9 + 2.6 * Math.sin(i / 3);
      const spread = 3 + i * 0.32;
      result.push({
        time: new Date(now + i * FIVE_MINUTES).toISOString(),
        value: Number(value.toFixed(2)),
        lower: Number((value - spread).toFixed(2)),
        upper: Number((value + spread).toFixed(2)),
      });
    }
    return result;
  }

  const loraNodes = DEVICE_IDS.map((nodeId, index) => {
    const latest = historyFor(nodeId)[0];
    return { nodeId, isOnline: index !== 5, data: latest };
  });
  const dustData = { created_at: new Date(now - 2 * 60 * 1000).toISOString(), ...pointFor('node_2', 20), pm25: 28.5, pm10: 41.8 };

  window.fetch = async (input, options = {}) => {
    const url = new URL(input, location.href);
    const pathname = url.pathname;
    if (healthDown && pathname.startsWith('/api/prediction/')) {
      return new Response('<!doctype html><html><body><h1>Web shell fallback</h1></body></html>', {
        status: 200,
        headers: { 'Content-Type':'text/html; charset=utf-8' },
      });
    }
    if (pathname === '/api/agent/summarizeGatewayStatus') {
      if (summaryDown) return json({ error:'Preview summary outage' }, 500);
      return json({ status:'ok', loraNodes, dustDevice:{ isOnline:true, data:dustData } });
    }
    if (pathname === '/api/agent/alerts') return json({ items:[], total:0 });
    if (pathname === '/api/agent/alerts/stats') return json({ stats:{ open:0, ack:0, active:0, high:0, warn:0, todayNew:0, todayResolved:0 } });
    if (pathname === '/api/agent/getNodeHistory') {
      const nodeId = url.searchParams.get('nodeId') || 'node_1';
      return json({ status:'ok', records:historyFor(nodeId) });
    }
    if (pathname === '/api/agent/getLatestNodeData') {
      const nodeId = url.searchParams.get('nodeId') || 'node_1';
      const latest = historyFor(nodeId)[0];
      return json({ status:'ok', nodeId, online:true, pm25:String(latest.pm25), lastUpdateTime:latest.created_at });
    }
    if (pathname === '/api/device/history') {
      const deviceId = url.searchParams.get('deviceId') || 'node_1';
      const records = deviceId === 'NBIOT_BC26'
        ? historyFor('node_2').map(row => ({ ...row, pm25:Number((row.pm25 * 0.8).toFixed(1)), pm10:Number((row.pm10 * 0.8).toFixed(1)) }))
        : historyFor(deviceId);
      return json({ status:'ok', data:records });
    }
    if (pathname === '/api/agent/ledger') {
      return json({ status:'ok', sites:[{ id:1, name:'一号工地' }], gateways:[{ id:1, name:'4G LoRa 网关' }], devices:[] });
    }
    if (pathname === '/api/agent/notify-channels') return json({ items:[] });
    if (pathname === '/api/agent/notify-status') return json({ smtp_configured:true, email_enabled:true, recipients:0, today_count:0, max_per_day:3 });
    if (pathname === '/api/prediction/health') {
      return json({ status:'ok', modelLoaded:true, metrics:{ mae:2.08, r2:0.976, coverage:0.805, horizon:24, resample:'5min', device_id:'node_1', deployable:true } });
    }
    if (pathname === '/api/prediction/pm25') {
      const body = JSON.parse(options.body || '{}');
      return json({
        status:'ok', deviceId:body.deviceId, metric:'pm25', unit:'μg/m³',
        predictions:predictionsFor(body.deviceId, Number(body.steps) || 12),
        model:{ mae:2.08, r2:0.976, coverage:0.805, horizon:24, resample:'5min', device_id:'node_1', deployable:true },
      });
    }
    if (pathname === '/api/agent/auth/login') return json({ token:'preview-token', expires_at:Math.floor(Date.now() / 1000) + 7200 });
    return json({ error:'Preview stub: unknown endpoint ' + pathname }, 404);
  };
})();
</script>`;

const after = `<script>
(() => {
  const query = new URLSearchParams(location.search);
  if (query.get('page') === 'settings') setTimeout(() => { const button = document.querySelector('[data-page="settings"]'); if (button) button.click(); }, 120);
  if (query.get('advanced') === '1') setTimeout(() => { const el = document.querySelector('#service-settings'); if (el) el.open = true; }, 300);
  if (query.get('run') === '1') setTimeout(() => { const button = document.querySelector('#prediction-run'); if (button) button.click(); }, 600);
  if (query.get('run') === 'history') setTimeout(() => {
    const select = document.querySelector('#history-device');
    if (select) select.value = query.get('node') || 'node_3';
    const button = document.querySelector('#history-query');
    if (button) button.click();
  }, 1000);
  if (query.get('debug') === '1') setTimeout(() => {
    const styles = getComputedStyle(document.documentElement);
    const debug = document.createElement('pre');
    debug.id = 'preview-debug';
    debug.hidden = true;
    debug.textContent = JSON.stringify({
      actual: styles.getPropertyValue('--actual'),
      brand: styles.getPropertyValue('--brand'),
      chrome: typeof cssVar === 'function' ? cssVar('--actual', 'missing') : 'cssVar unavailable',
      errorCount: window.__previewErrors.length,
    });
    document.body.appendChild(debug);
  }, 1200);

  function writeTestResult(result) {
    const pre = document.createElement('pre');
    pre.id = 'preview-test';
    pre.hidden = true;
    pre.textContent = JSON.stringify(result);
    document.body.appendChild(pre);
  }

  if (query.get('test') === 'settings') setTimeout(async () => {
    const result = { checks:{} };
    try {
      const readSettings = () => JSON.parse(localStorage.getItem('iot-admin-settings') || '{}');
      if (!document.querySelector('#save-settings')) throw new Error('settings page did not render');
      const viewText = document.querySelector('#view').innerText;
      result.checks.dataGovernanceRemoved = !viewText.includes('数据治理');
      result.checks.themeChoices = document.querySelectorAll('input[name="setting-theme"]').length;
      result.checks.defaultPageOptions = [...document.querySelectorAll('#setting-start-page option')].map(option=>option.value);

      document.querySelector('#setting-device-api').value = 'not-a-url';
      document.querySelector('#save-settings').click();
      result.checks.invalidUrlRejected = readSettings().deviceApi !== 'not-a-url';
      result.checks.invalidUrlToast = document.querySelector('#toast').textContent;

      document.querySelector('#setting-device-api').value = 'https://api.example.test/';
      document.querySelector('#setting-agent-api').value = 'https://agent.example.test';
      document.querySelector('#setting-prediction-api').value = '';
      document.querySelector('#setting-start-page').value = 'prediction';
      document.querySelector('#setting-refresh').value = '30';
      document.querySelector('#setting-auto-refresh').checked = false;
      document.querySelector('#setting-compact').checked = true;
      document.querySelector('#setting-reduce-motion').checked = true;
      document.querySelector('input[name="setting-theme"][value="teal"]').click();
      document.querySelector('#setting-prediction-device').value = 'node_5';
      document.querySelector('#setting-prediction-steps').value = '6';
      document.querySelector('#save-settings').click();
      await new Promise(resolve => setTimeout(resolve, 120));
      const saved = readSettings();
      result.checks.saved = {
        deviceApi:saved.deviceApi,
        agentApi:saved.agentApi,
        predictionApi:saved.predictionApi,
        startPage:saved.startPage,
        refresh:saved.refresh,
        autoRefresh:saved.autoRefresh,
        compact:saved.compact,
        reduceMotion:saved.reduceMotion,
        theme:saved.theme,
        predictionDevice:saved.predictionDevice,
        predictionSteps:saved.predictionSteps,
      };
      result.checks.compactClassApplied = document.body.classList.contains('compact');
      result.checks.reduceMotionClassApplied = document.body.classList.contains('reduce-motion');
      result.checks.brandAfterTeal = document.documentElement.style.getPropertyValue('--brand');

      window.confirm = () => true;
      document.querySelector('#reset-settings').click();
      await new Promise(resolve => setTimeout(resolve, 120));
      const reset = readSettings();
      result.checks.reset = {
        startPage:reset.startPage,
        compact:reset.compact,
        theme:reset.theme,
        predictionDevice:reset.predictionDevice,
        compactClassApplied:document.body.classList.contains('compact'),
      };
      result.checks.errorCount = window.__previewErrors.length;
    } catch (error) {
      result.error = String(error.stack || error);
    }
    writeTestResult(result);
  }, 1600);

  if (query.get('test') === 'prediction') setTimeout(async () => {
    const result = { checks:{} };
    try {
      const deviceOptions = [...document.querySelectorAll('#prediction-device option')].map(option=>option.value);
      result.checks.deviceOptions = deviceOptions;
      result.checks.containsDust = deviceOptions.includes('NBIOT_BC26') || deviceOptions.includes('dust');
      result.checks.stepOptions = [...document.querySelectorAll('#prediction-steps option')].map(option=>option.value);
      result.checks.healthStatus = document.querySelector('#prediction-status')?.textContent;
      result.checks.healthDetail = document.querySelector('#prediction-model')?.textContent;
      if (query.get('run') === '1') {
        await new Promise(resolve => {
          const started = Date.now();
          const timer = setInterval(() => {
            const info = document.querySelector('#prediction-info')?.textContent || '';
            if (info.includes('已生成') || Date.now() - started > 5000) {
              clearInterval(timer);
              resolve();
            }
          }, 100);
        });
      }
      result.checks.info = document.querySelector('#prediction-info')?.textContent;
      result.checks.risk = document.querySelector('#prediction-risk')?.textContent;
      result.checks.current = document.querySelector('#prediction-current')?.textContent;
      result.checks.peak = document.querySelector('#prediction-peak')?.textContent;
      result.checks.upper = document.querySelector('#prediction-upper')?.textContent;
      result.checks.errorCount = window.__previewErrors.length;
    } catch (error) {
      result.error = String(error.stack || error);
    }
    writeTestResult(result);
  }, 1800);
})();
</script>`;

const html = indexHtml.replace('<script src="./app.js"></script>', `${stub}\n<script src="/app.js"></script>\n${after}`);
const staticFiles = new Map([
  ['/app.js', path.join(webRoot, 'app.js')],
  ['/styles.css', path.join(webRoot, 'styles.css')],
]);
const types = { '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8' };

http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store' });
    res.end(html);
    return;
  }
  if (pathname === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  const file = staticFiles.get(pathname);
  if (!file) {
    res.writeHead(404, { 'Content-Type':'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  fs.readFile(file, (error, data) => {
    if (error) return res.writeHead(404).end('Not found');
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control':'no-store' });
    res.end(data);
  });
}).listen(port, '127.0.0.1', () => {
  console.log(`IoT web UI preview: http://127.0.0.1:${port}/?page=prediction&run=1&node=node_3&steps=24`);
  console.log('Press Ctrl+C to stop.');
});
