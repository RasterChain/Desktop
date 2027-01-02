'use strict';

(() => {
  const node = id => document.getElementById(id);
  const wallet = node('wallet');
  const call = (action, params = {}) => window.raster.wallet(action, params);
  const addressPattern = /^0x[0-9a-f]{40}$/i;
  const hashPattern = /^0x[0-9a-f]{64}$/i;
  const amountPattern = /^(?:0|[1-9]\d{0,77})(?:\.\d{1,18})?$/;
  const wordLabels = [...node('w-confirm-words').querySelectorAll('label > span')];
  const wordFields = [...node('w-confirm-words').querySelectorAll('label > input')];
  const restoreKind = node('w-restore-kind');
  const restoreKey = node('w-restore-secret');
  const restoreWords = node('w-restore-words');
  const isVisible = () => !wallet.hidden && !document.hidden;
  const isPhrase = value => /^(?:(?:[a-z]+ ){11}|(?:[a-z]+ ){23})[a-z]+$/.test(value);
  const normalizePhrase = value => value.normalize('NFKD').trim().toLowerCase().replace(/\s+/g, ' ');
  const amountLabel = value => String(value).endsWith(' XRC') ? value : `${value} XRC`;
  let state;
  let setup = '';
  let setupExpiry;
  let challenged = false;
  let generating = false;
  let shielded = false;
  let blurVersion = 0;
  let balance;
  let masked = false;
  let review;
  let reviewTimer;
  let latestHash;
  let receiptLabel = '';
  let settled = false;
  let trackReceipt = false;
  let reconcilingSend = false;
  let checkingReceipt = false;
  let operating = false;
  let polling = false;
  let locking = false;
  let lockUnconfirmed = false;
  let unavailable = false;
  let surface = 0;
  let stateVersion = 0;

  const dismissed = new Map();
  let errorSource = '';
  let priorControl;
  function message(text, isError = false, source = '') {
    const target = node(isError ? 'w-error' : 'w-message');
    if (source && dismissed.get(source) === text) return;
    if (source) dismissed.delete(source);
    if (isError) errorSource = source;
    if (target.textContent === text && target.hidden === !text) return;
    target.hidden = !text;
    target.textContent = text;
    if (isError && text && !source && isVisible()) target.scrollIntoView({block:'nearest'});
  }

  function recovered(source) {
    dismissed.delete(source);
    if (errorSource === source) message('',true);
  }

  const alerts = ['w-error','w-message'];
  wallet.addEventListener('focusin',event=>{
    if (!alerts.some(id=>event.target === node(id+'-dismiss'))) priorControl = event.target;
  });
  function dismiss(id) {
    const target = node(id);
    if (!isVisible() || target.hidden) return;
    const restoreFocus = document.activeElement === node(id+'-dismiss');
    if (id === 'w-error' && errorSource) dismissed.set(errorSource,target.textContent);
    message('',id === 'w-error');
    if (restoreFocus) {
      const focus = priorControl && !priorControl.disabled && priorControl.getClientRects().length ?
        priorControl : node('wallet-title');
      if (focus === node('wallet-title')) focus.tabIndex = -1;
      focus.focus({preventScroll:true});
    }
  }
  for (const id of alerts) node(id+'-dismiss').onclick = ()=>dismiss(id);
  window.addEventListener('keydown',event=>{
    if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || !isVisible()) return;
    const id = alerts.find(key=>!node(key).hidden);
    if (!id) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    dismiss(id);
  },true);

  function resetMessages() {
    message('');
    message('', true);
  }

  function displayError(error, source = '') {
    message(window.rasterMessage(error, 'Wallet action unavailable. Try again.'), true,source);
  }

  function shieldWords(hide) {
    shielded = hide;
    node('w-words').hidden = hide;
    node('w-continue').hidden = hide;
    node('w-reveal-again').hidden = !hide;
  }

  function renderWords(result) {
    if (typeof result !== 'string' || !/^(?:[a-z]+ ){11}[a-z]+$/.test(result)) {
      throw Error('The wallet could not display a recovery phrase.');
    }
    node('w-words').replaceChildren(...result.split(' ').map(word => {
      const item = document.createElement('li');
      item.textContent = word;
      return item;
    }));
  }

  node('w-reveal-again').onclick = async () => {
    if (setup !== 'reveal' || !shielded || !isVisible() || operating) return;
    if (challenged) {
      const before = blurVersion;
      await operate('revealBackup', {}, result => {
        if (before !== blurVersion || setup !== 'reveal') return;
        renderWords(result);
        shieldWords(false);
      });
    } else shieldWords(false);
    if (!shielded && setup === 'reveal') node('w-continue').focus();
  };

  function showSecret(group,show) {
    const toggle = node('w-' + group + '-toggle');
    const key = group === 'restore' && restoreKind.value === 'key';
    const fields = group === 'confirm' ? wordFields : key ? [restoreKey] : restoreWords.querySelectorAll('input');
    for (const field of fields) field.type = show ? 'text' : 'password';
    toggle.setAttribute('aria-pressed',String(show));
    toggle.textContent = (show ? 'Hide ' : 'Show ') + (key ? 'key' : 'words');
  }

  for (const group of ['restore','confirm']) {
    const toggle = node('w-' + group + '-toggle');
    toggle.onclick = () => showSecret(group,toggle.getAttribute('aria-pressed') !== 'true');
  }
  window.addEventListener('blur', () => {
    ++blurVersion;
    if (generating || setup === 'reveal') shieldWords(true);
    if (challenged) node('w-words').replaceChildren();
    showSecret('confirm',false);
    showSecret('restore',false);
  });

  function wipeFields() {
    for (const field of wallet.querySelectorAll('[data-secret]')) field.value = '';
    restoreKey.type = 'password';
    showSecret('restore',false);
    showSecret('confirm',false);
  }

  function clearReview(discard = false) {
    if (review && discard) void call('discardReview').catch(displayError);
    clearInterval(reviewTimer);
    review = undefined;
    node('w-expires').textContent = '';
    node('w-review').replaceChildren();
    node('w-send-pass').value = '';
  }

  function updateExpiry() {
    if (!review || reconcilingSend) return;
    const seconds = Math.ceil((review.expires - Date.now()) / 1000);
    if (seconds <= 0) {
      clearReview(true);
      paint();
      message('Transfer review expired. Check the details and review again.',true);
      node('w-prepare').querySelector('[type=submit]').focus();
      return;
    }
    node('w-expires').textContent = 'Review expires in ' + Math.floor(seconds / 60) + ':' +
      String(seconds % 60).padStart(2,'0');
  }

  function clearFlow() {
    ++surface;
    clearTimeout(setupExpiry);
    setup = '';
    challenged = false;
    for (const label of wordLabels) label.textContent = '';
    clearReview(!reconcilingSend);
    node('w-words').replaceChildren();
    shieldWords(false);
    node('w-to').value = '';
    node('w-amount').value = '';
    wipeFields();
  }

  function renderBalance() {
    node('w-balance').textContent = balance === undefined ? '—' : masked ? '••••••' : balance;
    node('w-visibility').setAttribute('aria-pressed',String(masked));
    node('w-visibility').setAttribute('aria-label','Hide balance');
    node('w-visibility').title = masked ? 'Show balance' : 'Hide balance';
  }

  node('w-visibility').onclick = () => {
    if (!state?.unlocked || !isVisible()) return;
    masked = !masked;
    renderBalance();
  };

  function clearBalance() {
    balance = undefined;
    renderBalance();
    node('w-balance-height').textContent = 'Refresh to check the network balance.';
  }

  function setHash(hash) {
    if (hash === latestHash) return;
    recovered('receipt');
    node('w-retry-pass').value = '';
    latestHash = hash;
    settled = false;
    receiptLabel = 'Awaiting receipt';
  }

  function currentAddress() {
    return state?.unlocked ? state.accounts[state.index] : undefined;
  }

  function paint() {
    const unlocked = Boolean(state?.unlocked);
    const existing = Boolean(state?.exists);
    const pending = Boolean(state?.pending) || reconcilingSend;
    node('w-status').textContent = locking ? 'Locking…' : unavailable ? 'Unavailable' :
      !state ? 'Checking wallet' : unlocked ? 'Unlocked' : existing ? 'Locked' : 'Setup required';
    node('w-status').classList.toggle('unlocked', unlocked);
    node('w-boot').hidden = Boolean(state) || unavailable || locking;
    node('w-welcome').hidden = !state || existing || Boolean(setup);
    node('w-setup').hidden = !setup;
    node('w-setup-back').hidden = setup !== 'confirm';
    node('w-setup-title').textContent = setup === 'restore' ? 'Restore wallet' : setup === 'confirm' ? 'Confirm your backup' : 'Save your recovery phrase';
    node('w-reveal').hidden = setup !== 'reveal';
    node('w-create').hidden = setup !== 'confirm';
    node('w-restore').hidden = setup !== 'restore';
    node('w-locked').hidden = !existing || unlocked;
    node('w-open').hidden = !unlocked;
    node('w-add').hidden = !state?.hd;
    node('w-prepare').hidden = Boolean(review);
    node('w-send').hidden = !review;
    node('w-send-back').hidden = !review;
    node('w-send-cancel').hidden = !review;
    node('w-send-title').textContent = review ? 'Review transfer' : 'Send XRC';
    node('w-send-wait').hidden = !pending;
    node('w-send-wait').textContent = reconcilingSend ? 'Waiting for confirmation or submission. Check the saved hash before retrying.' :
      'Check the latest transfer before sending another.';
    node('w-pending').hidden = !latestHash;
    node('w-status-close').hidden = !latestHash || !settled || pending || checkingReceipt;
    node('w-retry').hidden = !state?.canRetry || !state.pending || state.pending !== latestHash;
    if (node('w-retry').hidden) node('w-retry-pass').value = '';
    node('w-hash').textContent = latestHash || '';
    node('w-receipt').textContent = receiptLabel;
    const account = currentAddress();
    node('w-address').textContent = account || '';
    const selector = node('w-accounts');
    const accounts = unlocked ? state.accounts : [];
    if (accounts.length !== selector.options.length || accounts.some((item, i) => selector.options[i].title !== item)) {
      selector.replaceChildren(...accounts.map((item, i) => {
        const option = document.createElement('option');
        option.value = String(i);
        option.title = item;
        option.textContent = `Account ${i + 1} · ${item.slice(0, 9)}…${item.slice(-6)}`;
        return option;
      }));
    }
    if (unlocked) selector.value = String(state.index);
    for (const control of wallet.querySelectorAll('button, select, input')) control.disabled = operating;
    for (const id of alerts) node(id+'-dismiss').disabled = false;
    node('w-lock').hidden = !unlocked && !lockUnconfirmed;
    node('w-lock').disabled = locking;
    node('w-visibility').disabled = !unlocked;
    restoreKey.disabled = operating || restoreKind.value !== 'key';
    node('w-receipt-refresh').disabled = checkingReceipt || operating;
    selector.disabled = operating || accounts.length < 2;
    for (const id of ['w-copy', 'w-history', 'w-mine', 'w-refresh']) node(id).disabled = operating || !account;
    for (const form of [node('w-prepare'), node('w-send')]) {
      form.querySelector('[type=submit]').disabled = operating || !account || pending;
    }
  }

  function adopt(data) {
    const accounts = Array.isArray(data?.accounts) && data.accounts.every(item => addressPattern.test(item)) ? data.accounts : [];
    const old = currentAddress();
    const next = {exists:Boolean(data?.exists), unlocked:Boolean(data?.unlocked), accounts,
      index:Number(data?.index), hd:Boolean(data?.hd), canRetry:Boolean(data?.canRetry), pending:hashPattern.test(data?.pending) ? data.pending : null};
    if (typeof data?.exists !== 'boolean' || typeof data.unlocked !== 'boolean' ||
        (next.unlocked && (!next.exists || !Number.isInteger(next.index) || !accounts[next.index] ||
          (data.pending != null && !next.pending)))) throw Error('Cannot verify wallet state.');
    if (lockUnconfirmed && next.unlocked) return;
    lockUnconfirmed = false;
    if (unavailable) resetMessages();
    unavailable = false;
    const changed = old !== (next.unlocked ? accounts[next.index] : undefined);
    const lockChanged = state && state.unlocked !== next.unlocked;
    const existsChanged = state && state.exists !== next.exists;
    if (changed || lockChanged || existsChanged) {
      clearFlow();
      clearBalance();
      setHash(undefined);
      trackReceipt = false;
    }
    state = next;
    reconcilingSend = false;
    if (!state.unlocked) {
      setHash(undefined);
    } else if (state.pending) {
      if (review) clearFlow();
      if (latestHash !== state.pending) trackReceipt = true;
      setHash(state.pending);
    }
    paint();
  }

  // Lock bypasses the ordinary action queue. Discard late responses from the
  // old session before waiting for the main process to confirm the lock.
  async function lockWallet() {
    if (locking) return;
    locking = lockUnconfirmed = true;
    ++stateVersion;
    clearFlow();
    clearBalance();
    setHash(undefined);
    trackReceipt = reconcilingSend = false;
    state = undefined;
    resetMessages();
    paint();
    try {
      const result = await call('lock');
      if (result?.unlocked !== false) throw Error();
      adopt(result);
    } catch {
      unavailable = true;
      message('Wallet lock not confirmed. Try Lock wallet again or quit Desktop.',true);
    } finally {
      locking = false;
      paint();
    }
  }

  async function readState() {
    if (polling || operating || locking || !isVisible()) return;
    const version = stateVersion;
    polling = true;
    try {
      const data = await call('state');
      if (version === stateVersion && !operating && isVisible()) {
        adopt(data);
        if (!lockUnconfirmed) recovered('state');
      }
    } catch (error) {
      if (version !== stateVersion || operating || !isVisible()) return;
      if (state?.unlocked) await lockWallet();
      else if (!lockUnconfirmed) {
        abandonSetup();
        state = undefined;
        unavailable = true;
        message('');
        paint();
      }
      if (!lockUnconfirmed && isVisible()) displayError(error,'state');
    } finally {
      polling = false;
    }
  }

  async function operate(action, params, complete) {
    if (operating || !isVisible()) return;
    const at = surface;
    ++stateVersion;
    operating = true;
    dismissed.clear();
    resetMessages();
    paint();
    try {
      const result = await call(action, params);
      if (at === surface && isVisible()) complete?.(result);
    } catch (error) {
      if (at === surface && isVisible()) {
        // Only preserve a draft when the vault explicitly reports a
        // pre-signing rejection. Uncertain submissions keep the journal gate.
        if (action === 'send' && ['Transfer canceled.','Incorrect password or damaged wallet file.'].includes(window.rasterMessage(error))) {
          clearReview(true);
          trackReceipt = false;
        }
        displayError(error);
      }
    } finally {
      operating = false;
      paint();
      void readState();
    }
  }

  function password(prefix) {
    const field = node(`w-${prefix}-pass`);
    const repeat = node(`w-${prefix}-repeat`);
    const value = field.value;
    if (value.length < 12 || value !== repeat.value) {
      field.value = '';
      repeat.value = '';
      message('Enter matching passwords with at least 12 characters.', true);
      field.focus();
      return null;
    }
    return value;
  }

  async function refreshBalance() {
    const selected = currentAddress();
    if (!selected) return;
    await operate('balance', {}, result => {
      if (selected !== currentAddress() || result.address.toLowerCase() !== selected.toLowerCase()) return;
      balance = String(result.balance).replace(/ XRC$/, '');
      renderBalance();
      let height = result.height;
      try { height = BigInt(height).toLocaleString('en-US'); } catch {}
      node('w-balance-height').textContent = `Mainnet block #${height}`;
    });
  }

  function finishSetup(result) {
    clearFlow();
    openWallet(result);
    if (state.unlocked) message('Wallet ready.');
  }

  function openWallet(result) {
    adopt(result);
    if (state.unlocked && state.pending) trackReceipt = true;
  }

  function startSetup(step) {
    clearTimeout(setupExpiry);
    setup = step;
    setupExpiry = setTimeout(() => {
      if (!setup) return;
      abandonSetup();
      if (isVisible()) message('Setup timed out. Start again when you’re ready.', true);
      paint();
    }, 5 * 60 * 1000);
  }

  function abandonSetup() {
    const discard = generating || setup === 'reveal' || setup === 'confirm';
    clearFlow();
    if (discard) void call('lock').catch(displayError);
  }

  node('w-generate').onclick = async () => {
    shieldWords(false);
    generating = true;
    try {
      await operate('generate', {}, result => {
        renderWords(result);
        startSetup('reveal');
      });
    } finally { generating = false; }
    if (setup === 'reveal') node(shielded ? 'w-reveal-again' : 'w-continue').focus();
  };

  function prepareImport() {
    resetMessages();
    wipeFields();
    const key = restoreKind.value === 'key';
    node('w-restore-key').hidden = !key;
    restoreWords.hidden = key;
    restoreWords.replaceChildren();
    const count = restoreKind.value === '24' ? 24 : 12;
    for (let i=1; !key && i<=count; i++) {
      const label = document.createElement('label');
      const number = document.createElement('span');
      number.textContent = 'Word ' + i;
      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.autocapitalize = 'none';
      input.spellcheck = false;
      input.required = true;
      input.maxLength = 32;
      input.dataset.secret = '';
      label.append(number,input);
      restoreWords.append(label);
    }
    paint();
    (key ? restoreKey : restoreWords.querySelector('input')).focus();
  }

  restoreWords.onpaste = event => {
    if (operating || setup !== 'restore' || restoreKind.value === 'key' || !event.clipboardData) return;
    const text = event.clipboardData.getData('text/plain');
    if (text.length <= 32 && /^[a-z]+$/i.test(text)) return;
    event.preventDefault();
    const phrase = text.length <= 512 ? normalizePhrase(text) : '';
    if (/^[a-z]{1,32}$/.test(phrase)) {
      event.target.value = phrase;
      return;
    }
    const fields = restoreWords.querySelectorAll('input');
    const words = phrase.split(' ');
    if (words.length !== fields.length || !isPhrase(phrase) || words.some(word=>word.length>32)) {
      message('Paste the complete ' + fields.length + '-word phrase or enter one word in each box.',true);
      return;
    }
    resetMessages();
    showSecret('restore',false);
    fields.forEach((input,i)=>{ input.value=words[i]; });
    node('w-restore-pass').focus();
  };
  restoreKind.onchange = prepareImport;
  node('w-restore-start').onclick = () => {
    startSetup('restore');
    restoreKind.value = '12';
    prepareImport();
  };

  function closeSetup() {
    if (!setup || operating || locking) return;
    const focus = setup === 'restore' ? 'w-restore-start' : 'w-generate';
    abandonSetup();
    resetMessages();
    paint();
    node(focus).focus();
  }

  function walletBack() {
    if (!isVisible()) return false;
    // Consume Back during a submission without interrupting it or allowing
    // another view to misrepresent it as canceled.
    if (operating || locking || reconcilingSend) return true;
    if (setup === 'confirm') {
      wipeFields();
      for (const label of wordLabels) label.textContent = '';
      setup = 'reveal';
      shieldWords(true);
      resetMessages();
      paint();
      node('w-reveal-again').focus();
    } else if (setup) closeSetup();
    else if (review) {
      clearReview(true);
      resetMessages();
      paint();
      node('w-to').focus();
    } else return false;
    return true;
  }

  window.walletBack = walletBack;
  node('w-setup-cancel').onclick = closeSetup;
  node('w-setup-back').onclick = walletBack;
  node('w-send-back').onclick = walletBack;

  node('w-continue').onclick = async () => {
    if (setup !== 'reveal' || shielded || operating) return;
    node('w-words').replaceChildren();
    await operate('challenge', {}, positions => {
      if (!Array.isArray(positions) || positions.length !== 3 ||
          !wordLabels.every((_,i) => Number.isInteger(positions[i]) && positions[i] > 4*i && positions[i] <= 4*(i+1))) {
        throw Error('Backup confirmation unavailable. Start wallet setup again.');
      }
      wordLabels.forEach((label,i) => { label.textContent = 'Word ' + positions[i]; });
      if (challenged) setup = 'confirm';
      else startSetup('confirm');
      challenged = true;
    });
    if (setup === 'confirm') wordFields[0].focus();
    else if (setup === 'reveal') {
      abandonSetup();
      paint();
      node('w-generate').focus();
    }
  };

  node('w-create').onsubmit = async event => {
    event.preventDefault();
    if (setup !== 'confirm' || operating) return;
    const answers = wordFields.map(field => normalizePhrase(field.value));
    const invalid = answers.findIndex(word => !/^[a-z]+$/.test(word));
    if (invalid !== -1) {
      wipeFields();
      message('Enter one English word in each box.', true);
      wordFields[0].focus();
      return;
    }
    const pass = password('create');
    wipeFields();
    if (pass === null) { wordFields[0].focus(); return; }
    await operate('create', {answers, password:pass}, finishSetup);
    if (state?.unlocked) await refreshBalance();
    else if (setup === 'confirm') wordFields[0].focus();
  };

  node('w-restore').onsubmit = async event => {
    event.preventDefault();
    if (setup !== 'restore' || operating) return;
    const key = restoreKind.value === 'key';
    const first = key ? restoreKey : restoreWords.querySelector('input');
    const words = [...restoreWords.querySelectorAll('input')].map(field=>normalizePhrase(field.value));
    const secret = key ? restoreKey.value.trim() : words.join(' ');
    if (key ? !/^(?:0x)?[0-9a-f]{64}$/i.test(secret) :
      words.length !== Number(restoreKind.value) || words.some(word=>!/^[a-z]+$/.test(word)) || !isPhrase(secret)) {
      wipeFields();
      message(key ? 'Enter a 64-digit hexadecimal private key.' : 'Enter one English word in each box.',true);
      first.focus();
      return;
    }
    const pass = password('restore');
    wipeFields();
    if (pass === null) { first.focus(); return; }
    await operate('restore', {secret, password:pass}, finishSetup);
    if (state?.unlocked) await refreshBalance();
    else if (setup === 'restore') first.focus();
  };

  node('w-unlock').onsubmit = async event => {
    event.preventDefault();
    const pass = node('w-unlock-pass').value;
    wipeFields();
    await operate('unlock', {password:pass}, openWallet);
    if (state?.unlocked) await refreshBalance();
  };

  node('w-lock').onclick = lockWallet;
  node('w-accounts').onchange = async event => {
    const index = Number(event.currentTarget.value);
    clearFlow();
    await operate('select', {index}, openWallet);
    if (currentAddress()) await refreshBalance();
  };
  node('w-add').onclick = async () => {
    clearFlow();
    await operate('add', {}, openWallet);
    if (currentAddress()) await refreshBalance();
  };
  node('w-refresh').onclick = refreshBalance;
  node('w-copy').onclick = () => operate('copy', {}, () => message('Address copied.'));
  node('w-history').onclick = () => {
    clearFlow();
    void operate('history');
  };
  node('w-mine').onclick = () => {
    const selected = currentAddress();
    if (!addressPattern.test(selected)) return;
    if (node('beneficiary').disabled) {
      message('The payout address is locked while the client is busy or mining. Stop mining before changing it.',true);
      return;
    }
    node('beneficiary').value = selected;
    document.querySelector('[data-view="mining"]').click();
  };

  node('w-prepare').onsubmit = event => {
    event.preventDefault();
    if (state?.pending || reconcilingSend) return;
    const to = node('w-to').value.trim();
    const amount = node('w-amount').value.trim();
    if (!addressPattern.test(to)) return message('Enter a RasterChain recipient address beginning with 0x.', true);
    if (!amountPattern.test(amount) || !/[1-9]/.test(amount)) return message('Enter a positive XRC amount with up to 18 decimal places.', true);
    const requestedAt = Date.now();
    void operate('review', {to, amount}, result => {
      const chain = String(result?.chainId).toLowerCase();
      if (!result?.id || !addressPattern.test(result.from) || !addressPattern.test(result.to) ||
        result.from.toLowerCase() !== currentAddress()?.toLowerCase() || result.to.toLowerCase() !== to.toLowerCase() ||
        !['45780', '0xb2d4'].includes(chain)) throw Error('The transfer review could not be verified.');
      const expires = Number.isSafeInteger(result.expires) ? result.expires : requestedAt + 120000;
      review = {...result,expires:Math.min(expires, Date.now()+120000)};
      const rows = [['From', review.from], ['Recipient', review.to], ['Amount', amountLabel(review.amount)],
        ['Maximum fee', amountLabel(review.fee)], ['Maximum total', amountLabel(review.total)],
        ['Nonce', review.nonce], ['Network', 'RasterChain Mainnet · 45780']];
      node('w-review').replaceChildren(...rows.map(([label, value]) => {
        const row = document.createElement('div');
        const key = document.createElement('dt');
        const item = document.createElement('dd');
        key.textContent = label;
        item.textContent = value;
        row.append(key, item);
        return row;
      }));
      clearInterval(reviewTimer);
      reviewTimer = setInterval(updateExpiry,1000);
      updateExpiry();
      paint();
    }).then(() => { if (review) node('w-send-pass').focus(); });
  };

  node('w-review-close').onclick = node('w-send-cancel').onclick = () => {
    if (!review || operating || locking || reconcilingSend) return;
    clearFlow();
    resetMessages();
    paint();
    node('w-to').focus();
  };

  node('w-send').onsubmit = async event => {
    event.preventDefault();
    updateExpiry();
    if (!review || state?.pending || reconcilingSend || operating) return;
    const pass = node('w-send-pass').value;
    const {id} = review;
    const at = surface;
    wipeFields();
    trackReceipt = true;
    reconcilingSend = true;
    await operate('send', {id, password:pass}, result => {
      if (!hashPattern.test(result?.hash)) throw Error('No transaction hash was returned. Check wallet state before retrying.');
      state = {...state, pending:result.hash};
      setHash(result.hash);
      clearFlow();
      message('Transaction submitted. Check its receipt for canonical inclusion.');
    });
    if (at === surface && review) {
      clearFlow();
      paint();
    }
    if (trackReceipt && latestHash) await refreshReceipt();
  };

  node('w-retry').onsubmit = async event => {
    event.preventDefault();
    if (checkingReceipt) { message('Checking receipt. Try again when it finishes.'); return; }
    if (operating || !state?.canRetry || !latestHash || state.pending !== latestHash) return;
    const password = node('w-retry-pass').value;
    wipeFields();
    reconcilingSend = true;
    await operate('retry', {password,hash:latestHash}, result => {
      if (result.hash !== latestHash) throw Error('Check the saved transaction before trying again.');
      message('Same transaction resubmitted. Check its receipt for inclusion.');
      trackReceipt = true;
    });
  };

  async function refreshReceipt(manual = false) {
    if (checkingReceipt || operating || !isVisible() || !state?.unlocked || !latestHash) return;
    const hash = latestHash;
    checkingReceipt = true;
    settled = false;
    node('w-status-close').hidden = true;
    node('w-receipt-refresh').disabled = true;
    if (manual) {
      trackReceipt = true;
      dismissed.delete('receipt');
      resetMessages();
    }
    try {
      const receipt = await call('receipt', {hash});
      if (hash !== latestHash || !isVisible() || !state?.unlocked) return;
      if (receipt.nextPending) {
        const updated = await call('state');
        if (hash !== latestHash || !isVisible() || !state?.unlocked) return;
        adopt(updated);
        recovered('receipt');
        clearBalance();
        if (state.pending) message('Check the next unresolved payment below. No transfer was sent automatically.');
        return;
      }
      if (receipt.status === 'pending') {
        receiptLabel = 'Awaiting receipt';
        if (!state.pending) await readState();
      }
      else if (receipt.status === 'replaced') {
        trackReceipt = false;
        ++stateVersion;
        state = {...state, pending:null, canRetry:false};
        receiptLabel = 'Nonce consumed · inclusion unknown. Check history.';
      } else if (receipt.status === 'confirmed' || receipt.status === 'reverted') {
        trackReceipt = false;
        settled = true;
        ++stateVersion;
        state = {...state, pending:null, canRetry:false};
        const count = receipt.confirmations;
        receiptLabel = `${receipt.status === 'confirmed' ? 'Included' : 'Reverted'} · ${count} ${String(count) === '1' ? 'confirmation' : 'confirmations'}`;
      } else throw Error('The node did not return a receipt status.');
      recovered('receipt');
      if (!trackReceipt) clearBalance();
      paint();
    } catch (error) {
      if (hash === latestHash && isVisible()) {
        receiptLabel = 'Receipt unavailable';
        paint();
        if (manual || /nonce|account history|recovery/i.test(error?.message || '')) displayError(error,'receipt');
      }
    } finally {
      checkingReceipt = false;
      paint();
    }
  }

  node('w-status-close').onclick = () => {
    if (!settled || !latestHash || state?.pending || operating || checkingReceipt || reconcilingSend) return;
    setHash(undefined);
    paint();
    node(review ? 'w-send-pass' : 'w-to').focus();
  };

  node('w-receipt-refresh').onclick = () => refreshReceipt(true);
  node('w-explorer').onclick = () => {
    if (hashPattern.test(latestHash)) {
      clearFlow();
      void operate('explorer', {hash:latestHash});
    }
  };

  function leaveWallet() {
    ++stateVersion;
    trackReceipt = false;
    abandonSetup();
    resetMessages();
    paint();
  }

  window.addEventListener('raster-view', event => {
    if (event.detail !== 'wallet') leaveWallet();
    else void readState().then(() => {
      if (isVisible() && state?.unlocked && state.pending) {
        trackReceipt = true;
        return refreshReceipt();
      }
    });
  });
  window.addEventListener('pagehide', leaveWallet);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) leaveWallet();
    else void readState();
  });
  window.raster.onLock?.(() => {
    leaveWallet();
    if (state) adopt({...state, unlocked:false, accounts:[], pending:null});
    void readState();
  });

  void readState();
  let lastCheck = 0;
  setInterval(async () => {
    await readState();
    if (trackReceipt && Date.now() - lastCheck > 12000) { lastCheck = Date.now(); await refreshReceipt(); }
  }, 2500);
})();
