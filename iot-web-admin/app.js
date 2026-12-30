/* Static admin client. API addresses are configurable from the Settings page. */
const DEVICE_IDS = ['node_1','node_2','node_3','node_4','node_5','node_6','node_7'];
const START_PAGES = [['dashboard','运行总览'],['devices','设备管理'],['history','历史分析'],['alerts','告警中心'],['prediction','趋势预测'],['assistant','智能助手']];
const PREDICTION_STEPS = [[6,'未来 30 分钟（6 步）'],[12,'未来 1 小时（12 步）'],[24,'未来 2 小时（24 步）']];
const PREDICTION_STEP_MINUTES = 5;
const PM25_WARN = 75;
const THEME_PALETTES = {
  indigo: { label:'深靛蓝', brand:'#263b77', accent:'#4d68bd', strong:'#1c2f62', soft:'#eef2fb', ink:'#334d92', side:'#283d7a' },
  slate: { label:'石墨灰', brand:'#344150', accent:'#5e7186', strong:'#26313d', soft:'#eef1f4', ink:'#3c4a5b', side:'#3b4a5c' },
  teal: { label:'青灰绿', brand:'#17665e', accent:'#258b80', strong:'#114f49', soft:'#eaf5f3', ink:'#1e6f66', side:'#1c6a62' },
  rose: { label:'暖灰红', brand:'#8d4658', accent:'#bd6675', strong:'#723645', soft:'#f9edf0', ink:'#7f4252', side:'#7e3e4e' },
};
const API_DEFAULTS = { deviceApi: location.origin, agentApi: location.origin, predictionApi: location.origin };
const defaults = { ...API_DEFAULTS, refresh: 10, autoRefresh: true, startPage: 'dashboard', compact: false, reduceMotion: false, theme: 'indigo', predictionDevice: 'node_1', predictionSteps: 12, interval: 1800, alerting: true };
const state = { page:'dashboard', settings:{...defaults,...JSON.parse(localStorage.getItem('iot-admin-settings')||'{}')}, overview:null, devices:[], alerts:[], history:[], chat:[{role:'assistant',content:'您好，我是环境监测智能助手。可以查询设备状态、环境数据和维护建议。'}], timer:null, loading:false, alertStats:{open:0,ack:0,active:0,high:0,warn:0,todayNew:0,todayResolved:0}, alertFilter:{status:'open',level:'',device:''}, alertsTotal:0, prediction:{health:null,history:{deviceId:null,items:[]},latest:{deviceId:null,data:null},result:null,loading:false,requestId:0} };
const $ = s => document.querySelector(s); const esc = v => String(v ?? '--').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const names = {NBIOT_BC26:'工地扬尘监测站',node_1:'LoRa 节点 1',node_2:'LoRa 节点 2',node_3:'LoRa 节点 3',node_4:'LoRa 节点 4',node_5:'LoRa 节点 5',node_6:'LoRa 节点 6',node_7:'LoRa 节点 7'};
const pageMeta = {dashboard:['运行总览','SYSTEM OPERATIONS'],devices:['设备管理','DEVICE MANAGEMENT'],history:['历史分析','HISTORICAL ANALYSIS'],alerts:['告警中心','ALERT CENTER'],prediction:['趋势预测','TREND FORECAST'],assistant:['智能助手','AI ASSISTANT'],settings:['系统设置','SYSTEM SETTINGS']};
function deviceUrl(path){return state.settings.deviceApi.replace(/\/$/,'')+path} function agentUrl(path){return state.settings.agentApi.replace(/\/$/,'')+path} function predictionUrl(path){return state.settings.predictionApi.replace(/\/$/,'')+path}
function authToken(){try{const raw=localStorage.getItem('iot-admin-token');if(!raw)return '';const obj=JSON.parse(raw);return obj&&obj.token?obj.token:''}catch(e){return ''}}
async function request(url, options={}) {
  const headers = {'Content-Type':'application/json', ...(options.headers||{})};
  const token = authToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(url, {...options, headers});
  const j = await r.json().catch(()=>({}));
  if (r.status === 401) { localStorage.removeItem('iot-admin-token'); showLogin(); throw new Error('登录已过期，请重新登录'); }
  if (!r.ok || j.status==='error') throw new Error(j.error||j.message||'服务请求失败');
  return j;
}
function num(v, digits=1){const n=Number(v);return Number.isFinite(n)?n.toFixed(digits):'--'}
function time(v){if(!v)return '--';const d=new Date(v);return Number.isNaN(+d)?String(v):d.toLocaleString('zh-CN',{hour12:false})}
function isOnline(data){const t=new Date(data?.created_at||data?.lastUpdateTime);return !Number.isNaN(+t)&&Date.now()-t<state.settings.interval*2000}
function toast(text){const el=$('#toast');el.textContent=text;el.hidden=false;setTimeout(()=>el.hidden=true,3200)}
function setSync(text, bad=false){const el=$('#sync-state');el.textContent=text;el.style.color=bad?'var(--danger)':''}
function status(online){return `<span class="badge ${online?'ok':'offline'}">${online?'在线':'离线'}</span>`}
function metric(label,value,unit,hint,level=''){return `<article class="metric-card ${level}"><div class="label">${label}</div><div class="value">${esc(value)}<span class="unit">${unit}</span></div><div class="hint">${esc(hint||'--')}</div></article>`}
function sensorRows(d){const fields=[['温度','temperature','°C'],['湿度','humidity','%'],['PM2.5','pm25','μg/m³'],['PM10','pm10','μg/m³'],['CO₂','co2','ppm'],['甲醛','ch2o','μg/m³'],['TVOC','tvoc','μg/m³'],['噪声','noise','dB'],['气压','pressure','hPa'],['风速','wind_speed','m/s'],['电压','adc1','V']];return fields.filter(([,k])=>d&&d[k]!==undefined&&d[k]!==null).map(([l,k,u])=>`<div><span>${l}</span><strong>${num(d[k],k==='adc1'?2:(k==='ch2o'||k==='tvoc'?0:1))} ${u}</strong></div>`).join('')}
function getAlerts(devices){const out=[];for(const d of devices){if(!d.online) out.push({level:'high',device:d.id,title:'设备离线',detail:`${d.name} 超过设定上报窗口未更新`,time:d.created_at});const x=d.data||{};for(const [key,label,limit,unit] of [['pm25','PM2.5',75,'μg/m³'],['pm10','PM10',150,'μg/m³'],['co2','CO₂',1000,'ppm'],['tvoc','TVOC',600,'μg/m³'],['ch2o','甲醛',80,'μg/m³']])if(Number(x[key])>limit)out.push({level:Number(x[key])>limit*1.5?'high':'warn',device:d.id,title:`${label} 超阈值`,detail:`当前 ${num(x[key],0)} ${unit}，阈值 ${limit} ${unit}`,time:d.created_at});}return out.sort((a,b)=>a.level==='high'?-1:1)}
function render(){const [title,kicker]=pageMeta[state.page];$('#page-title').textContent=title;$('#page-kicker').textContent=kicker;document.querySelectorAll('.nav-item').forEach(x=>x.classList.toggle('active',x.dataset.page===state.page));const maps={dashboard:dashboard,devices:devices,history:history,alerts:alerts,prediction:prediction,assistant:assistant,settings:settings};$('#view').innerHTML=maps[state.page]();afterRender()}
function filteredDevices(){const type=$('#device-type')?.value||'all',statusFilter=$('#device-status')?.value||'all',query=$('#device-search')?.value.trim()||'';return state.devices.filter(d=>(type==='all'||d.type===type)&&(statusFilter==='all'||(statusFilter==='online')===d.online)&&d.name.includes(query))}
function refreshDeviceTable(){const table=$('#device-table');if(table)table.innerHTML=deviceTable(filteredDevices())}
function updateLiveView(){if(state.page==='dashboard'||state.page==='alerts')render();else if(state.page==='devices')refreshDeviceTable();else if(state.page==='history'&&!document.querySelector('#history-device')?.options.length)render();else if(state.page==='assistant'&&!document.querySelector('.context-item'))render()}
function history(){const opts=state.devices.map(d=>`<option value="${d.id}">${d.name}</option>`).join('');const today=new Date().toISOString().slice(0,10), week=new Date(Date.now()-6*864e5).toISOString().slice(0,10);return `<div class="page-head"><div><h3>历史数据分析</h3><p>选择设备和日期范围，查询后可导出 CSV。</p></div></div><div class="filter"><label>监测设备<select id="history-device">${opts}</select></label><label>开始日期<input id="history-start" type="date" value="${week}" /></label><label>结束日期<input id="history-end" type="date" value="${today}" /></label><button id="history-query" class="primary">查询数据</button><button id="history-export" class="secondary">导出 CSV</button></div><article class="panel"><div class="panel-title"><h3>指标趋势</h3><span id="history-info">请选择条件后查询</span></div><div class="chart-legend"><span><i class="legend-swatch brand"></i>PM2.5</span><span><i class="legend-swatch warn"></i>PM10</span></div><canvas id="history-chart" class="chart"></canvas></article><article class="panel table-wrap" style="margin-top:16px"><table class="table"><thead><tr><th>时间</th><th>PM2.5</th><th>PM10</th><th>温度</th><th>湿度</th><th>CO₂</th><th>TVOC(μg/m³)</th></tr></thead><tbody id="history-table"><tr><td colspan="7" class="empty">尚未查询历史数据</td></tr></tbody></table></article>`}
async function loadAlerts(){const f=state.alertFilter;const qs=new URLSearchParams();if(f.status)qs.set('status',f.status);if(f.level)qs.set('level',f.level);if(f.device)qs.set('device',f.device);qs.set('limit','100');const [list,stats]=await Promise.all([request(agentUrl(`/api/agent/alerts?${qs.toString()}`)),request(agentUrl('/api/agent/alerts/stats'))]);state.alerts=list.items||[];state.alertsTotal=list.total||0;state.alertStats=stats.stats||state.alertStats;const badge=$('#nav-alert-count');const active=Number(state.alertStats.active||0);if(badge){badge.hidden=!active;badge.textContent=active}}
function alerts(){const s=state.alertStats||{};const f=state.alertFilter;const tab=(key,label,count)=>`<button class="secondary${f.status===key?' active':''}" data-alert-tab="${key}">${label}${count?` ${count}`:''}</button>`;const levelOpt=(val,label)=>`<option value="${val}" ${f.level===val?'selected':''}>${label}</option>`;const deviceOpts=['dust',...DEVICE_IDS].map(id=>`<option value="${id}" ${f.device===id?'selected':''}>${names[id]||(id==='dust'?'环境监测站':id)}</option>`).join('');return `<div class="page-head"><div><h3>告警中心</h3><p>后端规则引擎每分钟巡检；确认后记录处理人与时间，数值恢复正常会自动关闭。</p></div><div class="page-actions"><button class="secondary" data-alert-scan>立即扫描</button><button id="alert-export" class="secondary">导出</button></div></div><section class="summary-grid">${metric('未确认',s.open||0,'条','等待处理','danger')}${metric('已确认',s.ack||0,'条','处理中','warn')}${metric('高优先级',s.high||0,'条','未恢复的 high')}${metric('今日新增',s.todayNew||0,'条','含已恢复')}${metric('今日恢复',s.todayResolved||0,'条','自动或手动')}</section><div class="alerts-layout"><div class="alerts-main"><div class="filter" style="margin:12px 0">${tab('open','未确认',s.open||0)}${tab('ack','已确认',s.ack||0)}${tab('resolved','已恢复',0)}${tab('','全部',0)}<label>级别<select id="alert-filter-level">${levelOpt('','全部')}${levelOpt('high','高')}${levelOpt('warn','中')}${levelOpt('info','低')}</select></label><label>设备<select id="alert-filter-device"><option value="">全部</option>${deviceOpts}</select></label></div><div id="alert-list">${alertList()}</div></div><aside class="alerts-side"><div id="mail-panel"></div></aside></div>`}
function alertValue(a){if(a.trigger_value===null||a.trigger_value===undefined)return {value:'--',unit:''};const v=Number(a.trigger_value);if(a.metric==='offline'){const days=v/1440;if(days>=30)return {value:'30天以上',unit:''};if(days>=1)return {value:days.toFixed(1),unit:'天'};const hours=v/60;return hours>=1?{value:hours.toFixed(1),unit:'小时'}:{value:String(Math.round(v)),unit:'分钟'}}const unit=a.metric==='co2'?'ppm':a.metric==='adc1'?'V':a.metric==='temperature'?'°C':a.metric==='humidity'?'%':'μg/m³';return {value:v.toFixed(1),unit}}
function alertList(){if(!state.alerts.length)return '<div class="empty">当前筛选条件下没有告警。</div>';return `<div class="alert-grid">${state.alerts.map(a=>{const levelText=a.level==='high'?'高':a.level==='warn'?'中':'低';const statusText=a.status==='open'?'未确认':a.status==='ack'?'已确认':'已恢复';const shown=alertValue(a);const current=shown.unit?`${shown.value} ${shown.unit}`:shown.value;const threshold=a.metric==='offline'?`${Number(a.threshold)} 分钟`:`${Number(a.threshold)} ${shown.unit}`;const ackBtn=a.status==='open'?`<button class="primary" data-alert-ack="${a.id}">确认处理</button>`:'';const resolveBtn=a.status!=='resolved'?`<button class="secondary" data-alert-resolve="${a.id}">手动恢复</button>`:'';const noteBits=`${a.ack_at?` · 已确认：${esc(a.ack_by||'')} ${time(a.ack_at)}`:''}${a.ack_note?` · 备注：${esc(a.ack_note)}`:''}${a.resolved_at?` · 恢复 ${time(a.resolved_at)}`:''}`;return `<article class="alert-card ${a.level}"><div class="alert-card-head"><h4>${esc(a.rule_name||a.metric)}</h4><span class="badge ${a.level==='high'?'danger':'warn'}">${levelText}</span><span class="badge">${statusText}</span></div><p class="alert-main">${names[a.device_id]||a.device_id}：<strong>${current}</strong>（阈值 ${threshold}），出现 ${a.occurrences} 次</p><p class="small">首次 ${time(a.first_seen)} · 最近 ${time(a.last_seen)}${noteBits}</p><div class="alert-actions">${ackBtn}${resolveBtn}</div></article>`}).join('')}</div>`}
async function queryHistory(){const id=$('#history-device').value,start=$('#history-start').value,end=$('#history-end').value;if(!start||!end||start>end)return toast('请选择有效的日期范围');$('#history-info').textContent='正在查询...';try{const data=await request(deviceUrl(`/api/device/history?deviceId=${encodeURIComponent(id)}&startTime=${new Date(start+'T00:00:00').getTime()}&endTime=${new Date(end+'T23:59:59').getTime()}`));state.history=(data.data||[]).reverse();$('#history-info').textContent=`共 ${state.history.length} 条记录`;$('#history-table').innerHTML=state.history.length?state.history.map(x=>`<tr><td>${time(x.created_at)}</td><td>${num(x.pm25)}</td><td>${num(x.pm10)}</td><td>${num(x.temperature)} °C</td><td>${num(x.humidity)} %</td><td>${num(x.co2)}</td><td>${num(x.tvoc,0)}</td></tr>`).join(''):'<tr><td colspan="7" class="empty">指定时间范围内没有数据</td></tr>';drawHistoryChart()}catch(e){$('#history-info').textContent='查询失败';toast(e.message)}}
function showDevice(id){const d=state.devices.find(x=>x.id===id);if(!d)return;$('#modal-root').innerHTML=`<div class="modal-backdrop"><section class="modal"><header><div><h3>${d.name}</h3><div class="small">${d.id} · ${status(d.online)}</div></div><button class="modal-close" data-close>×</button></header><div class="detail-grid">${sensorRows(d.data)}</div><p class="muted">最近更新时间：${time(d.created_at)}</p><div class="modal-actions">${d.type==='dust'?'<button class="primary" data-control>设置上报间隔</button>':''}<button class="secondary" data-close>关闭</button></div></section></div>`}
function exportCsv(filename, rows){if(!rows.length)return toast('没有可导出的数据');const cols=Object.keys(rows[0]),csv='\ufeff'+[cols.join(','),...rows.map(r=>cols.map(k=>`"${String(r[k]??'').replaceAll('"','""')}"`).join(','))].join('\n');const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));a.download=filename;a.click();URL.revokeObjectURL(a.href)}
function startTimer(){clearInterval(state.timer);if(state.settings.autoRefresh===false)return;state.timer=setInterval(()=>{if(!document.hidden)loadOverview()},Math.max(5,Number(state.settings.refresh)||10)*1000)}
function closeModal(){$('#modal-root').innerHTML=''}
function showLogin(){clearInterval(state.timer);closeModal();document.body.classList.add('login-locked');$('#app').hidden=true;$('#login-view').hidden=false}
function boot(){document.body.classList.remove('login-locked');$('#login-view').hidden=true;$('#app').hidden=false;if(START_PAGES.some(([value])=>value===state.settings.startPage))state.page=state.settings.startPage;applyTheme();applyDisplaySettings();render();loadOverview();startTimer()}
function hasValidToken(){try{const raw=localStorage.getItem('iot-admin-token');if(!raw)return false;const obj=JSON.parse(raw);return Boolean(obj&&obj.token)&&Number(obj.exp)*1000>Date.now()+30000}catch(e){return false}}
names.NBIOT_BC26='环境监测站';
state.syncError='';
async function sendChat(q){if(!q)return;state.chat.push({role:'user',content:q},{role:'assistant',content:'',streaming:true});render();const message=state.chat.at(-1),node=$('#messages').lastElementChild;node.classList.add('stream-cursor');try{const r=await request(agentUrl('/api/agent/chat'),{method:'POST',body:JSON.stringify({userInput:q})});for(const character of(r.answer||'未获得有效回答')){message.content+=character;node.textContent=message.content;$('#messages').scrollTop=$('#messages').scrollHeight;await new Promise(done=>setTimeout(done,18))}}catch(e){message.content=`智能体服务暂时不可用：${e.message}`;node.textContent=message.content}finally{message.streaming=false;node.classList.remove('stream-cursor')}}
applyTheme();
applyDisplaySettings();
async function loadOverview(){
  if(state.loading)return;state.loading=true;state.syncError='';setSync('正在同步...');
  try{const overview=await request(agentUrl('/api/agent/summarizeGatewayStatus'));state.overview=overview;const station=overview.dustDevice?{id:'NBIOT_BC26',name:names.NBIOT_BC26,type:'dust',online:!!overview.dustDevice.isOnline,data:overview.dustDevice.data||{},created_at:overview.dustDevice.data?.created_at}:{id:'NBIOT_BC26',name:names.NBIOT_BC26,type:'dust',online:false,data:{}};state.devices=[station,...DEVICE_IDS.map(id=>{const item=(overview.loraNodes||[]).find(node=>node.nodeId===id);return{id,name:names[id],type:'lora',online:!!item?.isOnline,data:item?.data||{},created_at:item?.data?.created_at}})];await loadAlerts().catch(()=>{});setSync(`已同步 ${new Date().toLocaleTimeString('zh-CN',{hour12:false})}`);setServiceHealth('ok','数据同步正常');updateLiveView()}catch(error){state.syncError='数据服务暂不可用';setSync('数据服务暂不可用',true);setServiceHealth('danger','数据同步失败');if(state.page==='dashboard'||state.page==='devices')render()}finally{state.loading=false}
}
function dashboard(){if(state.syncError)return `<div class="page-head"><div><h3>运行总览</h3><p>系统运行状态与监测网络概览。</p></div></div><section class="panel"><div class="data-error"><div><strong>数据获取失败</strong><span>运行总览暂时无法连接，请检查服务后重试。</span><br><button class="secondary" data-action="refresh">点击重试</button></div></div></section>`;const station=state.devices[0]||{data:{}},lora=state.devices.filter(item=>item.type==='lora'),online=lora.filter(item=>item.online).length,last=state.devices.map(item=>item.created_at).filter(Boolean).sort().at(-1);return `<div class="page-head"><div><h3>运行总览</h3><p>现场环境网络的实时状态与关键指标。</p></div><div class="page-actions"><button class="secondary" data-action="refresh">刷新数据</button></div></div><section class="summary-grid">${metric('环境监测站',station.online?'在线':'离线','',time(station.created_at),station.online?'':'danger')}${metric('LoRa 在线节点',online,'/ 7',`${7-online} 个节点离线`,online<7?'warn':'')}${metric('待处理告警',state.alerts.length,'条',state.alerts[0]?.title||'运行正常',state.alerts.length?'danger':'')}${metric('PM2.5',num(station.data.pm25),'μg/m³','环境监测站',Number(station.data.pm25)>75?'warn':'')}${metric('最近更新',last?time(last).slice(11):'--','',last?'数据服务正常':'暂无数据')}</section><section class="grid-2"><article class="panel"><div class="panel-title"><h3>设备空气质量对比</h3><span>各设备最新 PM2.5 / PM10</span></div><div class="chart-legend"><span><i class="legend-swatch brand"></i>PM2.5</span><span><i class="legend-swatch warn"></i>PM10</span></div><canvas id="dashboard-chart" class="chart"></canvas></article><article class="panel"><div class="panel-title"><h3>设备网络</h3><span>状态一览</span></div>${state.devices.map(item=>`<div class="device-row"><div><div class="device-name">${item.name}</div><div class="device-sub">${item.type==='dust'?'颗粒物与气象监测':'空气质量采集节点'}</div></div><div>${status(item.online)}</div><div class="small">${time(item.created_at)}</div><button class="secondary" data-device="${item.id}">详情</button></div>`).join('')}</article></section>`}
function devices(){return `<div class="page-head"><div><h3>设备管理</h3><p>管理环境监测站与 LoRa 环境采集节点。</p></div></div><div class="filter"><label>设备类型<select id="device-type"><option value="all">全部设备</option><option value="dust">环境监测站</option><option value="lora">LoRa 节点</option></select></label><label>状态<select id="device-status"><option value="all">全部状态</option><option value="online">在线</option><option value="offline">离线</option></select></label><label>名称搜索<input id="device-search" placeholder="设备名称"></label><button class="primary" id="device-filter">查询</button></div><article class="panel table-wrap"><table class="table"><thead><tr><th>设备名称</th><th>类型</th><th>状态</th><th>最近数据时间</th><th>PM2.5</th><th>温度</th><th>湿度</th><th>健康状态</th><th>操作</th></tr></thead><tbody id="device-table">${deviceTable(state.devices)}</tbody></table></article><article class="panel table-wrap" style="margin-top:16px"><div class="panel-title"><h3>设备台账</h3><span id="ledger-summary">站点 / 网关 / 设备档案</span></div><table class="table"><thead><tr><th>设备</th><th>类型</th><th>站点</th><th>网关</th><th>安装位置</th><th>上报周期</th><th>责任人</th><th>状态</th><th>操作</th></tr></thead><tbody id="ledger-table">${ledgerTable()}</tbody></table></article>`}
function deviceTable(list){if(!list.length)return '<tr><td colspan="9" class="empty">没有符合条件的设备</td></tr>';return list.map(item=>`<tr class="clickable ${!item.online?'alert-row':''}"><td><strong>${item.name}</strong><div class="small">${item.id}</div></td><td>${item.type==='dust'?'环境监测站':'LoRa'}</td><td>${status(item.online)}</td><td>${time(item.created_at)}</td><td>${num(item.data.pm25)}</td><td>${num(item.data.temperature)} °C</td><td>${num(item.data.humidity)} %</td><td>${item.online&&!state.alerts.some(alert=>alert.device===item.id)?'<span class="badge ok">正常</span>':'<span class="badge warn">需关注</span>'}</td><td><button class="secondary" data-device="${item.id}">详情</button><button class="text-button" data-history="${item.id}">历史</button></td></tr>`).join('')}
function assistant(){const prompts=['当前有哪些设备离线？','环境监测站现在状态如何？','节点 1 最近一次数据是多少？','最近 PM2.5 是否异常？','今天环境质量怎么样？','哪些设备需要维护？'];return `<div class="page-head"><div><h3>智能助手</h3><p>基于当前监测数据提供快速分析与运维建议。</p></div></div><div class="chat-layout"><aside class="panel"><div class="panel-title"><h3>快捷问题</h3></div><div class="template-list">${prompts.map(prompt=>`<button data-question="${prompt}">${prompt}</button>`).join('')}</div></aside><article class="panel chat-box"><div id="messages" class="messages">${state.chat.map(message=>`<div class="message ${message.role}">${esc(message.content)}</div>`).join('')}</div><div class="chat-composer"><textarea id="chat-input" placeholder="输入关于设备、环境或告警的问题"></textarea><button id="chat-send" class="primary">发送</button></div></article><aside class="panel"><div class="panel-title"><h3>当前上下文</h3></div><div class="context-list">${state.devices.slice(0,4).map(item=>`<div class="context-item"><strong>${item.name}</strong>${status(item.online)}<div class="small">PM2.5 ${num(item.data.pm25)} | ${time(item.created_at)}</div></div>`).join('')}</div></aside></div>`}
$('#nav').onclick=e=>{const b=e.target.closest('[data-page]');if(b){state.page=b.dataset.page;render()}};$('#refresh-button').onclick=loadOverview;$('#logout-button').onclick=()=>{localStorage.removeItem('iot-admin-token');showLogin()};$('#modal-root').onclick=e=>{if(e.target.closest('[data-close]')||e.target.classList.contains('modal-backdrop')){closeModal();return}if(e.target.closest('[data-control]')){closeModal();state.page='settings';render()}};$('#login-form').onsubmit=async e=>{e.preventDefault();const errEl=$('#login-error');const btn=e.target.querySelector('button[type=submit]');errEl.hidden=true;btn.disabled=true;try{const r=await fetch(agentUrl('/api/agent/auth/login'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:$('#username').value.trim(),password:$('#password').value})});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'登录失败');localStorage.setItem('iot-admin-token',JSON.stringify({token:j.token,exp:j.expires_at}));boot()}catch(err){errEl.textContent=err.message;errEl.hidden=false}finally{btn.disabled=false}};if(hasValidToken())boot();else showLogin();
function afterRender(){
  if(state.page==='dashboard')drawDashboardChart();
  document.querySelectorAll('[data-action="refresh"]').forEach(button=>button.onclick=loadOverview);
  document.querySelectorAll('[data-device]').forEach(button=>button.onclick=()=>showDevice(button.dataset.device));
  document.querySelectorAll('[data-history]').forEach(button=>button.onclick=()=>{state.page='history';render();$('#history-device').value=button.dataset.history;queryHistory()});
  if(state.page==='devices')$('#device-filter').onclick=refreshDeviceTable;
  if(state.page==='history'){$('#history-query').onclick=queryHistory;$('#history-export').onclick=()=>exportCsv('环境监测历史数据.csv',state.history)}
  if(state.page==='prediction'){const run=$('#prediction-run');if(run)run.onclick=runPrediction;initPredictionPage()}
  if(state.page==='assistant'){document.querySelectorAll('[data-question]').forEach(button=>button.onclick=()=>sendChat(button.dataset.question));$('#chat-send').onclick=()=>sendChat($('#chat-input').value.trim());$('#chat-input').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendChat(e.target.value.trim())}}}
  if(state.page==='settings')initSettingsPage();
}

