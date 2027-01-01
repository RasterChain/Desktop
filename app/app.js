'use strict';
const get = id => document.getElementById(id);
const api = window.raster;
let busy = false;
let current = null;
let requestID = 0;
let actionError = '';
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

function notice(message) {
  get('notice').hidden = !message;
  get('notice').textContent = message || '';
}

function paint(state) {
  current = state;
  if (updatesAvailable && state.updatePhase) {
    const button = document.querySelector('[data-view="updates"]');
    const available = ['ready','manual'].includes(state.updatePhase);
    button.classList.toggle('has-update',available);
    button.setAttribute('aria-label',available ? 'Updates available' : 'Updates');
  }
  const active = ['starting','running','stopping'].includes(state.state);
  const mining = active && state.mode === 'mine';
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
  get('local-summary').textContent = summary ? 'Local block #' + health.height + ' · ' + summary : 'Start your node to browse the local archive.';
  if (!running) {
    get('results').replaceChildren();
    get('result-title').textContent = '';
  }
  if (state.diagnostics) {
    const d = state.diagnostics;
    const warning = [d.recoveredFromUncleanExit && 'Desktop closed unexpectedly. Check your latest transfer before sending again. Mining stays stopped until you restart it.',
      !d.storageAvailable && 'Desktop history could not be saved. Check available disk space.'].filter(Boolean).join(' ');
    get('recovery').hidden = !warning;
    get('recovery').textContent = warning;
    get('history').textContent = d.events.slice().reverse().map(e=>new Date(e.at).toLocaleString() + '   ' + e.type.replaceAll('-', ' ')).join('\n');
  }
  get('height').textContent = state.height == null ? '—' : '#' + BigInt(state.height).toLocaleString('en-US');
  get('hint').textContent = running ? summary || 'Checking local archive…' :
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
    button.textContent = mining ? 'Stop mining and node' : 'Stop node';
    button.disabled = busy || state.state === 'stopping';
  }
  get('peer').disabled = active || busy;
  for (const field of document.querySelectorAll('#mining input,#mining select,#detect')) field.disabled = mining || busy || field.dataset.blocked === 'true';
  const text = state.logs.join('\n') || 'No events yet.';
  if (get('output').textContent !== text) {
    get('output').textContent = text;
    if (get('tail').checked) get('output').scrollTop = get('output').scrollHeight;
  }
  notice(actionError || state.error);
}

async function refresh() {
  if (busy) return;
  const id = ++requestID;
  try {
    const state = await api.status();
    if (id === requestID) paint(state);
  } catch (err) { notice(err.message); }
}

async function act(action) {
  if (busy) return;
  busy = true;
  ++requestID;
  actionError = '';
  notice('');
  if (current) paint(current);
  try { await action(); }
  catch (err) { actionError = err.message; notice(actionError); }
  finally { busy = false; await refresh(); }
}

function start(mode) {
  const gpus = [...document.querySelectorAll('#cards input:checked:not(:disabled)')].map(input=>input.value);
  const peer = get('peer').value.trim();
  const beneficiary = get('beneficiary').value.trim();
  return act(async()=>{
    const result = await api.start({mode,peer,beneficiary,gpus,cutoff:Number(get('cutoff').value),pool:get('mode').value==='pool'});
    if (result.canceled) return;
    if (!result.error) {
      notice('');
      localStorage.setItem('peer',peer);
      if (mode === 'mine') localStorage.setItem('beneficiary',beneficiary);
    }
    paint(result);
  });
}
get('start').onclick = () => start('node');
get('mine').onclick = () => start('mine');
for (const b of document.querySelectorAll('.stop')) b.onclick = () => act(async()=>{
  paint({...current,state:'stopping',height:null,error:null});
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
get('cutoff').oninput = updateEligibility;
get('detect').onclick = () => act(async()=>{
  const cards = get('cards');
  cards.replaceChildren();
  let devices;
  try { devices = await api.devices(); }
  catch (error) {
    const message=error.message.replace(/^Error invoking remote method 'raster:devices': (?:Error: )?/, '');
    cards.textContent = 'No device selected. Mining is off.';
    throw new Error(message);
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
});
for (const button of document.querySelectorAll('[data-view]')) button.onclick = ()=>{
  for (const tab of document.querySelectorAll('[data-view]')) tab.removeAttribute('aria-current');
  button.setAttribute('aria-current','page');
  for (const panel of document.querySelectorAll('main > section')) panel.hidden = panel.id !== button.dataset.view;
  window.dispatchEvent(new CustomEvent('raster-view', {detail:button.dataset.view}));
  if (button.dataset.view === 'explorer' && !get('query').value) explore('');
  if (button.dataset.view === 'logs' && get('tail').checked) get('output').scrollTop = get('output').scrollHeight;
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

  get('updates-message').hidden = !updateState?.message;
  updateText('updates-message', updateState?.message || '');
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
  if (!updatesAvailable || get('updates').hidden || document.hidden || updateAction || updateReading) return;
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
  if (updateAction) return;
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
    updateError = error?.message || fallback;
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

async function explore(query) {
  if (get('search').disabled) return;
  get('query').value = query;
  get('search').disabled = get('recent').disabled = true;
  const results = get('results');
  results.replaceChildren();
  get('result-title').textContent = 'Reading local archive…';
  try {
    const result = await api.lookup(query);
    get('result-title').textContent = result.title;
    for (const row of result.rows) {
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
  } catch (err) { get('result-title').textContent = err.message; }
  finally { get('search').disabled = get('recent').disabled = false; }
}
get('search-form').onsubmit = event => { event.preventDefault(); explore(get('query').value.trim()); };
get('recent').onclick = () => explore('');
get('public-explorer').onclick = () => api.openExplorer().catch(err=>notice(err.message));
get('theme').onchange = () => {
  document.documentElement.dataset.theme = get('theme').value;
  localStorage.setItem('theme',get('theme').value);
};
const savedMode = localStorage.getItem('rewardMode');
if (savedMode === 'solo' || savedMode === 'pool') get('mode').value = savedMode;
get('mode').onchange = () => localStorage.setItem('rewardMode',get('mode').value);
get('theme').value = localStorage.getItem('theme') || 'Dark';
get('theme').onchange();
for (const key of ['peer','beneficiary']) get(key).value = localStorage.getItem(key) || '';
refresh();
setInterval(refresh,2500);

const settingsFields={tray:'tray',startup:'startup',lockMinimize:'lock-minimize',lockBlur:'lock-blur',timeout:'timeout'};
let changingSetting=false;
async function changeSetting(name,value){
  if (changingSetting) return;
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
    } catch {
      result=await api.settings("status");
      message="Could not apply the change. Check your desktop session and permissions.";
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
