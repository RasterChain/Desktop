'use strict';
const get = id => document.getElementById(id);
const api = window.raster;
let busy = false;
let current = null;
let requestID = 0;
let actionError = '';
let closing = false;
let closingFocus;
let closingWalletWasVisible = false;
const viewStack=[];
let returning=false;
let priorClientState;
let currentMiningSession=false;
get('report-mining').checked=false;
let explorerPhase;
let explorerRevision = 0;
let explorerLoading = false;
let explorerResult;
const explorerHistory = [];
const explorerHistoryLimit = 16;
const explorerHelp = {
  checking:'Checking the local node. You can open the web explorer while you wait.',
  stopped:'Start the local node from Node to browse the chain.',
  starting:'The local node is starting. Search will be available when it is ready.',
  stopping:'The local node is stopping. Use the web explorer or return to Node.',
  error:'The local node is unavailable. Go to Node for status and restart options.',
  unavailable:'Could not read the local node status. Check Node or open the web explorer.'
};
const updatesAvailable = typeof api.updates === 'function';
const updateLabels = {
  idle:'Ready to check', checking:'Checking for updates…', current:'No newer release',
  available:'Update available', downloading:'Downloading update…', ready:'Update ready to install',
  error:'Update check could not finish', manual:'Manual installation'
};
let updateState;
let updateAction = '';
let updateError = '';
let updateStatusError = false;
let updateReading = false;
let updateRevision = 0;