// ===== 告警中心交互（事件委托，避免 afterRender 多次定义导致绑定丢失）=====
state.channels = state.channels || [];
state.notifyStatus = state.notifyStatus || {smtp_configured:false,email_enabled:true,recipients:0,today_count:0,max_per_day:3};

async function loadChannels(){
  try{
    const [ch, st] = await Promise.all([
      request(agentUrl('/api/agent/notify-channels')),
      request(agentUrl('/api/agent/notify-status')),
    ]);
    state.channels = ch.items || [];
    state.notifyStatus = st || state.notifyStatus;
  }catch(err){ state.channels = []; }
  return state.channels;
}

function mailPanel(){
  const st = state.notifyStatus || {};
  const enabled = st.email_enabled !== false && st.email_enabled !== '0';
  const rows = (state.channels || []).length
    ? state.channels.map(c=>`<div class="device-row"><div><strong>${esc(c.address)}</strong><div class="small">最低级别：${esc(c.min_level)}</div></div><button class="text-button" data-channel-del="${c.id}">删除</button></div>`).join('')
    : '<p class="muted">还没有收件人，添加后新告警会以汇总邮件通知。</p>';
  return `<section class="panel"><div class="panel-title"><h3>邮件通知</h3><span>汇总发送 · 每天最多 ${st.max_per_day||3} 封</span></div>`
    + `<p class="muted" style="margin:8px 0">SMTP：${st.smtp_configured?'<span class="badge ok">已配置</span>':'<span class="badge danger">未配置</span>'}　今日已发：${st.today_count||0}/${st.max_per_day||3} 封</p>`
    + `<label class="mail-switch"><input type="checkbox" id="mail-enabled" ${enabled?'checked':''}><span><strong>${enabled?'邮件发送：已开启':'邮件发送：已关闭'}</strong><span class="small muted">关闭后即使有告警也不会发送，可随时切换</span></span></label>`
    + `<div class="mail-list">${rows}</div>`
    + `<div class="filter mail-form" style="margin-top:10px"><label>新增收件人<input id="mail-address" placeholder="name@example.com"></label>`
    + `<div class="mail-actions"><button class="primary" data-mail-add>添加</button><button class="secondary" data-mail-test>发一封汇总</button></div></div>`
    + `<p class="small muted">一封邮件包含所有未恢复告警；未处理不重复发送；超过每日上限会跳过。</p></section>`;
}