function rasterMessage(error, fallback = '') {
  const source = typeof error === 'string' ? error : error?.message;
  if (typeof source !== 'string' || source.length > 512 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(source) ||
    (error?.name && error.name !== 'Error')) return fallback;
  const message = source.trim().replace(/^(?:Error:\s*)+/, '')
    .replace(/^Error invoking remote method ['"]raster:[a-z-]+['"]:\s*/i, '')
    .replace(/^(?:Error:\s*)+/, '').trim();
  const system = /\b(?:ENOENT|EACCES|EPERM|EEXIST|ENOTDIR|EISDIR|EIO|ENOSPC|EMFILE|EINVAL|EBUSY|EPIPE|ECONNRESET|ECONNREFUSED|EADDRINUSE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ERR_[A-Z0-9_]+|SIGKILL|SIGTERM|TypeError|RangeError|SyntaxError|AbortError)\b/;
  if (!message || message.length > 220 || /[\\/]|\b[A-Za-z]:[^\s]|\b(?:errno|syscall|stack)\s*[:=]/.test(message) ||
    /^(?:Error invoking|spawn |Unhandled |Cannot read properties of )/i.test(message) || system.test(message)) return fallback;
  return message;
}
window.rasterMessage = rasterMessage;

function showClosing(progress) {
  const view = get('closing-view');
  const wallet = get('wallet');
  if (progress?.finished === true) {
    if (!closing) return;
    view.hidden = true;
    closing = false;
    document.body.classList.remove('client-closing');
    for (const region of document.querySelectorAll('body > aside, body > main')) region.inert = false;
    wallet.hidden = !closingWalletWasVisible;
    const activeTab = document.querySelector('[data-view][aria-current]');
    const focus = closingFocus?.getClientRects().length && !closingFocus.disabled ? closingFocus : activeTab;
    focus?.focus({preventScroll:true});
    closingFocus = null;
    if (closingWalletWasVisible) window.dispatchEvent(new CustomEvent('raster-view', {detail:'wallet'}));
    void refresh();
    return;
  }
  if (!progress || typeof progress.title !== 'string') return;
  const first = !closing;
  if (first) {
    closing = true;
    ++requestID;
    ++updateRevision;
    if (explorerLoading) { cancelExplorerLookup(); paintExplorerControls(); }
    closingFocus = document.activeElement;
    closingWalletWasVisible = !wallet.hidden;
    wallet.hidden = true;
    for (const region of document.querySelectorAll('body > aside, body > main')) region.inert = true;
    for (const field of document.querySelectorAll('[data-secret]')) {
      field.value = '';
      if (field instanceof HTMLInputElement) field.type = 'password';
    }
    get('w-words').replaceChildren();
    window.dispatchEvent(new CustomEvent('raster-view', {detail:'closing'}));
    document.body.classList.add('client-closing');
  }
  updateText('closing-title', rasterMessage(progress.title, 'Closing safely'));
  updateText('closing-help', progress.slow ? 'Finishing safely is taking longer than usual. Keep Desktop open.' :
    'Keep Desktop open while it finishes.');
  const steps = (Array.isArray(progress.rows) ? progress.rows : []).slice(0, 12).map(row => {
    const step = document.createElement('li');
    const label = document.createElement('strong');
    label.textContent = rasterMessage(row?.label, 'Closing step');
    const status = document.createElement('span');
    status.className = 'closing-step-state';
    status.dataset.state = ['done', 'error'].includes(row?.state) ? row.state : 'pending';
    status.textContent = {pending:'Pending', done:'Done', error:'Error'}[status.dataset.state];
    step.append(label, status);
    const detail = rasterMessage(row?.detail);
    if (detail) {
      const explanation = document.createElement('small');
      explanation.textContent = detail;
      step.append(explanation);
    }
    return step;
  });
  get('closing-steps').replaceChildren(...steps);
  const error = progress.error ? rasterMessage(progress.error, 'Desktop encountered a problem while closing.') : '';
  get('closing-error').hidden = !error;
  updateText('closing-error', error);
  view.hidden = false;
  if (first) view.focus({preventScroll:true});
}

window.addEventListener('keydown', event => {
  if (!closing || !(['Escape','BrowserBack','Tab'].includes(event.key) || (event.altKey && event.key === 'ArrowLeft'))) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);

const dismissedBanners = new Map();
function banner(id, text) {
  if (text !== dismissedBanners.get(id)) dismissedBanners.delete(id);
  const element = get(id);
  element.hidden = !text || dismissedBanners.has(id);
  if (element.textContent !== text) element.textContent = text;
}
for (const id of ['notice','recovery']) {
  get(id+'-dismiss').onclick = () => {
    dismissedBanners.set(id,get(id).textContent);
    get(id).hidden = true;
    document.querySelector('[data-view][aria-current]')?.focus({preventScroll:true});
  };
}
function notice(message) { banner('notice',message || ''); }

// Presentation only. A moving peer target is not evidence of local import.
let progress;
function syncState(state) {
  const h=state.health;
  let detail='', phase='';
  const sample=state.mining;
  if (state.state!=='running' || !h) {
    progress=null;
  } else if (h.peers==='0' || h.state==='offline') {
    progress=null;
    phase='Waiting for peer';
    detail='No peers connected. Check your connection and saved peers in Node → Peers.';
  } else if (h.state==='syncing') {
    const now=performance.now();
    const height=BigInt(h.height);
    if (!progress || height>progress.height) progress={height,at:now};
    const seconds=Math.floor((now-progress.at)/1000);
    const gap=h.target==null ? 0n : BigInt(h.target)-height;
    const lag=gap>0n ? gap.toLocaleString('en-US')+' blocks behind the estimated target. ' : '';
    if (seconds>=60 && gap>0n) {
      phase='No sync progress';
      detail=lag+'Local height has not advanced for '+Math.floor(seconds/60)+' min. Check Logs and your peer connection.';
    } else {
      phase='Synchronizing';
      detail=lag+(seconds<5?'Checking block progress.':'No new local height for '+seconds+'s.');
    }
  } else {
    progress=null;
    if (h.state==='stale') detail='Local blocks are out of date. Check the peer connection and Logs.';
  }
  get('node-progress').hidden=!detail;
  updateText('node-progress',detail);
  if (phase==='No sync progress') updateText('status',phase);
  if (state.mode!=='mine' || state.state!=='running') return;
  if (!phase) {
    if (sample?.phase==='paused') phase='Paused';
    else if (sample?.phase==='preparing' || (!sample && state.phase==='Preparing GPUs')) phase='Preparing GPUs';
    else if (sample?.phase==='mining' && sample.hashesPerSecond>0) phase='Mining';
    else if (sample?.phase==='waiting' || state.phase==='Waiting for peer' && !sample) phase='Waiting for synchronized peer';
    else phase='Checking miner';
  }
  const advice={
    'Waiting for synchronized peer':'A peer is connected. Mining needs a peer that agrees with the local head.',
    'Preparing GPUs':'Building the dataset. Mining starts after the first completed work.',
    'Checking miner':'No completed work measured yet. Check Logs for startup or driver messages.',
    'Paused':'Check Logs, device temperatures and peer status before restarting.',
    'Mining':'Rates reflect completed work. They do not confirm a reward.'
  };
  updateText('status',phase);
  updateText('mine-guidance',detail || advice[phase] || '');
  get('status').classList.toggle('ready',phase==='Mining');
}

function rate(value) {
  if (!Number.isFinite(value) || value<0) return '—';
  const units=['H/s','kH/s','MH/s','GH/s','TH/s'];
  let i=0;
  while (value>=1000 && i<units.length-1){ value/=1000; i++; }
  return value.toLocaleString('en-US',{maximumFractionDigits:2})+' '+units[i];
}
function renderMining(state) {
  const live=state.mode==='mine' && state.state==='running';
  const sample=live ? state.mining : null;
  const h=live ? state.health : null;
  get('mining-live').hidden=!live;
  const elapsed=sample?.elapsedSeconds;
  updateText('mine-elapsed',Number.isSafeInteger(elapsed) ?
    [Math.floor(elapsed/3600),Math.floor(elapsed/60)%60,elapsed%60].map(n=>String(n).padStart(2,'0')).join(':') : '—');
  updateText('total-rate',rate(sample?.hashesPerSecond));
  updateText('head-label',h?.target==null?'Local block':'Local / target block');
  updateText('mine-head',h ? '#'+h.height+(h.target==null?'':' / #'+h.target) : '—');
  updateText('mine-peers',h?.peers ?? '—');
  const rows=[];
  const devices=sample?.devices || [];
  for(const [index,gpu] of devices.entries()){
    const row=document.createElement('div');
    row.className='gpu-reading';
    const selected=Array.from(get('cards').querySelectorAll('input')).find(x=>x.value.toLowerCase()===gpu.id.toLowerCase());
    const name=selected?.closest('label')?.querySelector('span')?.firstChild?.textContent?.split(' · ')[0];
    const temp=gpu.temperatureC==null ? '—' : gpu.temperatureC+' °C';
    const fields=['GPU '+(index+1)+(name?' · '+name:''),gpu.state,rate(gpu.hashesPerSecond),temp+' / '+sample.cutoff+' °C'];
    for(const text of fields){
      const cell=document.createElement('span');
      cell.textContent=text;
      row.append(cell);
    }
    rows.push(row);
  }
  if (rows.length) {
    const labels=document.createElement('div');
    labels.className='gpu-reading gpu-labels';
    for(const name of ['Device','State','Hashrate','Temp / cutoff']){
      const cell=document.createElement('span');
      cell.textContent=name;
      labels.append(cell);
    }
    rows.unshift(labels);
  }
  get('live-gpus').replaceChildren(...rows);
  if (live && !devices.length) updateText('live-gpus','Live device readings unavailable. Check for CLI updates.');
  get('cards').hidden=live;
  get('detect').hidden=live;
  get('mining').classList.toggle('live-session',live);
}

// Store peer choices separately from wallet data. Adopt the old single-peer setting once.
function readPeers(){
  const saved=localStorage.getItem('networkPeers');
  const legacy=localStorage.getItem('peer')?.trim();
  if (!saved) return {incoming:true,official:!legacy,peers:legacy?[legacy]:[]};
  try {
    const row=JSON.parse(saved);
    if (typeof row.incoming==='boolean' && typeof row.official==='boolean' &&
        Array.isArray(row.peers) && row.peers.every(x=>typeof x==='string')) return row;
  } catch {}
  return {incoming:false,official:false,peers:[]};
}
let networkPrefs=readPeers();
const peerFeedback=message=>updateText('peer-feedback',message);
function savePeers(next) {
  localStorage.setItem('networkPeers',JSON.stringify(next));
  networkPrefs=next;
  localStorage.removeItem('peer');
  drawSaved();
}
function peerRow(label,action,click) {
  const row=document.createElement('div'),text=document.createElement('span'),button=document.createElement('button');
  row.className='r peer-row';
  text.textContent=label;
  button.textContent=action;
  button.onclick=click;
  row.append(text,button);
  return row;
}
function drawSaved() {
  for (const id of ['incoming','mine-incoming']) get(id).checked=networkPrefs.incoming;
  get('official').checked=networkPrefs.official;
  get('peer-saved').replaceChildren(...networkPrefs.peers.map(address=>{
    const row=peerRow(address.split('@').pop().split('?')[0]+' · '+address.slice(8,20)+'…','Remove',()=>editPeer('remove',address));
    row.firstChild.title=address;
    return row;
  }));
}
function editPeer(action,value) {
  return act(async()=>{
    peerFeedback('');
    if (action==='disconnect') {
      await api.peer({action,value});
      peerFeedback('Disconnect requested. Saved peers reconnect on restart. Add a peer explicitly to allow it again.');
      return;
    }
    const peers=action==='add'?[...networkPrefs.peers,value]:networkPrefs.peers.filter(p=>p!==value);
    const next={...networkPrefs,peers};
    await api.peer({action:'validate',...next});
    savePeers(next);
    if (action==='add') get('peer').value='';
    peerFeedback('Saved for the next start.');
    if(current?.state==='running') {
      await api.peer({action,value});
      peerFeedback(action==='add'?'Peer saved. Connection requested.':'Peer removed. Disconnect requested.');
    }
  });
}
const sharePanel=document.querySelector('.share-node');
let shareSession;
function paintShare(){
  const n=current?.network;
  const visible=sharePanel.open && !get('node').hidden && !get('peers').hidden && !closing;
  const key=visible && current?.state==='running' && n?.listening && n.selfKey;
  if(!key || shareSession?.key!==key){
    shareSession=null;
    updateText('public-enode','');
    get('public-enode').hidden=true;
    updateText('share-note',visible?'Start the node with incoming peers enabled to share it.':'');
  }
  if(key && !shareSession){
    const session=shareSession={key};
    updateText('share-note','Detecting public IPv4 address…');
    api.peer({action:'share'}).then(enode=>{
      if(session!==shareSession || !sharePanel.open) return;
      if(!enode?.startsWith('enode://'+key+'@')) throw Error();
      session.enode=enode;
      updateText('public-enode',enode);
      get('public-enode').hidden=false;
      updateText('share-note','');
      get('copy-enode').disabled=busy;
    }).catch(()=>{
      if(session===shareSession) updateText('share-note','Could not detect a public IPv4 address. Reopen this panel to try again.');
    });
  }
  get('copy-enode').disabled=busy || !shareSession?.enode;
}
sharePanel.ontoggle=paintShare;
window.addEventListener('raster-view',paintShare);
get('copy-enode').onclick=()=>act(async()=>{
  const session=shareSession;
  if(!session?.enode) return;
  await api.peer({action:'copy',value:session.enode});
  if(session===shareSession) updateText('share-note','Public enode copied.');
});
get('add-peer').onclick=()=>editPeer('add',get('peer').value.trim());
get('peer').onkeydown=e=>{if(e.key==='Enter') get('add-peer').click();};
const nodeTabs=[get('overview-tab'), get('peers-tab')];
for(const tab of nodeTabs){
  tab.onclick=()=>{
    for(const item of nodeTabs){
      item.setAttribute('aria-selected',String(item===tab));
      item.tabIndex=item===tab?0:-1;
      get(item.getAttribute('aria-controls')).hidden=item!==tab;
    }
    paintShare();
  };
  tab.onkeydown=event=>{
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const next=event.key==='Home'?nodeTabs[0]:event.key==='End'?nodeTabs[1]:nodeTabs.find(other=>other!==tab);
    next.click();
    next.focus();
  };
}
for (const id of ['incoming','mine-incoming','official']) get(id).onchange=event=>{
  const next={...networkPrefs,[id==='official'?'official':'incoming']:event.target.checked};
  const save=()=>{
    try { savePeers(next); peerFeedback(''); }
    catch { drawSaved(); actionError='Could not save your peer preferences.'; notice(actionError); }
  };
  if (id==='official' && next.official && next.peers.length) {
    void act(async()=>{
      try { await api.peer({action:'validate',...next}); save(); }
      finally { drawSaved(); }
    });
  } else save();
};
drawSaved();
function paintNetwork(state,active) {
  const h=state.health,n=state.network;
  const options=get('connection-options');
  const anchor=document.querySelector(active?'#node details':'#node .columns');
  if(options.nextElementSibling!==anchor) anchor.before(options);
  const inbound=n?.peers.filter(p=>p.inbound).length;
  updateText('node-target',h?.target!=null?'#'+h.target:'—');
  updateText('node-gap',h?.target!=null?String(BigInt(h.target)>BigInt(h.height)?BigInt(h.target)-BigInt(h.height):0):'—');
  const age=Math.floor(Date.now()/1000)-h?.headTime;
  updateText('node-age',!Number.isFinite(age)?'—':age<0?'Ahead of clock':age<60?age+' s':age<3600?Math.floor(age/60)+' min':Math.floor(age/3600)+' h');
  updateText('node-hash',h?.headHash??'—');
  const count=String(n?.peers.length??h?.peers??'—');
  updateText('node-count',count);
  updateText('peer-count',active?count:'0');
  updateText('node-directions',n?inbound+' / '+(n.peers.length-inbound):'—');
  updateText('node-listening',n?(n.listening?'TCP '+n.port:'Off'):active?'Unavailable':'Stopped');
  for(const id of ['incoming','mine-incoming','official']) get(id).disabled=active||busy;
  const live=get('peer-live');
  if(!n?.peers.length) live.textContent=!active?'Start the node or miner to see connections.':n?'No connected peers.':'Waiting for peer details…';
  else {
    const rows=new Map([...live.children].map(row=>[row.dataset.id,row]));
    if(!rows.size) live.replaceChildren();
    for(const p of n.peers){
      let row=rows.get(p.id);
      if(!row){
        row=peerRow('','Disconnect',()=>editPeer('disconnect',p.id));
        row.dataset.id=p.id;
        row.firstChild.title=p.id;
        live.append(row);
      }
      rows.delete(p.id);
      row.firstChild.textContent=p.address+' · '+(p.inbound?'Inbound':'Outbound')+(p.source==='incoming'?'':' · '+p.source)+' · v'+p.version+' · #'+p.height+' · '+(p.synced?'Synced':'Head differs')+' · '+(p.connectedSeconds<60?p.connectedSeconds+' s':Math.floor(p.connectedSeconds/60)+' min');
    }
    for(const row of rows.values()) row.remove();
  }
  for(const el of document.querySelectorAll('#peers button,#peer')) el.disabled=busy||(active&&state.state!=='running');
  paintShare();
}

function paint(state) {
  if (state.state === 'stopping' && state.height == null) state = {...state, height: current?.height ?? null};
  current = state;
  if (updatesAvailable && state.updatePhase) {
    const button = document.querySelector('[data-view="updates"]');
    const available = ['ready','manual'].includes(state.updatePhase);
    button.classList.toggle('has-update',available);
    button.setAttribute('aria-label',available ? 'Updates available' : 'Updates');
  }
  const active = ['starting','running','stopping'].includes(state.state);
  const mining = active && state.mode === 'mine';
  if (mining) get('report-mining').checked=state.reportMining===true;
  else if (currentMiningSession) get('report-mining').checked=false;
  currentMiningSession=mining;
  get('report-active').hidden=!mining;
  get('report-active').textContent=mining?(state.reportMining?'Sharing enabled. Stop mining to end this run.':'Sharing is off for this run.'):'';
  const running = state.state === 'running';
  get('status').textContent = running ? (mining ? state.phase || 'Starting miner' : 'Node running') :
    ({starting:'Starting…',stopping:'Stopping…',stopped:'Stopped',error:'Client error'})[state.state];
  const health = state.health;
  const labels = {offline:'No peers', syncing:'Synchronizing', stale:'Local head may be stale', connected:'Connected', unknown:'Sync status unavailable'};
  const summary = health && running ? [
    labels[health.state], health.peers === null ? 'Peer count unavailable' : 'Peers ' + health.peers,
    health.target ? 'Estimated target #' + health.target : ''
  ].filter(Boolean).join(' · ') : '';
  if (summary && !mining) get('status').textContent = labels[health.state];
  get('status').classList.toggle('ready',running && health?.state === 'connected');
  paintExplorer(state.state, summary ? 'Local block #' + health.height + ' · ' + summary : 'The local node is ready.');
  if (state.diagnostics) {
    const d = state.diagnostics;
    const warning = [d.recoveredFromUncleanExit && 'Desktop closed unexpectedly. Check your latest transfer before sending again. Mining stays stopped until you restart it.',
      !d.storageAvailable && 'Desktop history could not be saved. Check available disk space.'].filter(Boolean).join(' ');
    banner('recovery',warning);
    get('history').textContent = d.events.slice().reverse().map(e=>new Date(e.at).toLocaleString() + '   ' + e.type.replaceAll('-', ' ')).join('\n');
  }
  get('height').textContent = state.height == null ? '—' : '#' + BigInt(state.height).toLocaleString('en-US');
  get('hint').textContent = state.state === 'stopping' ? 'Stopping the local node and closing its database…' :
    running ? summary || 'Checking the local node…' :
    active ? 'Waiting for the client…' : 'Start your node to synchronize with RasterChain.';
  get('start').hidden = active;
  get('mine').hidden = mining;
  get('mine').disabled = busy || active;
  get('start').disabled = busy;
  get('mineHint').textContent = active ? (mining ?
    'See Logs for peer synchronization and block activity.' : 'Stop the node before switching to mining.') :
    'Mining starts a node and prepares about 2 GiB of data on first use. The selected GPUs will draw power and generate heat.';
  for (const button of document.querySelectorAll('.stop')) {
    button.hidden = !active || (button.closest('section').id === 'mining' && !mining);
    button.textContent = state.state === 'stopping' ? 'Stopping…' : mining ? 'Stop mining and node' : 'Stop node';
    button.disabled = busy || state.state === 'stopping';
  }
  for (const field of document.querySelectorAll('#mining input,#mining select,#detect')) field.disabled = mining || busy || field.dataset.blocked === 'true';
  paintNetwork(state,active);
  syncState(state);
  renderMining(state);
  if (mining && running) get('mineHint').textContent='The cutoff uses sampled temperatures. A dash means no current reading.';
  miningSummary();
  if (priorClientState!==state.state && !get('mining').hidden) void renderSessions();
  priorClientState=state.state;
  const text = state.logs.join('\n') || 'No events yet.';
  if (get('output').textContent !== text) {
    get('output').textContent = text;
    if (get('tail').checked) get('output').scrollTop = get('output').scrollHeight;
  }
  const clientError = rasterMessage(state.error, state.error ? 'Could not complete the client action. Check the session logs.' : '');
  notice(actionError || clientError);
}

async function refresh() {
  if (busy || closing) return;
  const id = ++requestID;
  try {
    const state = await api.status();
    if (id === requestID) paint(state);
  } catch (error) {
    if (id !== requestID) return;
    renderMining({});
    syncState({});
    if (current?.state==='running') updateText('hint','Local node status is unavailable. Retrying…');
    if (currentMiningSession) updateText('miner-state','Status unavailable');
    updateText('status','Status unavailable');
    get('status').classList.remove('ready');
    paintExplorer('unavailable');
    notice(rasterMessage(error, 'Could not read the local node status. Try again.'));
  }
}

async function act(action, fallback = 'Could not complete the client action. Try again.') {
  if (busy || closing) return;
  busy = true;
  ++requestID;
  actionError = '';
  notice('');
  if (current) paint(current);
  try { await action(); }
  catch (error) { actionError = rasterMessage(error, fallback); notice(actionError); }
  finally { busy = false; await refresh(); }
}

function start(mode) {
  const gpus = [...document.querySelectorAll('#cards input:checked:not(:disabled)')].map(input=>input.value);

  const beneficiary = get('beneficiary').value.trim();
  const reportMining=mode==='mine' && get('report-mining').checked;
  get('report-mining').checked=false;
  return act(async()=>{
    const result = await api.start({mode,...networkPrefs,beneficiary,gpus,reportMining,cutoff:Number(get('cutoff').value),pool:get('mode').value==='pool'});
    if (result.canceled) return;
    if (!result.error) {
      notice('');

      if (mode === 'mine') localStorage.setItem('beneficiary',beneficiary);
    }
    paint(result);
  });
}
get('start').onclick = () => start('node');
get('mine').onclick = () => start('mine');
for (const b of document.querySelectorAll('.stop')) b.onclick = () => act(async()=>{
  paint({...current,state:'stopping',error:null});
  paint(await api.stop());
});
function updateEligibility() {
  const cutoff = Number(get('cutoff').value);
  for (const input of document.querySelectorAll('#cards input')) {
    const temperature = Number(input.dataset.temperature);
    const blocked = !temperature || !Number.isInteger(cutoff) || cutoff < 2 || cutoff > 84 || temperature >= cutoff;
    input.dataset.blocked = String(blocked);
    if (blocked) input.checked = false;
    input.disabled = busy || blocked;
  }
}
const cutoffField=get('cutoff');
let lastCutoff=cutoffField.value;
const cutoffExplanation=get('cutoff-note').textContent;
function constrainCutoff(commit) {
  const value=cutoffField.valueAsNumber;
  let note=cutoffExplanation;
  if (value>84){
    cutoffField.value='84';
    note='84 °C is the maximum. '+cutoffExplanation;
  } else if (!cutoffField.validity.valid || !Number.isInteger(value) || value<2) {
    if (commit) cutoffField.value=lastCutoff;
    note=commit ? 'Restored '+lastCutoff+' °C. Use a whole number from 2 to 84.' : 'Enter a whole number from 2 to 84 °C.';
  } else if (commit) cutoffField.value=String(value);
  if (commit) lastCutoff=cutoffField.value;
  get('cutoff-note').textContent=note;
  updateEligibility();
  miningSummary();
}
cutoffField.oninput=()=>constrainCutoff(false);
cutoffField.onblur=()=>constrainCutoff(true);
cutoffField.onkeydown=event=>{
  if (['e','E','+','-','.'].includes(event.key)) event.preventDefault();
};
cutoffField.onpaste=event=>{
  const raw=event.clipboardData?.getData('text/plain')?.trim();
  if (!raw) return;
  event.preventDefault();
  if (!/^\d+$/.test(raw)) {
    get('cutoff-note').textContent='Paste a whole number from 2 to 84 °C.';
    return;
  }
  cutoffField.value=String(Math.min(Number(raw),85));
  constrainCutoff(false);
};
get('detect').onclick = () => act(async()=>{
  const cards = get('cards');
  cards.replaceChildren();
  let devices;
  try { devices = await api.devices(); }
  catch (error) {
    cards.textContent = 'No device selected. Mining is off.';
    throw error;
  }
  if (!devices.length) cards.textContent = 'No NVIDIA GPUs detected.';
  for (const d of devices) {
    const label = document.createElement('label');
    label.className = 'device';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = d.id;
    input.dataset.temperature = d.temperatureC ?? '';
    const details = document.createElement('span');
    const small = document.createElement('small');
    details.textContent = d.model + ' · ' + d.memoryMiB + ' MiB';
    small.textContent = d.id + ' · ' + (d.temperatureC === null ? 'Temperature unavailable' : d.temperatureC+' °C at detection');
    details.append(small);
    label.append(input,details);
    cards.append(label);
  }
  updateEligibility();
}, 'Could not detect NVIDIA devices. Check the driver and try again.');
for (const button of document.querySelectorAll('[data-view]')) button.onclick = ()=>{
  if (closing) return;
  const previous=document.querySelector('[data-view][aria-current]')?.dataset.view;
  if (previous && previous!==button.dataset.view) {
    if(!returning) {
      viewStack.push({view:previous,scroll:window.scrollY});
      if(viewStack.length>24) viewStack.shift();
    }
    get('page-back').hidden=!viewStack.length;
    window.scrollTo(0,0);
    actionError='';
    if (!current?.error) notice('');
  }
  const explorerWasOpen = !get('explorer').hidden;
  for (const tab of document.querySelectorAll('[data-view]')) tab.removeAttribute('aria-current');
  button.setAttribute('aria-current','page');
  for (const panel of document.querySelectorAll('main > section')) panel.hidden = panel.id !== button.dataset.view;
  window.dispatchEvent(new CustomEvent('raster-view', {detail:button.dataset.view}));
  if (button.dataset.view === 'explorer' && !explorerResult && !get('query').value) void explore('');
  if (button.dataset.view !== 'explorer' && explorerWasOpen && explorerLoading) {
    cancelExplorerLookup();
    paintExplorerControls();
  }
  if (button.dataset.view === 'logs' && get('tail').checked) get('output').scrollTop = get('output').scrollHeight;
  if (button.dataset.view === 'mining') {miningSummary();void renderSessions();}
  if (button.dataset.view === 'node') get('overview-tab').click();
  if (button.dataset.view === 'settings') void changeSetting("status");
  if (button.dataset.view === 'updates') void refreshUpdates();
};

function updateText(id, text) {
  const element = get(id);
  if (element.textContent !== text) element.textContent = text;
}

function paintUpdates() {
  const phase = updateAction === 'check' ? 'checking' : updateState?.phase;
  const ready = phase === 'ready';
  const manual = phase === 'manual';
  const label = updateAction === 'install' ? 'Opening installer…' :
    updateLabels[phase] || (updateStatusError ? 'Update status unavailable' : 'Loading update status…');
  const version = ['available', 'downloading', 'ready', 'manual'].includes(phase) && updateState?.version;
  updateText('updates-state', version ? `${label} · ${version}` : label);
  updateText('updates-current', updateState?.current || '—');

  const checked = get('updates-checked');
  const date = new Date(updateState?.checkedAt || NaN);
  if (Number.isNaN(date.getTime())) {
    checked.removeAttribute('datetime');
    updateText('updates-checked', 'Never');
  } else {
    checked.dateTime = date.toISOString();
    updateText('updates-checked', date.toLocaleString());
  }

  const message = rasterMessage(updateState?.message, updateState?.message ? 'Check the update status and try again.' : '');
  get('updates-message').hidden = !message;
  updateText('updates-message', message);
  get('updates-help').hidden=manual && Boolean(message);
  updateText('updates-help', manual ? 'Download and install updates from GitHub Releases.' :
    'Installation starts only when you choose Install update.');
  get('updates-warning').hidden = !ready && !manual;
  updateText('updates-warning', ready ?
    'Installing closes Desktop and stops its node or miner. Finish any wallet activity before continuing.' :
    manual ? 'Quit Desktop normally before upgrading or replacing its files.' : '');
  const error = updateError || (updateStatusError ? 'Could not read the update status. Try Check now.' : '');
  get('updates-error').hidden = !error;
  updateText('updates-error', error);

  const auto = get('updates-auto');
  auto.checked = updateAction === 'enable' || (updateAction !== 'disable' && (updateState?.enabled ?? true));
  auto.disabled = Boolean(updateAction) || !updateState || phase === 'checking' || phase === 'downloading';
  get('updates-check').disabled = Boolean(updateAction) || phase === 'checking' || phase === 'downloading';
  get('updates-install').hidden = !ready;
  get('updates-install').disabled = Boolean(updateAction) || !ready;
  get('updates-releases').disabled = Boolean(updateAction);
}

async function refreshUpdates() {
  if (closing || !updatesAvailable || get('updates').hidden || document.hidden || updateAction || updateReading) return;
  const revision = updateRevision;
  updateReading = true;
  try {
    const state = await api.updates('status');
    if (revision === updateRevision) {
      updateState = state;
      updateStatusError = false;
      paintUpdates();
    }
  } catch {
    if (revision === updateRevision) {
      updateStatusError = true;
      paintUpdates();
    }
  } finally {
    updateReading = false;
  }
}

async function manageUpdates(action, fallback) {
  if (closing || updateAction) return;
  updateRevision++;
  updateAction = action;
  updateError = '';
  paintUpdates();
  try {
    const state = await api.updates(action);
    if (state) {
      updateState = state;
      updateStatusError = false;
    }
  } catch (error) {
    updateError = rasterMessage(error, fallback);
  } finally {
    updateAction = '';
    paintUpdates();
  }
}

if (updatesAvailable) {
  document.querySelector('[data-view="updates"]').hidden = false;
  paintUpdates();
  get('updates-auto').onchange = event => manageUpdates(event.currentTarget.checked ? 'enable' : 'disable',
    'Could not save the automatic update setting.');
  get('updates-check').onclick = () => manageUpdates('check', 'Could not check for updates.');
  get('updates-install').onclick = () => manageUpdates('install', 'Could not start the update installation.');
  get('updates-releases').onclick = () => manageUpdates('releases', 'Could not open GitHub Releases.');
  document.addEventListener('visibilitychange', refreshUpdates);
  setInterval(refreshUpdates, 2500);
}

function showExplorerError(message) {
  get('explorer-error').hidden = !message;
  updateText('explorer-error', message);
}

function cancelExplorerLookup() {
  ++explorerRevision;
  explorerLoading = false;
  updateText('result-title', explorerResult?.data.title || 'Ready to search');
  showExplorerError('');
}

function paintExplorerControls() {
  const disabled = explorerPhase !== 'running' || explorerLoading;
  get('explorer-more').hidden=!explorerResult?.query || explorerPhase!=='running';
  get('explorer-more').disabled=disabled;
  for (const id of ['query', 'search', 'recent']) get(id).disabled = disabled;
  for (const id of ['explorer-back', 'explorer-close']) {
    get(id).hidden = !explorerResult?.query;
    get(id).disabled = disabled;
  }
  updateText('search', explorerLoading ? 'Searching…' : 'Search');
  get('results').setAttribute('aria-busy', String(explorerLoading));
}

function paintExplorer(phase, summary = '') {
  if (explorerPhase !== phase) {
    explorerPhase = phase;
    explorerResult = undefined;
    explorerHistory.length = 0;
    cancelExplorerLookup();
    get('results').replaceChildren();
    if (phase !== 'running') updateText('result-title', '');
  }
  const running = phase === 'running';
  get('local-summary').hidden = !running;
  updateText('local-summary', summary);
  get('explorer-offline').hidden = running;
  updateText('explorer-help', explorerHelp[phase] || '');
  paintExplorerControls();
}

function showExplorerResult(entry) {
  explorerResult = entry;
  get('query').value = entry.query.split(':')[0];
  updateText('result-title', entry.data.title);
  showExplorerError('');
  const results = get('results');
  results.replaceChildren();
  for (const row of entry.data.rows) {
    const term = document.createElement('dt');
    const value = document.createElement('dd');
    term.textContent = row.label;
    if (row.query !== undefined) {
      const link = document.createElement('button');
      link.textContent = row.value;
      link.onclick = () => explore(row.query);
      value.append(link);
    } else value.textContent = row.value;
    results.append(term,value);
  }
  paintExplorerControls();
  window.scrollTo({top: entry.scroll, behavior:'instant'});
}

async function explore(query) {
  if (closing || explorerPhase !== 'running' || explorerLoading || get('explorer').hidden) return;
  const revision = ++explorerRevision;
  const scroll = window.scrollY;
  explorerLoading = true;
  showExplorerError('');
  if (!explorerResult) updateText('result-title', 'Reading from the local node…');
  paintExplorerControls();
  get('query').value = query.split(':')[0];
  try {
    const data = await api.lookup(query);
    if (revision !== explorerRevision) return;
    if (typeof data?.title !== 'string' || !Array.isArray(data.rows)) throw Error();
    if (!query) explorerHistory.length = 0;
    else if (explorerResult && explorerResult.query !== query) {
      explorerHistory.push({...explorerResult, scroll});
      if (explorerHistory.length > explorerHistoryLimit) explorerHistory.shift();
    }
    showExplorerResult({query, data, scroll:0});
  } catch (error) {
    if (revision !== explorerRevision) return;
    if (!explorerResult) updateText('result-title', 'Ready to search');
    showExplorerError(rasterMessage(error, 'Could not search the local node. Check Node and try again.'));
  } finally {
    if (revision === explorerRevision) {
      explorerLoading = false;
      paintExplorerControls();
    }
  }
}

function backExplorer() {
  if (!explorerResult?.query || explorerLoading) return;
  const previous = explorerHistory.pop();
  if (previous) showExplorerResult(previous);
  else void explore('');
}

function closeExplorerDetail() {
  if (!explorerResult?.query || explorerLoading) return;
  const latest = explorerHistory.find(entry => !entry.query);
  if (latest) {
    explorerHistory.length = 0;
    showExplorerResult(latest);
  } else void explore('');
}

get('search-form').onsubmit = event => { event.preventDefault(); explore(get('query').value.trim()); };
get('recent').onclick = () => explore('');
get('explorer-back').onclick = backExplorer;
get('explorer-close').onclick = closeExplorerDetail;
window.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || get('explorer').hidden || get('explorer-back').disabled ||
    get('explorer-back').hidden) return;
  event.preventDefault();
  backExplorer();
});
get('explorer-more').onclick=()=>{
  if (!explorerResult?.query) return;
  const key=explorerResult.query.split(':')[0];
  const kind=key.length===42?'address':explorerResult.data.title==='Local transaction'?'tx':'block';
  void openPublic(kind+'/'+key);
};
get('explorer-node').onclick = () => document.querySelector('[data-view="node"]').click();
get('public-explorer').onclick = async () => {
  showExplorerError('');
  try { await api.openExplorer(); }
  catch (error) {
    if (!get('explorer').hidden) showExplorerError(rasterMessage(error, 'Could not open the web explorer. Try again.'));
  }
};

// Only public session metadata is displayed. No claim that work earned a reward.
let sessionRevision=0;
let displayedSessions='';
async function renderSessions(action='list') {
  if (closing) return;
  if (!api.sessions || get('mining').hidden) return;
  const revision=++sessionRevision;
  try {
    const data=await api.sessions(action);
    if (revision!==sessionRevision) return;
    const signature=JSON.stringify(data);
    if (signature===displayedSessions) return;
    displayedSessions=signature;
    const list=get('sessions');
    list.replaceChildren();
    get('clear-sessions').hidden=data.available && !data.sessions.some(row=>row.outcome!=='active');
    get('sessions-help').textContent=data.available ?
      'Last 50 sessions on this device. Open a payout address to see rewards in the web explorer.' :
      'History storage unavailable. Session details may be lost when Desktop closes.';
    if (!data.sessions.length) list.textContent='No mining sessions recorded on this device.';
    for (const item of data.sessions) {
      const details=document.createElement('details');
      const summary=document.createElement('summary');
      const title=document.createElement('strong');
      const start=new Date(item.startedAt);
      title.textContent=start.toLocaleString()+' · '+item.mode+' · '+item.devices+(item.devices===1?' GPU':' GPUs');
      const outcome={active:'Session open',stopped:'Stopped',forced:'Forced stop',error:'Client error',interrupted:'Interrupted'}[item.outcome];
      const seconds=item.endedAt ? Math.max(0,Math.floor((Date.parse(item.endedAt)-start)/1000)):null;
      summary.append(title,outcome+(seconds===null?'':' · '+Math.floor(seconds/60)+'m '+seconds%60+'s'));
      const address=document.createElement('code');
      address.textContent=item.address;
      const rewards=document.createElement('button');
      rewards.className='history';
      rewards.textContent='View rewards ↗';
      rewards.onclick=()=>openPublic('address/'+item.address+'/rewards');
      details.append(summary,address,'Sampled cutoff '+item.cutoff+' °C',rewards);
      list.append(details);
    }
  } catch {
    if (revision===sessionRevision) {
      displayedSessions='';
      get('sessions-help').textContent='Could not read local mining history. Reopen Mining to retry.';
    }
  }
}
async function openPublic(target){
  if (closing) return;
  try { await api.openExplorer(target); }
  catch { notice('Could not open the web explorer. Check your default browser.'); }
}
get('clear-sessions').onclick=()=>renderSessions('clear');
get('tail').onchange=()=>{if(get('tail').checked) get('output').scrollTop=get('output').scrollHeight;};
function miningSummary(){
  const count=document.querySelectorAll('#cards input:checked').length;
  const valid=/^0x(?!0{40}$)[0-9a-f]{40}$/i.test(get('beneficiary').value.trim());
  const mode=get('mode').value==='pool'?'RasterPool':'Solo';
  const active=['starting','running','stopping'].includes(current?.state);
  const mining=active && current.mode==='mine';
  get('mine').disabled=busy || active || !count || !valid || !cutoffField.value || !cutoffField.validity.valid;
  get('miner-state').textContent=mining ? get('status').textContent :
    active ? 'Local node running' : current?.mode==='mine' && current.state==='error' ? 'Mining stopped' :
    count && valid ? 'Ready to start' : 'Not running';
  const devices=mining ? current.mining?.devices?.length || count : count;
  const countLabel=mining && !devices ? '' : ' · '+devices+(devices===1?' GPU selected':' GPUs selected');
  get('miner-detail').textContent=mode+countLabel+' · '+(current?.mining?.cutoff ?? (get('cutoff').value || '—'))+' °C cutoff';
  if (!active && !busy && (!valid || !count)) get('mineHint').textContent=(!valid?'Enter a public payout address. ':'')+
    (!count?'Detect and select an eligible GPU. ':'')+'Mining uses electricity and generates heat.';
}
get('mining').addEventListener('input',miningSummary);
get('mining').addEventListener('change',miningSummary);