async function refreshAlertsPanel(){
  try{ await loadAlerts(); }catch(err){ toast(err.message); }
  await loadChannels();
  render();
  const box=$('#mail-panel'); if(box) box.innerHTML=mailPanel();
}

document.addEventListener('click', async (e)=>{
  const tab=e.target.closest('[data-alert-tab]');
  if(tab){ state.alertFilter.status=tab.dataset.alertTab; await refreshAlertsPanel(); return; }

  const scan=e.target.closest('[data-alert-scan]');
  if(scan){ scan.disabled=true; try{ const r=await request(agentUrl('/api/agent/alerts/scan'),{method:'POST'}); toast(`扫描完成：新增 ${r.result.opened}，恢复 ${r.result.resolved}`); await refreshAlertsPanel(); }catch(err){ toast(err.message); } finally{ scan.disabled=false; } return; }

  const alertExport=e.target.closest('#alert-export');
  if(alertExport){ exportCsv('环境监测告警.csv',state.alerts); return; }

  const ack=e.target.closest('[data-alert-ack]');
  if(ack){ const note=prompt('处理备注（可留空）：'); if(note===null) return; try{ await request(agentUrl(`/api/agent/alerts/${ack.dataset.alertAck}/ack`),{method:'POST',body:JSON.stringify({note})}); toast('已确认；若设备仍异常，下一轮会重新生成告警'); await refreshAlertsPanel(); }catch(err){ toast(err.message); } return; }

  const resolve=e.target.closest('[data-alert-resolve]');
  if(resolve){ if(!confirm('确认把这条告警标记为已恢复？')) return; try{ await request(agentUrl(`/api/agent/alerts/${resolve.dataset.alertResolve}/resolve`),{method:'POST',body:JSON.stringify({note:''})}); toast('已恢复'); await refreshAlertsPanel(); }catch(err){ toast(err.message); } return; }

  const add=e.target.closest('[data-mail-add]');
  if(add){ const input=$('#mail-address'); const address=(input&&input.value||'').trim(); if(!address){ toast('请输入邮箱地址'); return; } try{ await request(agentUrl('/api/agent/notify-channels'),{method:'POST',body:JSON.stringify({address})}); if(input) input.value=''; toast('收件人已添加'); await refreshAlertsPanel(); }catch(err){ toast(err.message); } return; }

  const del=e.target.closest('[data-channel-del]');
  if(del){ if(!confirm('删除这个收件人？')) return; try{ await request(agentUrl(`/api/agent/notify-channels/${del.dataset.channelDel}`),{method:'DELETE'}); toast('已删除'); await refreshAlertsPanel(); }catch(err){ toast(err.message); } return; }

  const test=e.target.closest('[data-mail-test]');
  if(test){ test.disabled=true; try{ const r=await request(agentUrl('/api/agent/alerts/notify'),{method:'POST',body:JSON.stringify({force:true})}); toast(r.sent?`已发送：含 ${r.count} 条告警`:`未发送：${r.reason}`); await refreshAlertsPanel(); }catch(err){ toast(err.message); } finally{ test.disabled=false; } return; }
});

document.addEventListener('change', async (e)=>{
  if(e.target.id==='alert-filter-level'){ state.alertFilter.level=e.target.value; await refreshAlertsPanel(); }
  if(e.target.id==='alert-filter-device'){ state.alertFilter.device=e.target.value; await refreshAlertsPanel(); }
  if(e.target.id==='mail-enabled'){
    const enabled=e.target.checked;
    try{
      await request(agentUrl('/api/agent/notify-settings'),{method:'POST',body:JSON.stringify({email_enabled:enabled})});
      toast(enabled?'邮件通知已开启':'邮件通知已关闭');
      await refreshAlertsPanel();
    }catch(err){ toast(err.message); e.target.checked=!enabled; }
  }
});

// 进入告警页/设备页时异步填充数据（render 已被多次定义，这里包一层）
const __baseRender = render;
render = function(){
  __baseRender();
  if(state.page==='alerts'){
    loadChannels().then(()=>{ const box=$('#mail-panel'); if(box) box.innerHTML=mailPanel(); }).catch(()=>{});
  }
  if(state.page==='devices'){
    loadLedger().then(()=>{ const body=$('#ledger-table'); if(body) body.innerHTML=ledgerTable(); ledgerSummary(); }).catch(()=>{});
  }
};

// ===== 设备台账（站点 / 网关 / 设备） =====
state.ledger = state.ledger || {sites:[], gateways:[], devices:[]};

function ledgerTable(){
  const devices = (state.ledger && state.ledger.devices) || [];
  if(!devices.length) return '<tr><td colspan="9" class="empty">暂无台账数据（请先执行 sql/ledger.sql 后刷新）</td></tr>';
  return devices.map(d=>{
    const site = d.site_name ? esc(d.site_name) : '--';
    const gateway = d.type==='dust' ? 'NB-IoT 直连（无网关）' : (d.gateway_name ? esc(d.gateway_name) : '未关联');
    const interval = Number(d.expected_interval_seconds);
    return `<tr><td><strong>${esc(d.name)}</strong><div class="small">${esc(d.id)}</div></td><td>${d.type==='dust'?'环境监测站':'LoRa 节点'}</td><td>${site}</td><td>${gateway}</td><td>${esc(d.install_position||'--')}</td><td>${interval?interval+' 秒':'--'}</td><td>${esc(d.owner||'--')}</td><td>${d.enabled?'<span class="badge ok">启用</span>':'<span class="badge warn">停用</span>'}</td><td><button class="secondary" data-ledger-edit="${esc(d.id)}">编辑</button></td></tr>`;
  }).join('');
}

function ledgerSummary(){
  const L = state.ledger || {};
  const span = $('#ledger-summary');
  if(span) span.textContent = `${(L.sites||[]).length} 个站点 · ${(L.gateways||[]).length} 个网关 · ${(L.devices||[]).length} 台设备`;
}

async function loadLedger(){
  try{
    const r = await request(agentUrl('/api/agent/ledger'));
    state.ledger = {sites: r.sites||[], gateways: r.gateways||[], devices: r.devices||[]};
  }catch(err){ state.ledger = state.ledger || {sites:[],gateways:[],devices:[]}; }
  return state.ledger;
}

async function refreshLedgerView(){
  await loadLedger();
  const body = $('#ledger-table'); if(body) body.innerHTML = ledgerTable();
  ledgerSummary();
}

function showLedgerEdit(id){
  const d = ((state.ledger && state.ledger.devices) || []).find(x=>x.id===id);
  if(!d) return;
  const sites = ((state.ledger && state.ledger.sites) || []).map(s=>`<option value="${s.id}" ${Number(d.site_id)===Number(s.id)?'selected':''}>${esc(s.name)}</option>`).join('');
  const gateways = ((state.ledger && state.ledger.gateways) || []).map(g=>`<option value="${g.id}" ${Number(d.gateway_id)===Number(g.id)?'selected':''}>${esc(g.name)}</option>`).join('');
  const gatewayField = d.type==='dust'
    ? '<div><span class="small">网关</span><p class="muted small" style="margin:6px 0">NB-IoT 直连，不归属 LoRa 网关</p></div>'
    : `<label>所属网关<select id="ledger-gateway">${gateways}</select></label>`;
  $('#modal-root').innerHTML = `<div class="modal-backdrop"><section class="modal"><header><div><h3>编辑设备台账</h3><div class="small">${esc(d.id)}</div></div><button class="modal-close" data-close>×</button></header>`
    + `<div class="detail-grid">`
    + `<label>设备名称<input id="ledger-name" value="${esc(d.name||'')}"></label>`
    + `<label>所属站点<select id="ledger-site">${sites}</select></label>`
    + gatewayField
    + `<label>安装位置<input id="ledger-position" value="${esc(d.install_position||'')}"></label>`
    + `<label>上报周期（秒）<input id="ledger-interval" type="number" min="10" max="86400" value="${esc(d.expected_interval_seconds ?? 300)}"></label>`
    + `<label>责任人<input id="ledger-owner" value="${esc(d.owner||'')}"></label>`
    + `<label>联系电话<input id="ledger-contact" value="${esc(d.contact||'')}"></label>`
    + `<label>安装日期<input id="ledger-install-date" type="date" value="${esc(d.install_date||'')}"></label>`
    + `<label>保修到期<input id="ledger-warranty-until" type="date" value="${esc(d.warranty_until||'')}"></label>`
    + `<label>电池更换日期<input id="ledger-battery-date" type="date" value="${esc(d.battery_replaced_at||'')}"></label>`
    + `<label>启用状态<select id="ledger-enabled"><option value="1" ${d.enabled?'selected':''}>启用</option><option value="0" ${!d.enabled?'selected':''}>停用</option></select></label>`
    + `<label>备注<input id="ledger-note" value="${esc(d.note||'')}"></label>`
    + `</div><div class="modal-actions"><button class="secondary" data-close>取消</button><button class="primary" data-ledger-save="${esc(d.id)}">保存</button></div></section></div>`;
}