function pageBack(){
  if (closing) return;
  if(!get('wallet').hidden && window.walletBack?.()) return;
  if(!get('explorer').hidden && explorerLoading) {cancelExplorerLookup();paintExplorerControls();return;}
  if(!get('explorer').hidden && explorerResult?.query){backExplorer();return;}
  const prior=viewStack.pop();
  if(!prior) return;
  returning=true;
  try { document.querySelector('[data-view="'+prior.view+'"]').click(); }
  finally {returning=false;}
  window.scrollTo(0,prior.scroll);
}
get('page-back').onclick=pageBack;
window.addEventListener('keydown',event=>{
  if(event.defaultPrevented || event.repeat || event.isComposing || event.target?.tagName==='SELECT')return;
  if (event.key==='Escape' || (event.altKey && event.key==='ArrowLeft')){
    event.preventDefault();pageBack();
  }
});

get('theme').onchange = () => {
  document.documentElement.dataset.theme = get('theme').value;
  localStorage.setItem('theme',get('theme').value);
};
const savedMode = localStorage.getItem('rewardMode');
if (savedMode === 'solo' || savedMode === 'pool') get('mode').value = savedMode;
get('mode').onchange = () => localStorage.setItem('rewardMode',get('mode').value);
get('theme').value = localStorage.getItem('theme') || 'Dark';
get('theme').onchange();
get('beneficiary').value = localStorage.getItem('beneficiary') || '';
paintExplorer('checking');
refresh();
setInterval(refresh,2500);