document.addEventListener('click', async (e)=>{
  const editBtn = e.target.closest('[data-ledger-edit]');
  if(editBtn){ showLedgerEdit(editBtn.dataset.ledgerEdit); return; }
  const saveBtn = e.target.closest('[data-ledger-save]');
  if(saveBtn){
    const id = saveBtn.dataset.ledgerSave;
    const d = ((state.ledger && state.ledger.devices) || []).find(x=>x.id===id);
    const gatewayEl = $('#ledger-gateway');
    const payload = {
      name: $('#ledger-name').value.trim(),
      site_id: $('#ledger-site').value,
      gateway_id: (d && d.type==='dust') ? null : (gatewayEl ? gatewayEl.value : null),
      install_position: $('#ledger-position').value.trim(),
      expected_interval_seconds: Number($('#ledger-interval').value),
      owner: $('#ledger-owner').value.trim(),
      contact: $('#ledger-contact').value.trim(),
      install_date: $('#ledger-install-date').value,
      warranty_until: $('#ledger-warranty-until').value,
      battery_replaced_at: $('#ledger-battery-date').value,
      note: $('#ledger-note').value.trim(),
      enabled: $('#ledger-enabled').value === '1',
    };
    saveBtn.disabled = true;
    try{
      await request(agentUrl(`/api/agent/ledger/devices/${encodeURIComponent(id)}`), {method:'PUT', body: JSON.stringify(payload)});
      toast('台账已保存');
      closeModal();
      await refreshLedgerView();
    }catch(err){ toast(err.message); saveBtn.disabled = false; }
    return;
  }
});

// ===== 主题、显示偏好与表单辅助 =====
function cssVar(name, fallback=''){
  try{ return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; }
  catch(error){ return fallback; }
}

function hexToRgba(hex, alpha=1){
  const value = String(hex || '').trim();
  const normalized = value.replace('#','');
  const full = normalized.length === 3 ? normalized.split('').map(c=>c+c).join('') : normalized;
  if(!/^[0-9a-f]{6}$/i.test(full)) return value;
  const number = parseInt(full, 16);
  return `rgba(${(number >> 16) & 255}, ${(number >> 8) & 255}, ${number & 255}, ${alpha})`;
}

function applyTheme(){
  const theme = THEME_PALETTES[state.settings.theme] || THEME_PALETTES.indigo;
  const root = document.documentElement.style;
  root.setProperty('--brand', theme.brand);
  root.setProperty('--accent', theme.accent);
  root.setProperty('--brand-strong', theme.strong);
  root.setProperty('--brand-soft', theme.soft);
  root.setProperty('--brand-ink', theme.ink);
  root.setProperty('--brand-side', theme.side);
  root.setProperty('--brand-band', hexToRgba(theme.accent, 0.14));
  root.setProperty('--brand-band-edge', hexToRgba(theme.accent, 0.4));
}

function applyDisplaySettings(){
  document.body.classList.toggle('compact', !!state.settings.compact);
  document.body.classList.toggle('reduce-motion', !!state.settings.reduceMotion);
}

function setServiceHealth(status, text){
  const dot = $('#service-dot');
  const label = $('#service-status-text');
  if(dot){
    dot.classList.toggle('pending', status === 'pending');
    dot.classList.toggle('danger', status === 'danger');
  }
  if(label) label.textContent = text;
}

function optionsHtml(items, selected){
  return items.map(([value,label])=>`<option value="${esc(value)}"${String(value)===String(selected)?' selected':''}>${esc(label)}</option>`).join('');
}

function normalizeBaseUrl(raw){
  const value = String(raw ?? '').trim().replace(/\/+$/,'');
  if(!value) return '';
  try{
    const url = new URL(value);
    return ['http:','https:'].includes(url.protocol) ? value : null;
  }catch(error){ return null; }
}

function drawDashboardChart(){
  if($('#dashboard-chart')){
    draw($('#dashboard-chart'),[
      {values:state.devices.map(item=>Number(item.data?.pm25)),color:cssVar('--brand','#263b77')},
      {values:state.devices.map(item=>Number(item.data?.pm10)),color:cssVar('--warn','#d78b23')},
    ],state.devices.map(item=>item.name),{unit:'μg/m³'});
  }
}

function drawHistoryChart(){
  if($('#history-chart')){
    draw($('#history-chart'),[
      {values:state.history.map(item=>Number(item.pm25)),color:cssVar('--brand','#263b77')},
      {values:state.history.map(item=>Number(item.pm10)),color:cssVar('--warn','#d78b23')},
    ],state.history.map(item=>time(item.created_at).slice(5,16)),{unit:'μg/m³'});
  }
}

function redrawCurrentChart(){
  if(state.page==='dashboard') drawDashboardChart();
  else if(state.page==='history') drawHistoryChart();
  else if(state.page==='prediction') drawPredictionChart();
}

// ===== 趋势预测（LoRa node_1~node_7，每步 5 分钟，最多 24 步）=====
function prediction(){
  const s = state.settings;
  const device = DEVICE_IDS.includes(s.predictionDevice) ? s.predictionDevice : 'node_1';
  const steps = PREDICTION_STEPS.some(([value])=>value===Number(s.predictionSteps)) ? Number(s.predictionSteps) : 12;
  return `<div class="page-head">
    <div><h3>趋势预测</h3><p>基于 LoRa 节点连续监测数据的 PM2.5 分位数预测，每步约 5 分钟，最长 2 小时。</p></div>
    <div class="page-actions"><button class="secondary" id="prediction-health-check">检查服务</button></div>
  </div>
  <div class="filter prediction-filter">
    <label>LoRa 节点<select id="prediction-device">${optionsHtml(DEVICE_IDS.map(id=>[id,names[id]]),device)}</select></label>
    <label>预测时长<select id="prediction-steps">${optionsHtml(PREDICTION_STEPS,steps)}</select></label>
    <button id="prediction-run" class="primary">开始预测</button>
  </div>
  <div class="prediction-layout">
    <article class="panel">
      <div class="panel-title"><h3>PM2.5 预测趋势</h3><span id="prediction-info">等待节点数据</span></div>
      <div class="chart-legend" aria-label="图例">
        <span><i class="legend-swatch actual"></i>实测 PM2.5</span>
        <span><i class="legend-swatch brand"></i>预测中位数 P50</span>
        <span><i class="legend-swatch band"></i>P10–P90 区间</span>
        <span><i class="legend-swatch threshold"></i>警戒线 75</span>
      </div>
      <canvas id="prediction-chart" class="chart"></canvas>
      <p class="chart-note" id="prediction-note">实线为节点实测值；预测值与区间由服务器端 ONNX 模型给出，仅供运行参考。</p>
    </article>
    <aside class="prediction-kpi">
      <article class="panel kpi-card"><span class="kpi-label">当前 PM2.5</span><strong class="kpi-value" id="prediction-current">--</strong><span class="small" id="prediction-current-time">等待节点数据</span></article>
      <article class="panel kpi-card"><span class="kpi-label">预测中位数峰值</span><strong class="kpi-value" id="prediction-peak">--</strong><span class="small" id="prediction-peak-hint">P50 · μg/m³</span></article>
      <article class="panel kpi-card"><span class="kpi-label">预测上界峰值</span><strong class="kpi-value" id="prediction-upper">--</strong><span class="small" id="prediction-upper-hint">P90 · μg/m³</span></article>
      <article class="panel kpi-card"><span class="kpi-label">超标风险</span><strong class="kpi-value" id="prediction-risk">--</strong><span class="small" id="prediction-risk-hint">阈值 ${PM25_WARN} μg/m³</span></article>
      <article class="panel kpi-card"><span class="kpi-label">预测服务</span><strong class="kpi-value kpi-small" id="prediction-status" data-state="loading">检测中</strong><span class="small" id="prediction-model">检查服务状态…</span></article>
    </aside>
  </div>`;
}

async function predictionRequest(path, options={}){
  const response = await fetch(predictionUrl(path), {
    ...options,
    headers:{'Content-Type':'application/json',...(options.headers||{})},
  });
  const type = response.headers.get('content-type') || '';
  if(!type.includes('application/json')) throw new Error('预测服务未部署或接口未正确代理');
  const payload = await response.json().catch(()=>({}));
  if(!response.ok){
    const detail = payload.detail ?? payload.error ?? payload.message;
    const message = typeof detail === 'string' ? detail : (detail ? JSON.stringify(detail) : `预测服务返回 ${response.status}`);
    throw new Error(message);
  }
  return payload;
}

async function fetchPredictionHealth(){
  try{
    const response = await fetch(predictionUrl('/api/prediction/health'), {cache:'no-store'});
    const type = response.headers.get('content-type') || '';
    if(!type.includes('application/json')) return {ok:false,kind:'missing',message:'未找到预测接口，请确认 Nginx 已代理 /api/prediction/'};
    const payload = await response.json().catch(()=>({}));
    if(!response.ok) return {ok:false,kind:'http',status:response.status,message:`预测服务返回 ${response.status}，请检查服务日志`};
    if(!payload.modelLoaded) return {ok:false,kind:'unloaded',metrics:payload.metrics||{},message:'模型尚未加载，请把 models/ 部署到服务器 MODEL_DIR'};
    return {ok:true,metrics:payload.metrics||{},message:'预测服务正常'};
  }catch(error){
    return {ok:false,kind:'network',message:'无法连接预测服务，请确认 iot-prediction-api 已启动'};
  }
}

function updatePredictionHealthUi(health){
  const status = $('#prediction-status');
  const model = $('#prediction-model');
  if(!status) return;
  if(!health){
    status.textContent = '检测中';
    status.dataset.state = 'loading';
    if(model) model.textContent = '检查服务状态…';
    return;
  }
  if(health.ok){
    const metrics = health.metrics || {};
    const parts = [];
    if(Number.isFinite(Number(metrics.mae))) parts.push(`MAE ${Number(metrics.mae).toFixed(2)}`);
    if(Number.isFinite(Number(metrics.coverage))) parts.push(`覆盖率 ${(Number(metrics.coverage)*100).toFixed(0)}%`);
    if(Number.isFinite(Number(metrics.horizon))) parts.push(`最长 ${Number(metrics.horizon)} 步`);
    status.textContent = '服务就绪';
    status.dataset.state = 'ok';
    if(model) model.textContent = parts.join(' · ') || '模型已加载';
    return;
  }
  status.textContent = health.kind === 'missing' ? '未部署'
    : health.kind === 'unloaded' ? '模型未加载'
    : health.kind === 'network' ? '未连接'
    : '服务异常';
  status.dataset.state = health.kind === 'unloaded' ? 'warn' : 'danger';
  if(model) model.textContent = health.message || '请检查服务部署';
}

async function checkPredictionHealth(verbose=false){
  const health = await fetchPredictionHealth();
  state.prediction.health = health;
  updatePredictionHealthUi(health);
  const info = $('#prediction-info');
  if(info && !state.prediction.result && !state.prediction.loading){
    const current = (info.textContent || '').trim();
    if(health.ok && ['等待节点数据','等待预测','预测服务未就绪，当前显示实测数据'].includes(current)){
      info.textContent = '服务已就绪，点击「开始预测」查看未来趋势';
    }else if(!health.ok && (current === '等待节点数据' || current === '等待预测')){
      info.textContent = '预测服务未就绪，当前显示实测数据';
    }
  }
  if(verbose) toast(health.ok ? '预测服务正常，模型已加载' : (health.message || '预测服务未就绪'));
  return health;
}

function updateCurrentKpi(){
  const current = $('#prediction-current');
  if(!current) return;
  const latest = state.prediction.latest || {};
  const data = latest.data || {};
  const value = Number(data.pm25);
  const currentTime = $('#prediction-current-time');
  if(Number.isFinite(value)){
    current.textContent = num(value);
    if(currentTime) currentTime.textContent = `更新于 ${time(data.lastUpdateTime || data.created_at)}`;
  }else{
    current.textContent = '--';
    if(currentTime) currentTime.textContent = '暂无节点数据';
  }
}

function clearPredictionResult(infoText='等待预测'){
  state.prediction.result = null;
  const info = $('#prediction-info');
  if(info) info.textContent = infoText;
  const peak = $('#prediction-peak'), upper = $('#prediction-upper'), risk = $('#prediction-risk');
  if(peak) peak.textContent = '--';
  if(upper) upper.textContent = '--';
  if(risk){ risk.textContent = '--'; delete risk.dataset.state; }
  const peakHint = $('#prediction-peak-hint'), upperHint = $('#prediction-upper-hint'), riskHint = $('#prediction-risk-hint');
  if(peakHint) peakHint.textContent = 'P50 · μg/m³';
  if(upperHint) upperHint.textContent = 'P90 · μg/m³';
  if(riskHint) riskHint.textContent = `阈值 ${PM25_WARN} μg/m³`;
  drawPredictionChart();
}

function drawPredictionChart(){
  const canvas = $('#prediction-chart');
  if(!canvas) return;
  const selected = $('#prediction-device')?.value || '';
  const history = state.prediction.history || {};
  const historyItems = (history.deviceId === selected ? history.items : []) || [];
  const bundle = state.prediction.result;
  const predictions = bundle && bundle.deviceId === selected ? (bundle.predictions || []) : [];
  const labels = [], actual = [], p50 = [], lower = [], upper = [];
  historyItems.forEach(item=>{
    labels.push(time(item.created_at).slice(5,16));
    actual.push(Number(item.pm25));
    p50.push(null); lower.push(null); upper.push(null);
  });
  predictions.forEach(item=>{
    labels.push(time(item.time).slice(5,16));
    actual.push(null);
    p50.push(Number(item.value));
    lower.push(Number(item.lower));
    upper.push(Number(item.upper));
  });
  const series = [];
  if(actual.some(Number.isFinite)) series.push({values:actual,color:cssVar('--actual','#0f8f7a'),width:2.2});
  if(predictions.length) series.push({values:p50,color:cssVar('--brand','#263b77'),width:2.4});
  const band = predictions.length ? {lower,upper,fill:cssVar('--brand-band','rgba(77,104,189,.14)'),edge:cssVar('--brand-band-edge','rgba(77,104,189,.4)')} : null;
  draw(canvas, series, labels, {band, threshold:PM25_WARN, unit:'μg/m³'});
}

function renderPredictionResult(){
  const bundle = state.prediction.result;
  if(!bundle || !bundle.predictions?.length) return;
  const points = bundle.predictions;
  const peak = points.reduce((best,item)=>Number(item.value) > Number(best.value) ? item : best, points[0]);
  const upperPeak = points.reduce((best,item)=>{
    const value = Number.isFinite(Number(item.upper)) ? Number(item.upper) : Number(item.value);
    const bestValue = Number.isFinite(Number(best.upper)) ? Number(best.upper) : Number(best.value);
    return value > bestValue ? item : best;
  }, points[0]);
  const upperValue = Number.isFinite(Number(upperPeak.upper)) ? Number(upperPeak.upper) : Number(upperPeak.value);
  const info = $('#prediction-info');
  if(info) info.textContent = `已生成 ${points.length} 步 · 覆盖未来约 ${points.length * PREDICTION_STEP_MINUTES} 分钟`;
  const peakEl = $('#prediction-peak'), peakHint = $('#prediction-peak-hint');
  if(peakEl) peakEl.textContent = num(peak.value);
  if(peakHint) peakHint.textContent = `预计 ${time(peak.time).slice(5,16)} 达峰`;
  const upperEl = $('#prediction-upper'), upperHint = $('#prediction-upper-hint');
  if(upperEl) upperEl.textContent = num(upperValue);
  if(upperHint) upperHint.textContent = `预计 ${time(upperPeak.time).slice(5,16)} 达到`;
  const risk = $('#prediction-risk'), riskHint = $('#prediction-risk-hint');
  if(risk && riskHint){
    if(Number(peak.value) > PM25_WARN){
      risk.textContent = '高风险';
      risk.dataset.state = 'danger';
      riskHint.textContent = `P50 峰值超过 ${PM25_WARN} μg/m³`;
    }else if(upperValue > PM25_WARN){
      risk.textContent = '需关注';
      risk.dataset.state = 'warn';
      riskHint.textContent = `P90 上界可能超过 ${PM25_WARN} μg/m³`;
    }else{
      risk.textContent = '低风险';
      risk.dataset.state = 'ok';
      riskHint.textContent = `预计保持在 ${PM25_WARN} μg/m³ 以下`;
    }
  }
  drawPredictionChart();
}

async function loadPredictionContext(deviceId){
  if(!DEVICE_IDS.includes(deviceId)) return;
  const requestId = ++state.prediction.requestId;
  const end = Date.now();
  const start = end - 6 * 60 * 60 * 1000;
  const [historyResult, latestResult] = await Promise.allSettled([
    request(agentUrl(`/api/agent/getNodeHistory?nodeId=${encodeURIComponent(deviceId)}&startTime=${start}&endTime=${end}`)),
    request(agentUrl(`/api/agent/getLatestNodeData?nodeId=${encodeURIComponent(deviceId)}`)),
  ]);
  if(requestId !== state.prediction.requestId || $('#prediction-device')?.value !== deviceId) return;
  let items = [];
  if(historyResult.status === 'fulfilled'){
    items = (historyResult.value.records || [])
      .map(row=>({created_at:row.created_at,pm25:Number(row.pm25)}))
      .filter(row=>row.created_at && Number.isFinite(row.pm25))
      .reverse();
    if(items.length > 24) items = items.slice(-24);
  }
  let latest = latestResult.status === 'fulfilled' ? latestResult.value : null;
  if((!latest || !Number.isFinite(Number(latest.pm25))) && items.length){
    const last = items[items.length - 1];
    latest = {pm25:last.pm25,lastUpdateTime:last.created_at};
  }
  state.prediction.history = {deviceId,items};
  state.prediction.latest = {deviceId,data:latest};
  updateCurrentKpi();
  const bundle = state.prediction.result;
  if(bundle && bundle.deviceId === deviceId && bundle.steps === Number($('#prediction-steps')?.value)){
    renderPredictionResult();
  }else{
    drawPredictionChart();
  }
}