const settingsFields={tray:'tray',startup:'startup',lockMinimize:'lock-minimize',lockBlur:'lock-blur',timeout:'timeout'};
let changingSetting=false;
async function changeSetting(name,value){
  if (closing || changingSetting) return;
  changingSetting=true;
  const status=get('settings-message');
  const controls=[...get('settings').querySelectorAll('button,input,select')];
  for (const control of controls) control.disabled=true;
  try {
    let result, message='';
    try {
      result=await api.settings(name,value);
      if(name==="lock") message="Wallet locked.";
      else if(name!=="status") message="Preference saved.";
    } catch (error) {
      result=await api.settings("status");
      message=rasterMessage(error,"Could not apply the change. Check your desktop session and permissions.");
    }
    for(const [key,id] of Object.entries(settingsFields)){
      const field=get("settings-"+id);
      if (key==="timeout") field.value=String(result.timeout);
      else field.checked=result[key];
      field.disabled=key==="tray" && !result.trayAvailable || key==="startup" && !result.startupAvailable;
    }
    get("settings-lock").disabled=false;
    status.textContent=[message,!result.trayAvailable && "System tray unavailable in this session.",
      !result.startupAvailable && "Launch at sign-in requires a supported installed copy."].filter(Boolean).join(" ");
  } catch { status.textContent="Unable to read preferences. Reopen Settings to retry."; }
  finally {status.hidden=!status.textContent;changingSetting=false;}
}
if(typeof api.settings==="function"){
  document.querySelector('[data-view="settings"]').hidden=false;
  for(const [name,id] of Object.entries(settingsFields)){
    get('settings-'+id).onchange=event=>changeSetting(name,name==="timeout"?Number(event.target.value):event.target.checked);
  }
  get("settings-lock").onclick=()=>changeSetting("lock");
}