function friendlyPredictionError(error){
  const text = String(error?.message || error || '预测失败');
  if(/failed to fetch|networkerror|load failed/i.test(text)) return '无法连接预测服务，请检查服务部署与网络';
  if(/预测服务未部署|not correct proxy/i.test(text)) return '预测服务尚未部署，请在服务器启动预测服务并配置 Nginx 代理';
  if(/model.*not loaded|模型尚未加载/i.test(text)) return '预测模型尚未加载，请先部署 models/ 目录';
  if(/supports LoRa|startswith/i.test(text)) return '当前仅支持 LoRa 节点 1~7';
  if(/at least .* rows|数据不足/i.test(text)) return '节点数据不足，至少需要模型要求的连续历史记录';
  if(/gap too long|断档/i.test(text)) return '该节点最近断档过长，暂时无法构造预测特征';
  return text;
}

async function runPrediction(){
  const deviceId = $('#prediction-device')?.value;
  const steps = Number($('#prediction-steps')?.value);
  if(!DEVICE_IDS.includes(deviceId)) return toast('请选择 LoRa 节点');
  if(!Number.isInteger(steps) || steps < 1 || steps > 24) return toast('预测步数需在 1~24 之间');
  if(state.prediction.loading) return;
  const button = $('#prediction-run');
  const info = $('#prediction-info');
  state.prediction.loading = true;
  if(button){ button.disabled = true; button.textContent = '预测中…'; }
  if(info) info.textContent = '正在请求预测服务…';
  try{
    const payload = await predictionRequest('/api/prediction/pm25', {method:'POST',body:JSON.stringify({deviceId,steps})});
    const predictions = (payload.predictions || [])
      .map(item=>({time:item.time,value:Number(item.value),lower:Number(item.lower),upper:Number(item.upper)}))
      .filter(item=>item.time && Number.isFinite(item.value));
    if(!predictions.length) throw new Error('预测服务没有返回有效结果');
    if($('#prediction-device')?.value !== deviceId || Number($('#prediction-steps')?.value) !== steps){
      if(info) info.textContent = '预测条件已变更，请重新开始预测';
      return;
    }
    state.prediction.result = {deviceId,steps,predictions,model:payload.model||{},receivedAt:Date.now()};
    state.prediction.health = {ok:true,metrics:payload.model||{},message:'预测服务正常'};
    updatePredictionHealthUi(state.prediction.health);
    renderPredictionResult();
    if(state.prediction.history.deviceId !== deviceId) loadPredictionContext(deviceId).catch(()=>{});
    toast(`已生成未来约 ${steps * PREDICTION_STEP_MINUTES} 分钟的预测`);
  }catch(error){
    const message = friendlyPredictionError(error);
    if(info) info.textContent = `预测失败：${message}`;
    toast(message);
    checkPredictionHealth(false).catch(()=>{});
  }finally{
    state.prediction.loading = false;
    if(button){ button.disabled = false; button.textContent = '开始预测'; }
  }
}

function initPredictionPage(){
  const device = $('#prediction-device');
  const steps = $('#prediction-steps');
  if(!device || !steps) return;
  const healthButton = $('#prediction-health-check');
  if(healthButton) healthButton.onclick = ()=>checkPredictionHealth(true);
  device.onchange = ()=>{
    state.prediction.result = null;
    state.prediction.history = {deviceId:null,items:[]};
    state.prediction.latest = {deviceId:null,data:null};
    if($('#prediction-current')) $('#prediction-current').textContent = '--';
    if($('#prediction-current-time')) $('#prediction-current-time').textContent = '正在读取节点数据…';
    clearPredictionResult('正在读取节点数据…');
    loadPredictionContext(device.value).catch(()=>{});
  };
  steps.onchange = ()=>{
    if(state.prediction.result && state.prediction.result.steps !== Number(steps.value)){
      state.prediction.result = null;
      clearPredictionResult('预测时长已调整，点击开始预测');
    }
  };
  const bundle = state.prediction.result;
  if(bundle && bundle.deviceId === device.value && bundle.steps === Number(steps.value)){
    renderPredictionResult();
  }else{
    state.prediction.result = null;
    clearPredictionResult('等待节点数据');
  }
  updateCurrentKpi();
  loadPredictionContext(device.value).catch(()=>{});
  checkPredictionHealth(false).catch(()=>{});
}

// ===== 系统设置 =====
function settings(){
  const s = state.settings;
  const startPage = START_PAGES.some(([value])=>value===s.startPage) ? s.startPage : 'dashboard';
  const refreshItems = [[10,'10 秒'],[20,'20 秒'],[30,'30 秒'],[60,'1 分钟'],[120,'2 分钟'],[300,'5 分钟']];
  const refresh = Number(s.refresh);
  if(Number.isFinite(refresh) && refresh > 0 && !refreshItems.some(([value])=>value===refresh)) refreshItems.push([refresh,`${refresh} 秒`]);
  refreshItems.sort((a,b)=>a[0]-b[0]);
  const selectedRefresh = refreshItems.some(([value])=>value===Number(s.refresh)) ? Number(s.refresh) : 10;
  const device = DEVICE_IDS.includes(s.predictionDevice) ? s.predictionDevice : 'node_1';
  const steps = PREDICTION_STEPS.some(([value])=>value===Number(s.predictionSteps)) ? Number(s.predictionSteps) : 12;
  const themeKey = THEME_PALETTES[s.theme] ? s.theme : 'indigo';
  const themeCards = Object.entries(THEME_PALETTES).map(([key,theme])=>`<label class="theme-card">
      <input type="radio" name="setting-theme" value="${key}" ${themeKey===key?'checked':''}>
      <span class="theme-swatch" style="--swatch-a:${theme.brand};--swatch-b:${theme.accent}" aria-hidden="true"></span>
      <span class="theme-name">${theme.label}</span>
    </label>`).join('');
  return `<div class="page-head">
    <div><h3>系统设置</h3><p>管理工作台的连接、显示和预测偏好；设置保存在当前浏览器，保存后立即生效。</p></div>
  </div>
  <div class="settings-layout">
    <article class="panel settings-card">
      <div class="panel-title"><h3>工作台偏好</h3><span>Workbench</span></div>
      <div class="settings-rows">
        <label class="setting-row">
          <span class="setting-copy"><strong>默认首页</strong><small>重新打开或登录后进入的页面</small></span>
          <select id="setting-start-page">${optionsHtml(START_PAGES,startPage)}</select>
        </label>
        <label class="setting-row">
          <span class="setting-copy"><strong>自动刷新间隔</strong><small>页面可见时按此间隔同步实时数据</small></span>
          <select id="setting-refresh">${optionsHtml(refreshItems,selectedRefresh)}</select>
        </label>
        <label class="setting-row">
          <span class="setting-copy"><strong>自动刷新</strong><small>关闭后仍可通过「刷新数据」手动同步</small></span>
          <input id="setting-auto-refresh" class="switch" type="checkbox" ${s.autoRefresh!==false?'checked':''}>
        </label>
      </div>
    </article>
    <article class="panel settings-card">
      <div class="panel-title"><h3>显示与主题</h3><span>Display</span></div>
      <div class="settings-rows">
        <label class="setting-row">
          <span class="setting-copy"><strong>紧凑模式</strong><small>缩小间距，在一屏内显示更多内容</small></span>
          <input id="setting-compact" class="switch" type="checkbox" ${s.compact?'checked':''}>
        </label>
        <label class="setting-row">
          <span class="setting-copy"><strong>减少动效</strong><small>关闭悬停位移与过渡动画</small></span>
          <input id="setting-reduce-motion" class="switch" type="checkbox" ${s.reduceMotion?'checked':''}>
        </label>
      </div>
      <div class="theme-block">
        <div class="setting-copy"><strong>强调色</strong><small>同时影响按钮、选中状态与图表强调色</small></div>
        <div class="theme-picker" role="radiogroup" aria-label="强调色">${themeCards}</div>
      </div>
    </article>
    <article class="panel settings-card settings-wide">
      <div class="panel-title"><h3>预测偏好</h3><span>趋势预测页默认选择</span></div>
      <div class="settings-cols">
        <label class="setting-row">
          <span class="setting-copy"><strong>默认 LoRa 节点</strong><small>打开预测页时默认选中的节点</small></span>
          <select id="setting-prediction-device">${optionsHtml(DEVICE_IDS.map(id=>[id,names[id]]),device)}</select>
        </label>
        <label class="setting-row">
          <span class="setting-copy"><strong>默认预测时长</strong><small>每步约 5 分钟，最长 24 步（约 2 小时）</small></span>
          <select id="setting-prediction-steps">${optionsHtml(PREDICTION_STEPS,steps)}</select>
        </label>
      </div>
    </article>
    <article class="panel settings-card settings-wide">
      <div class="panel-title"><h3>服务连接</h3><span>部署与调试（高级）</span></div>
      <details class="advanced-box" id="service-settings">
        <summary><span>地址配置</span><small>同源部署通常无需修改</small></summary>
        <div class="advanced-body">
          <p class="muted">页面通过以下地址访问后端。经 Nginx 同源部署时保持默认即可；只有服务位于其他主机或端口时才需要填写完整地址。当前站点：${esc(location.origin)}</p>
          <div class="setting-field">
            <label>设备数据服务地址<input id="setting-device-api" value="${esc(s.deviceApi)}" placeholder="${esc(API_DEFAULTS.deviceApi)}" spellcheck="false" autocomplete="off"></label>
            <p class="field-hint">历史数据与设备接口（/api/device/...）。留空表示使用当前站点同源地址。</p>
          </div>
          <div class="setting-field">
            <label>智能体服务地址<input id="setting-agent-api" value="${esc(s.agentApi)}" placeholder="${esc(API_DEFAULTS.agentApi)}" spellcheck="false" autocomplete="off"></label>
            <p class="field-hint">登录、总览、告警、台账和智能助手接口（/api/agent/...）。留空表示使用当前站点同源地址。</p>
          </div>
          <div class="setting-field">
            <label>预测服务地址<input id="setting-prediction-api" value="${esc(s.predictionApi)}" placeholder="${esc(API_DEFAULTS.predictionApi)}" spellcheck="false" autocomplete="off"></label>
            <p class="field-hint">趋势预测接口（/api/prediction/...）。默认走当前站点，由 Nginx 转发到预测服务；独立部署且已配置跨域时才填写完整地址。</p>
          </div>
          <button class="secondary" id="restore-api-defaults" type="button">填入默认地址</button>
        </div>
      </details>
    </article>
  </div>
  <div class="settings-actions">
    <button id="save-settings" class="primary">保存设置</button>
    <button id="reset-settings" class="secondary">恢复默认设置</button>
    <span class="small">设置仅保存在当前浏览器，不会上传服务器。</span>
  </div>`;
}