(() => {
  'use strict';

  const get = id => document.getElementById(id);
  const api = window.raster;
  const card = get('cli-updates');
  const page = get('updates');
  if (!card || !page || typeof api?.cliUpdate !== 'function') return;

  const labels = {
    idle: 'Ready to check',
    checking: 'Checking for CLI updates…',
    current: 'Managed CLI is up to date',
    downloading: 'Downloading the CLI update…',
    ready: 'Ready for the next node or miner start',
    error: 'CLI update could not finish',
    incompatible: 'No compatible CLI update'
  };
  const statusFallback = 'Could not read the CLI update status. Try checking again.';
  let state;
  let action = '';
  let actionError = '';
  let statusError = false;
  let reading = false;
  let revision = 0;

  function setText(id, value) {
    const element = get(id);
    if (element.textContent !== value) element.textContent = value;
  }

  function feedback(id, value) {
    get(id).hidden = !value;
    setText(id, value);
  }

  function safeMessage(error, fallback) {
    return window.rasterMessage?.(error, fallback) || fallback;
  }

  function paint() {
    const phase = action === 'check' ? 'checking' : state?.phase;
    const label = labels[phase] || (statusError ? 'CLI update status unavailable' : 'Loading CLI update status…');
    const showVersion = (phase === 'ready' || phase === 'downloading') && state?.version;
    setText('cli-status', showVersion ? `${label} · ${state.version}` : label);
    setText('cli-current', state?.current || '—');

    const checked = get('cli-checked');
    const date = new Date(state?.checkedAt || NaN);
    if (Number.isNaN(date.getTime())) {
      checked.removeAttribute('datetime');
      setText('cli-checked', 'Never');
    } else {
      checked.dateTime = date.toISOString();
      setText('cli-checked', date.toLocaleString());
    }

    const message = state?.message ? safeMessage(state.message, 'Check the CLI update status and try again.') : '';
    feedback('cli-message', message);
    feedback('cli-error', actionError || (statusError ? statusFallback : ''));
    const busy = Boolean(action) || phase === 'checking' || phase === 'downloading';
    get('cli-check').disabled = busy;
    get("cli-restore").hidden=!state?.canRestore;
    get("cli-restore").disabled=busy;
    const auto = get('cli-auto');
    auto.checked = action === 'enable' || (action !== 'disable' && (state?.enabled ?? true));
    auto.disabled = busy || !state;
  }

  async function refresh() {
    if (closing || page.hidden || document.hidden || reading || action) return;
    const requested = revision;
    reading = true;
    try {
      const current = await api.cliUpdate('status');
      if (requested !== revision) return;
      state = current;
      statusError = false;
    } catch {
      if (requested === revision) statusError = true;
    } finally {
      reading = false;
      if (requested === revision) paint();
    }
  }

  async function apply(change, fallback) {
    if (closing || action) return;
    ++revision;
    action = change;
    actionError = '';
    paint();
    try {
      state = await api.cliUpdate(change);
      statusError = false;
    } catch (error) {
      actionError = safeMessage(error, fallback);
    } finally {
      action = '';
      paint();
    }
  }

  get('cli-restore').onclick=()=>apply('restore','Could not switch to the bundled CLI.');
  card.hidden = false;
  paint();
  get('cli-check').onclick = () => apply('check', 'Could not check for CLI updates.');
  get('cli-auto').onchange = event => apply(event.currentTarget.checked ? 'enable' : 'disable',
    'Could not save the automatic CLI update setting.');
  window.addEventListener('raster-view', event => {
    if (event.detail === 'updates') void refresh();
  });
  document.addEventListener('visibilitychange', refresh);
  setInterval(refresh, 2500);
  void refresh();
})();

api.onClosing?.(showClosing);