function initSettingsPage(){
  const save = $('#save-settings');
  if(!save) return;
  const restoreApi = $('#restore-api-defaults');
  if(restoreApi){
    restoreApi.onclick = ()=>{
      if($('#setting-device-api')) $('#setting-device-api').value = API_DEFAULTS.deviceApi;
      if($('#setting-agent-api')) $('#setting-agent-api').value = API_DEFAULTS.agentApi;
      if($('#setting-prediction-api')) $('#setting-prediction-api').value = API_DEFAULTS.predictionApi;
      toast('已填入默认地址，点击「保存设置」后生效');
    };
  }
  const reset = $('#reset-settings');
  if(reset){
    reset.onclick = ()=>{
      if(!confirm('恢复默认设置？当前浏览器保存的偏好会全部重置，登录状态不受影响。')) return;
      state.settings = {...defaults};
      state.prediction.result = null;
      localStorage.setItem('iot-admin-settings', JSON.stringify(state.settings));
      applyTheme();
      applyDisplaySettings();
      startTimer();
      toast('已恢复默认设置');
      render();
      loadOverview();
    };
  }
  save.onclick = ()=>{
    const apiFields = [
      ['deviceApi','设备数据服务地址','#setting-device-api'],
      ['agentApi','智能体服务地址','#setting-agent-api'],
      ['predictionApi','预测服务地址','#setting-prediction-api'],
    ];
    const apiValues = {};
    for(const [key,label,selector] of apiFields){
      const normalized = normalizeBaseUrl($(selector)?.value);
      if(normalized === null){
        toast(`${label}格式不正确，请填写以 http:// 或 https:// 开头的完整地址`);
        $(selector)?.focus();
        return;
      }
      apiValues[key] = normalized;
    }
    const startPageValue = $('#setting-start-page')?.value;
    const deviceValue = $('#setting-prediction-device')?.value;
    const stepRows = Number($('#setting-prediction-steps')?.value);
    const themeInput = document.querySelector('input[name="setting-theme"]:checked');
    state.settings = {
      ...state.settings,
      deviceApi:apiValues.deviceApi,
      agentApi:apiValues.agentApi,
      predictionApi:apiValues.predictionApi,
      startPage:START_PAGES.some(([value])=>value===startPageValue) ? startPageValue : 'dashboard',
      refresh:Math.max(5,Number($('#setting-refresh')?.value) || 10),
      autoRefresh:!!$('#setting-auto-refresh')?.checked,
      compact:!!$('#setting-compact')?.checked,
      reduceMotion:!!$('#setting-reduce-motion')?.checked,
      theme:themeInput && THEME_PALETTES[themeInput.value] ? themeInput.value : 'indigo',
      predictionDevice:DEVICE_IDS.includes(deviceValue) ? deviceValue : 'node_1',
      predictionSteps:PREDICTION_STEPS.some(([value])=>value===stepRows) ? stepRows : 12,
    };
    localStorage.setItem('iot-admin-settings', JSON.stringify(state.settings));
    applyTheme();
    applyDisplaySettings();
    startTimer();
    redrawCurrentChart();
    toast('设置已保存');
    loadOverview();
  };
}

// ===== 统一图表绘制：支持时间标签、缺失断点、分位数区间与警戒线 =====
function draw(canvas, series=[], labels=[], options={}){
  if(!canvas) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if(!width || !height) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  if(!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const gridColor = cssVar('--line', '#e5e8ee');
  const textColor = cssVar('--muted', '#7c8798');
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : null;
  const band = options.band || null;
  const all = [];
  series.forEach(item=>{
    (item.values || []).forEach(value=>{ if(Number.isFinite(value)) all.push(value); });
  });
  if(band){
    (band.lower || []).forEach(value=>{ if(Number.isFinite(value)) all.push(value); });
    (band.upper || []).forEach(value=>{ if(Number.isFinite(value)) all.push(value); });
  }
  if(!all.length){
    ctx.fillStyle = textColor;
    ctx.font = '13px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('暂无可绘制的数据', width / 2, height / 2);
    return;
  }
  let min = Math.min(...all);
  let max = Math.max(...all);
  if(threshold !== null){
    min = Math.min(min, threshold);
    max = Math.max(max, threshold);
  }
  let span = max - min;
  if(span === 0) span = Math.max(1, Math.abs(max) * 0.2);
  min = Math.max(0, min - span * 0.08);
  max = max + span * 0.08;
  span = max - min || 1;
  const padding = {left:46, right:18, top:28, bottom:32};
  const plotWidth = Math.max(10, width - padding.left - padding.right);
  const plotHeight = Math.max(10, height - padding.top - padding.bottom);
  const length = Math.max(labels.length, 1, ...series.map(item=>(item.values || []).length));
  const xAt = (index, total) => padding.left + (total <= 1 ? plotWidth / 2 : plotWidth * index / (total - 1));
  const yAt = value => padding.top + plotHeight * (1 - (value - min) / span);
  ctx.font = '11px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
  if(options.unit){
    ctx.fillStyle = textColor;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(options.unit, 4, 15);
  }
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.fillStyle = textColor;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const digits = span >= 100 ? 0 : span >= 10 ? 0 : span >= 1 ? 1 : 2;
  for(let i = 0; i < 4; i++){
    const value = max - span * i / 3;
    const y = yAt(value);
    ctx.beginPath();
    ctx.moveTo(padding.left, y);
    ctx.lineTo(width - padding.right, y);
    ctx.stroke();
    ctx.fillText(value.toFixed(digits), padding.left - 8, y);
  }
  if(band){
    const lower = band.lower || [];
    const upper = band.upper || [];
    ctx.fillStyle = band.fill || 'rgba(77,104,189,.14)';
    let index = 0;
    while(index < length){
      while(index < length && !(Number.isFinite(lower[index]) && Number.isFinite(upper[index]))) index++;
      if(index >= length) break;
      const start = index;
      while(index < length && Number.isFinite(lower[index]) && Number.isFinite(upper[index])) index++;
      const end = index;
      ctx.beginPath();
      for(let i = start; i < end; i++){
        const x = xAt(i, length), y = yAt(upper[i]);
        if(i === start) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      for(let i = end - 1; i >= start; i--){
        ctx.lineTo(xAt(i, length), yAt(lower[i]));
      }
      ctx.closePath();
      ctx.fill();
    }
  }
  if(threshold !== null){
    const y = yAt(threshold);
    ctx.save();
    ctx.strokeStyle = cssVar('--warn', '#d78b23');
    ctx.lineWidth = 1.2;
    ctx.setLineDash([6,5]);
    ctx.beginPath();
    ctx.moveTo(padding.left, y);
    ctx.lineTo(width - padding.right, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = cssVar('--warn', '#d78b23');
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`警戒 ${threshold}`, padding.left + 6, y - 4);
    ctx.restore();
  }
  series.forEach(item=>{
    const values = item.values || [];
    if(!values.some(Number.isFinite)) return;
    const color = item.color || cssVar('--brand', '#263b77');
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = item.width || 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.setLineDash(item.dash || []);
    let started = false;
    for(let i = 0; i < length; i++){
      const value = values[i];
      if(!Number.isFinite(value)){
        if(started){ ctx.stroke(); started = false; }
        continue;
      }
      const x = xAt(i, length), y = yAt(value);
      if(!started){
        ctx.beginPath();
        ctx.moveTo(x, y);
        started = true;
      }else{
        ctx.lineTo(x, y);
      }
    }
    if(started) ctx.stroke();
    const finiteCount = values.filter(Number.isFinite).length;
    if(finiteCount === 1){
      const index = values.findIndex(Number.isFinite);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(xAt(index, length), yAt(values[index]), 3, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
    ctx.restore();
  });
  if(labels.length){
    const ticks = [];
    if(labels.length === 1) ticks.push(0);
    else{
      ticks.push(0);
      if(labels.length >= 3 && plotWidth >= 420) ticks.push(Math.round((labels.length - 1) / 2));
      ticks.push(labels.length - 1);
    }
    ctx.fillStyle = textColor;
    ctx.textBaseline = 'top';
    ticks.forEach(index=>{
      const text = String(labels[index] ?? '');
      if(!text) return;
      ctx.textAlign = ticks.length === 1 || (index > 0 && index < labels.length - 1) ? 'center' : index === 0 ? 'left' : 'right';
      ctx.fillText(text, xAt(index, labels.length), height - 14);
    });
  }
}

let resizeTimer = null;
window.addEventListener('resize',()=>{
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(redrawCurrentChart, 150);
});
