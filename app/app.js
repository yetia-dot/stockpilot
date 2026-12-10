/* StockPilot Inventory - app shell.
 *
 * Sign-in, parts list with search, barcode / part-number scanning, parts
 * editing, selling, receiving, stock adjustments, and the offline outbox.
 * Reports live in reports.js and employee management in admin.js; both
 * register themselves in window.StockPilotModules and are handed a context
 * object by this file.
 *
 * Every permission referenced here is ALSO enforced by the database (RLS and
 * the RPCs in database/schema.sql). Hiding a button is a convenience, never
 * a security measure: an employee who crafts their own API call gets exactly
 * the same answer as the screen gives them.
 */
(() => {
  'use strict';

  const cfg = window.STOCKPILOT_CONFIG || {};
  const $ = (s, el = document) => el.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const F = window.SPFormat;                       // app/lib/format.js
  const normPart = F.normPart;
  const money = n => F.money(n == null || n === '' ? 0 : n, cfg.CURRENCY);
  const blankToNull = s => { s = String(s ?? '').trim(); return s === '' ? null : s; };

  const state = {
    session: null,
    profile: null,
    offlineOnly: false,      // opened without a live session (offline, saved data)
    offlineData: false,      // lists came from the device cache, not the server
    savedAt: null,
    products: [], barcodes: [],
    stock: new Map(),        // product_id -> {on_hand,is_oversold,is_low}
    costs: new Map(),        // product_id -> unit_cost (only for cost viewers, never cached)
    byId: new Map(), byNorm: new Map(), byBarcode: new Map(), codesBy: new Map(), hay: new Map(),
    view: 'products',
    query: '',
    outbox: [],              // records saved on this device, waiting for the server
    pend: new Map(),         // product_id -> quantity change from waiting records
    syncing: false, resync: false,
    employees: [],           // owner only: for the "employee" report filter
    needsPassword: false,    // arrived from an invitation or a reset link
    inviteFlow: false,       // true = invitation, false = password reset
    trade: { sale: freshTrade('sale'), receipt: freshTrade('receipt') }
  };

  let sb = null;

  // Mirrors public.has_perm() in the database, including the rule that the
  // owner implicitly holds every permission.
  const can = k => !!state.profile && state.profile.is_active &&
    (!!state.profile.is_owner || !!state.profile['can_' + k]);
  const isOwner = () => !!state.profile && state.profile.is_active && !!state.profile.is_owner;
  const isOnline = () => navigator.onLine;

  /* ---------- tiny IndexedDB key-value store (offline cache) ---------- */
  const store = {
    _p: null,
    open() {
      if (!this._p) {
        this._p = new Promise((res, rej) => {
          const r = indexedDB.open('stockpilot', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('kv');
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
      }
      return this._p;
    },
    async get(k) {
      try {
        const d = await this.open();
        return await new Promise((res, rej) => {
          const q = d.transaction('kv').objectStore('kv').get(k);
          q.onsuccess = () => res(q.result);
          q.onerror = () => rej(q.error);
        });
      } catch { return undefined; }
    },
    async set(k, v, strict) {
      try {
        const d = await this.open();
        await new Promise((res, rej) => {
          const t = d.transaction('kv', 'readwrite');
          t.objectStore('kv').put(v, k);
          t.oncomplete = res; t.onerror = () => rej(t.error);
          t.onabort = () => rej(t.error);
        });
      } catch (e) { if (strict) throw e; /* the catalog cache is best-effort */ }
    },
    async del(k) {
      try {
        const d = await this.open();
        await new Promise((res, rej) => {
          const t = d.transaction('kv', 'readwrite');
          t.objectStore('kv').delete(k);
          t.oncomplete = res; t.onerror = () => rej(t.error);
        });
      } catch { /* ignore */ }
    },
    async clear() {
      try {
        const d = await this.open();
        await new Promise((res, rej) => {
          const t = d.transaction('kv', 'readwrite');
          t.objectStore('kv').clear();
          t.oncomplete = res; t.onerror = () => rej(t.error);
        });
      } catch { /* ignore */ }
    }
  };

  /* ---------- small helpers ---------- */
  let toastTimer;
  function toast(msg, isErr) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = ''; }, isErr ? 6000 : 2500);
  }

  function friendly(e) {
    if (!e) return 'Something went wrong';
    const m = e.message || String(e);
    if (e.code === '23505') {
      if (/part_number/i.test(m)) return 'Another part already has this part number';
      return 'That code is already used by another part';
    }
    // Our own RPCs raise readable sentences ("You are not allowed to..."),
    // so pass those through instead of flattening them.
    if (e.code === '42501' || /row-level security/i.test(m)) {
      return /^(You |Only |That report )/.test(m) ? m : 'You do not have permission to do that';
    }
    if (e.hint === 'INSUFFICIENT_STOCK') return m;
    if (e.hint === 'ID_IN_USE') return 'That record was already sent by another account.';
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return 'No connection. Try again when you are online';
    return m;
  }

  const isAuthError = e => !!e && (e.code === 'PGRST301' || /JWT|not authenticated/i.test(e.message || ''));

  /* ---------- load a bundled library only when it is first needed ----------
   * zxing (scanner fallback) and xlsx (Excel export) are large and most
   * sessions never touch them. The service worker still pre-caches both, so
   * they are available offline once the device has been online once.
   */
  const scriptCache = new Map();
  function loadScript(src) {
    if (scriptCache.has(src)) return scriptCache.get(src);
    const pr = new Promise((res, rej) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = () => res(true);
      el.onerror = () => { scriptCache.delete(src); rej(new Error('Could not load ' + src)); };
      document.head.appendChild(el);
    });
    scriptCache.set(src, pr);
    return pr;
  }

  const dlg = () => $('#dlg');
  function showDlg() { const d = dlg(); if (!d.open) d.showModal(); }
  function closeDlg() { const d = dlg(); if (d.open) d.close(); }

  /* ---------- data loading ---------- */
  async function fetchAll(table, cols, orderCol, filter) {
    const out = [], size = 1000;
    for (let from = 0; ; from += size) {
      let q = sb.from(table).select(cols).order(orderCol).range(from, from + size - 1);
      if (filter) q = filter(q);
      const { data, error } = await q;
      if (error) throw error;
      out.push(...data);
      if (data.length < size) break;
    }
    return out;
  }

  function reindex() {
    state.byId = new Map(); state.byNorm = new Map(); state.byBarcode = new Map();
    state.codesBy = new Map(); state.hay = new Map();
    for (const p of state.products) { state.byId.set(p.id, p); state.byNorm.set(p.part_number_norm, p); }
    for (const b of state.barcodes) {
      state.byBarcode.set(b.barcode, b.product_id);
      if (!state.codesBy.has(b.product_id)) state.codesBy.set(b.product_id, []);
      state.codesBy.get(b.product_id).push(b.barcode);
    }
    for (const p of state.products) {
      const codes = state.codesBy.get(p.id) || [];
      state.hay.set(p.id, [p.part_number, p.name, p.brand, p.category, p.vehicle_fitment,
        p.shelf_location, ...codes].filter(Boolean).join(' ').toLowerCase());
    }
  }

  async function loadData() {
    state.costs = new Map();
    if (isOnline() && state.session) {
      try {
        const [products, barcodes, stock] = await Promise.all([
          fetchAll('products', '*', 'part_number', q => q.eq('is_active', true)),
          fetchAll('product_barcodes', 'barcode,product_id', 'barcode'),
          fetchAll('stock_levels', 'product_id,on_hand,is_oversold,is_low', 'product_id')
        ]);
        state.products = products;
        state.barcodes = barcodes;
        state.stock = new Map(stock.map(s => [s.product_id, s]));
        state.offlineData = false;
        state.savedAt = Date.now();
        await store.set('catalog', { products, barcodes, stock, savedAt: state.savedAt });
        reindex();
        if (can('view_costs')) {
          try {
            const rows = await fetchAll('product_costs', 'product_id,unit_cost', 'product_id');
            state.costs = new Map(rows.map(r => [r.product_id, Number(r.unit_cost)]));
          } catch { /* costs are optional and are never stored on the device */ }
        }
        // Only the owner can read other profiles (RLS), so only the owner
        // gets a populated "employee" filter in the reports screen.
        if (isOwner()) {
          try {
            const { data } = await sb.from('profiles').select('id,full_name,email').order('full_name');
            state.employees = (data || []).map(r => ({ id: r.id, name: r.full_name || r.email }));
          } catch { state.employees = []; }
        } else {
          state.employees = [];
        }
        return;
      } catch (e) {
        if (isAuthError(e)) { await forceSignOut('Your session expired. Please sign in again.'); return; }
        console.warn('Falling back to saved data:', e);
      }
    }
    const c = await store.get('catalog');
    if (c) {
      state.products = c.products; state.barcodes = c.barcodes;
      state.stock = new Map(c.stock.map(s => [s.product_id, s]));
      state.savedAt = c.savedAt;
    } else {
      state.products = []; state.barcodes = []; state.stock = new Map(); state.savedAt = null;
    }
    state.offlineData = true;
    reindex();
  }

  async function loadProfile() {
    if (isOnline() && state.session) {
      try {
        const { data, error } = await sb.from('profiles').select('*')
          .eq('id', state.session.user.id).maybeSingle();
        if (error) throw error;
        state.profile = data || null;
        if (data) await store.set('profile', data);
        return;
      } catch (e) {
        if (isAuthError(e)) { await forceSignOut('Your session expired. Please sign in again.'); return; }
      }
    }
    const cached = await store.get('profile');
    state.profile = (cached && (!state.session || cached.id === state.session.user.id)) ? cached : null;
  }

  /* ---------- sign in / out ---------- */
  async function forceSignOut(message) {
    try { await sb.auth.signOut(); } catch { /* ignore */ }
    await store.del('catalog'); await store.del('profile');   // unsent records are kept
    Object.assign(state, {
      session: null, profile: null, offlineOnly: false,
      products: [], barcodes: [], employees: [], needsPassword: false, lastVoucher: null
    });
    state.costs = new Map();
    // Reports and the employee list are held in module memory. Clear them:
    // a shared counter PC must not show the previous person's figures.
    for (const m of modules()) { try { if (m.reset) m.reset(); } catch { /* ignore */ } }
    reindex();
    renderLogin(message);
  }

  async function signOut() {
    const mine = () => state.outbox.filter(o => state.profile && o.userId === state.profile.id);
    if (mine().length && isOnline()) await syncOutbox(true);
    const left = mine();
    if (left.length) {
      if (!confirm(left.length + ' record(s) have NOT reached the server yet. Signing out will DELETE them. Sign out and delete them anyway?')) return;
      const ids = new Set(left.map(o => o.id));
      state.outbox = state.outbox.filter(o => !ids.has(o.id));
      await saveOutbox();
    } else if (!isOnline() && !confirm('You are offline. If you sign out now you cannot sign back in until you are online. Sign out anyway?')) return;
    await forceSignOut();
  }

  function renderLogin(message) {
    $('#app').innerHTML = `
      <div class="center"><form class="card" id="loginForm" novalidate>
        <h1>StockPilot</h1>
        <div class="muted">Sign in with your work email</div>
        <label for="email">Email</label>
        <input id="email" type="email" autocomplete="username" inputmode="email" required>
        <label for="password">Password</label>
        <input id="password" type="password" autocomplete="current-password" required>
        <button class="btn primary" id="loginBtn" type="submit">Sign in</button>
        <button class="link" id="forgotBtn" type="button">Forgot your password?</button>
        <div class="error" id="loginErr">${esc(message || '')}</div>
      </form></div>`;
    $('#forgotBtn').onclick = () => openForgot($('#email').value.trim());
    $('#loginForm').addEventListener('submit', async e => {
      e.preventDefault();
      const err = $('#loginErr'), btn = $('#loginBtn');
      const email = $('#email').value.trim(), password = $('#password').value;
      if (!email || !password) { err.textContent = 'Enter your email and password.'; return; }
      if (!isOnline()) { err.textContent = 'Signing in needs an internet connection.'; return; }
      btn.disabled = true; err.textContent = '';
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      btn.disabled = false;
      if (error) {
        err.textContent = /invalid login/i.test(error.message)
          ? 'Wrong email or password.' : friendly(error);
        return;
      }
      state.session = data.session;
      state.offlineOnly = false;
      await enterApp();
    });
  }

  // Ask Supabase to email a reset link. The link comes back to this app with
  // type=recovery in the URL, which boot() turns into the set-password screen.
  function openForgot(prefill) {
    dlg().innerHTML = `
      <form class="dlg-body" id="fgForm" novalidate>
        <h2>Reset your password</h2>
        <p class="muted">We email you a link. Open it on this device and choose a new password.</p>
        <label for="fgEmail">Your work email</label>
        <input id="fgEmail" type="email" inputmode="email" value="${esc(prefill || '')}" required>
        <div class="error" id="fgErr"></div>
        <div class="dlg-actions">
          <button class="btn primary" id="fgGo" type="submit">Send the link</button>
          <button class="btn" type="button" id="fgCancel">Cancel</button>
        </div>
      </form>`;
    showDlg();
    $('#fgCancel').onclick = closeDlg;
    $('#fgForm').addEventListener('submit', async e => {
      e.preventDefault();
      const email = $('#fgEmail').value.trim(), err = $('#fgErr'), btn = $('#fgGo');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { err.textContent = 'Enter a valid email address.'; return; }
      if (!isOnline()) { err.textContent = 'This needs an internet connection.'; return; }
      btn.disabled = true; err.textContent = '';
      const redirectTo = location.origin + location.pathname;
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo });
      btn.disabled = false;
      if (error) { err.textContent = friendly(error); return; }
      closeDlg();
      // Deliberately the same message whether or not the address exists, so
      // this cannot be used to find out who has an account.
      toast('If that address has an account, a reset link is on its way.');
    });
  }

  // Shown after an invitation or reset link. Supabase has already given this
  // device a session; the person now sets the password they will use from now
  // on. No temporary password is ever generated, emailed or displayed.
  function renderSetPassword(isInvite) {
    $('#app').innerHTML = `
      <div class="center"><form class="card" id="pwForm" novalidate>
        <h1>${isInvite ? 'Welcome to StockPilot' : 'Choose a new password'}</h1>
        <div class="muted">${isInvite
          ? 'Choose the password you will use to sign in.'
          : 'Enter a new password for your account.'}</div>
        <label for="pw1">New password</label>
        <input id="pw1" type="password" autocomplete="new-password" required>
        <label for="pw2">Type it again</label>
        <input id="pw2" type="password" autocomplete="new-password" required>
        <button class="btn primary" id="pwGo" type="submit">Save password</button>
        <div class="error" id="pwErr"></div>
      </form></div>`;
    $('#pwForm').addEventListener('submit', async e => {
      e.preventDefault();
      const a = $('#pw1').value, b = $('#pw2').value;
      const err = $('#pwErr'), btn = $('#pwGo');
      if (a.length < 8) { err.textContent = 'Use at least 8 characters.'; return; }
      if (a !== b) { err.textContent = 'The two passwords are different.'; return; }
      if (!isOnline()) { err.textContent = 'This needs an internet connection.'; return; }
      btn.disabled = true; err.textContent = '';
      const { error } = await sb.auth.updateUser({ password: a });
      if (error) { btn.disabled = false; err.textContent = friendly(error); return; }
      state.needsPassword = false;
      try { const { data } = await sb.auth.getSession(); if (data) state.session = data.session; } catch { /* ignore */ }
      toast('Password saved');
      await enterApp();
    });
  }

  function renderMessage(title, text, withRefresh) {
    $('#app').innerHTML = `
      <div class="center"><div class="card">
        <h1>${esc(title)}</h1>
        <p class="muted">${esc(text)}</p>
        ${withRefresh ? '<button class="btn primary" id="refreshBtn">Check again</button>' : ''}
        <button class="btn" id="outBtn">Sign out</button>
      </div></div>`;
    const r = $('#refreshBtn'); if (r) r.onclick = () => enterApp();
    $('#outBtn').onclick = signOut;
  }

  async function enterApp() {
    // An invited employee has a session but no password yet, so this must be
    // handled before the "waiting for approval" screen - otherwise they could
    // never set one.
    if (state.needsPassword && state.session) return renderSetPassword(state.inviteFlow);
    await loadProfile();
    if (!state.session && !state.offlineOnly) return;     // signed out by an auth error
    if (!state.profile) {
      return renderMessage('Account not found',
        'Your sign-in works but no employee profile was found. Ask a manager for help.', true);
    }
    if (!state.profile.is_active) {
      return renderMessage('Waiting for approval',
        'Your account is created but has not been activated yet. Ask a manager to activate it, then tap Check again.', true);
    }
    await loadData();
    if (!state.session && !state.offlineOnly) return;
    renderShell();
  }

  /* ---------- feature modules (reports.js, admin.js) ----------
   * Each registers itself on window.StockPilotModules and is given the
   * context object below. A module that throws must not take the whole app
   * down, so every call into one is guarded.
   */
  function modules() {
    const reg = window.StockPilotModules || {};
    return ['reports', 'admin'].map(k => reg[k]).filter(Boolean);
  }

  // The only surface the modules get. Nothing here grants access: `can` and
  // `isOwner` just mirror what the database will decide anyway.
  function ctx() {
    return {
      sb: sb,
      esc: esc, toast: toast, friendly: friendly,
      isOnline: isOnline, isOwner: isOwner, can: can,
      myId: () => (state.profile ? state.profile.id : null),
      profileName: () => (state.profile ? (state.profile.full_name || state.profile.email) : ''),
      allowedReports: () => (state.profile && state.profile.allowed_reports) || [],
      currency: () => cfg.CURRENCY || '',
      products: () => state.products,
      productById: id => state.byId.get(id) || null,
      findProduct: q => findLocal(q) || search(q)[0] || null,
      categories: () => Array.from(new Set(state.products.map(p => p.category).filter(Boolean))).sort(),
      employees: () => state.employees,
      setEmployees: list => { state.employees = list || []; },
      dialog: html => { dlg().innerHTML = html; showDlg(); },
      closeDialog: closeDlg,
      loadScript: loadScript
    };
  }

  /* ---------- shell and views ---------- */
  function renderShell() {
    const tabs = [['products', 'Parts'], ['scan', 'Scan']];
    if (can('record_sales')) tabs.push(['sell', 'Sell']);
    if (can('receive_stock')) tabs.push(['receive', 'Receive']);
    for (const m of modules()) {
      try { if (m.available(ctx())) tabs.push([m.id, m.label]); } catch { /* skip a broken module */ }
    }
    if (!tabs.some(t => t[0] === state.view)) state.view = 'products';
    $('#app').innerHTML = `
      <div class="shell">
        <header class="top">
          <div class="brand">StockPilot<div class="muted" style="font-size:12px;font-weight:400">${esc(state.profile.full_name || state.profile.email)}</div></div>
          <button class="link queue hidden" id="queueBtn"></button>
          <span id="status" class="status"></span>
          <button class="link" id="signout">Sign out</button>
        </header>
        <main id="main"></main>
        <nav class="tabs">
          ${tabs.map(t => `<button data-view="${t[0]}">${t[1]}</button>`).join('')}
        </nav>
      </div>`;
    $('#signout').onclick = signOut;
    $('#queueBtn').onclick = openOutbox;
    document.querySelectorAll('.tabs button').forEach(b => {
      b.onclick = () => { state.view = b.dataset.view; renderView(); };
    });
    updateStatus();
    updateQueueChip();
    renderView();
    syncOutbox();
  }

  function updateStatus() {
    const s = $('#status'); if (!s) return;
    const off = !isOnline() || state.offlineData;
    s.textContent = off ? 'Offline' : 'Online';
    s.className = 'status' + (off ? ' off' : '');
  }

  function renderView() {
    if (!$('#main')) return;
    document.querySelectorAll('.tabs button').forEach(b =>
      b.classList.toggle('active', b.dataset.view === state.view));
    const mod = modules().find(m => m.id === state.view);
    if (mod) {
      try { return mod.render($('#main'), ctx()); }
      catch (e) {
        $('#main').innerHTML = `<div class="error">This screen could not open: ${esc(friendly(e))}</div>`;
        return;
      }
    }
    if (state.view === 'scan') renderScanView();
    else if (state.view === 'sell') renderTrade('sale');
    else if (state.view === 'receive') renderTrade('receipt');
    else renderProductsView();
  }

  /* ----- parts list ----- */
  function filtered() { return search(state.query); }

  function search(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return state.products;
    const tokens = q.split(/\s+/);
    const nq = normPart(q);
    return state.products.filter(p => {
      const h = state.hay.get(p.id) || '';
      return tokens.every(t => h.includes(t)) || (nq.length >= 3 && p.part_number_norm.includes(nq));
    });
  }

  function renderProductsView() {
    const when = state.savedAt ? new Date(state.savedAt).toLocaleString() : 'never';
    $('#main').innerHTML = `
      ${state.offlineData ? `<div class="banner">Showing parts saved on this device (${esc(when)}). Stock numbers may be out of date.</div>` : ''}
      <div class="toolbar">
        <input id="q" type="search" placeholder="Search part number, name, brand, car, barcode" value="${esc(state.query)}" autocomplete="off">
        <button class="btn" id="refresh" title="Refresh">&#8635;</button>
        ${can('edit_products') ? '<button class="btn primary" id="newPart">+ New</button>' : ''}
      </div>
      <div class="list" id="list"></div>`;
    $('#q').addEventListener('input', e => { state.query = e.target.value; renderList(); });
    $('#refresh').onclick = async () => {
      if (!isOnline()) return toast('You are offline', true);
      await loadData(); updateStatus(); renderView(); toast('Updated');
    };
    const np = $('#newPart'); if (np) np.onclick = () => openProduct(null);
    renderList();
  }

  function renderList() {
    const list = $('#list'); if (!list) return;
    const all = filtered();
    if (!all.length) {
      list.innerHTML = `<div class="empty">${state.products.length ? 'No parts match your search.' : 'No parts yet.'}</div>`;
      return;
    }
    const LIMIT = 100;
    const shown = all.slice(0, LIMIT);
    list.innerHTML = shown.map(p => {
      const qi = qtyInfo(p);
      const cls = qi.cls;
      return `<button class="row" data-id="${esc(p.id)}">
        <div><span class="pn">${esc(p.part_number)}</span> <span class="muted">${esc(p.brand || '')}</span>
          <div>${esc(p.name)}</div></div>
        <div class="right"><span class="badge ${cls}">${esc(qi.qty)}</span>
          <div class="muted">${money(p.sell_price)}</div></div>
      </button>`;
    }).join('') + (all.length > LIMIT
      ? `<div class="empty">Showing the first ${LIMIT} of ${all.length}. Type more to narrow down.</div>` : '');
    list.querySelectorAll('.row').forEach(r => {
      r.onclick = () => openProduct(state.byId.get(r.dataset.id));
    });
  }

  /* ----- scan tab ----- */
  function renderScanView() {
    $('#main').innerHTML = `
      ${state.offlineData ? '<div class="banner">Offline: matching against parts saved on this device.</div>' : ''}
      <button class="btn primary big" id="scanBtn">Scan a part</button>
      <label for="manual">Or type a part number / barcode</label>
      <div class="inline">
        <input id="manual" placeholder="e.g. 04152-YZZA1" autocomplete="off">
        <button class="btn" id="manualGo">Find</button>
      </div>`;
    $('#scanBtn').onclick = async () => {
      const code = await scanOnce('Scan a part');
      if (code) handleCode(code);
    };
    const go = () => { const v = $('#manual').value.trim(); if (v) handleCode(v); };
    $('#manualGo').onclick = go;
    $('#manual').addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  }

  function findLocal(code) {
    const c = String(code || '').trim();
    if (!c) return null;
    const pid = state.byBarcode.get(c);
    if (pid) return state.byId.get(pid) || null;
    const n = normPart(c);
    return n ? (state.byNorm.get(n) || null) : null;
  }

  function handleCode(code) {
    const p = findLocal(code);
    if (p) return openProduct(p);
    const canNew = can('edit_products') && isOnline();
    dlg().innerHTML = `<div class="dlg-body">
      <h2>No match</h2>
      <p>No part matches <b>${esc(code)}</b>.</p>
      ${!can('edit_products') ? '<p class="muted">Ask someone who can edit products to register it.</p>' : ''}
      ${can('edit_products') && !isOnline() ? '<p class="muted">Registering new parts needs a connection for now.</p>' : ''}
      <div class="dlg-actions">
        ${canNew ? '<button class="btn primary" id="regNew">Register new part</button>' : ''}
        <button class="btn" id="closeD">Close</button>
      </div></div>`;
    showDlg();
    $('#closeD').onclick = closeDlg;
    const r = $('#regNew'); if (r) r.onclick = () => openProduct(null, code);
  }

  /* ----- product dialog ----- */
  function openProduct(p, prefillCode) {
    const isNew = !p;
    const canEdit = can('edit_products') && isOnline();
    const canCost = can('view_costs') && isOnline();
    const dis = canEdit ? '' : 'disabled';
    const original = p ? (state.codesBy.get(p.id) || []).slice() : [];
    let codes = original.slice();
    if (prefillCode && !codes.includes(prefillCode)) codes.push(prefillCode);
    const s = p ? qtyInfo(p) : null;
    const cost = p && state.costs.has(p.id) ? state.costs.get(p.id) : '';
    const v = (k, d = '') => esc(p && p[k] != null ? p[k] : d);

    dlg().innerHTML = `
      <form class="dlg-body" id="pform" novalidate>
        <h2>${isNew ? 'New part' : esc(p.part_number)}</h2>
        ${s ? `<div class="muted">On hand: <span class="badge ${s.cls}">${esc(s.qty)}</span>
          ${s.pend ? ` (includes ${esc(s.pend > 0 ? '+' : '')}${esc(s.pend)} not yet sent)` : ''}
          ${s.qty < 0 ? ' Stock is negative: more was sold than recorded. A manager should check and adjust.' : ''}</div>` : ''}
        ${can('edit_products') && !isOnline() ? '<div class="banner" style="margin-top:10px">Editing needs a connection for now.</div>' : ''}
        <label>Part number</label>
        <input name="part_number" value="${v('part_number')}" ${dis} autocomplete="off">
        <label>Name</label>
        <input name="name" value="${v('name')}" ${dis} autocomplete="off">
        <div class="grid2">
          <div><label>Brand</label><input name="brand" value="${v('brand')}" ${dis}></div>
          <div><label>Category</label><input name="category" value="${v('category')}" ${dis}></div>
        </div>
        <label>Fits vehicles</label>
        <input name="vehicle_fitment" value="${v('vehicle_fitment')}" ${dis} placeholder="e.g. Toyota Corolla 2008-2013">
        <div class="grid2">
          <div><label>Shelf location</label><input name="shelf_location" value="${v('shelf_location')}" ${dis}></div>
          <div><label>Low-stock level</label><input name="min_stock" type="number" min="0" step="1" inputmode="numeric" value="${v('min_stock', 0)}" ${dis}></div>
        </div>
        <div class="grid2">
          <div><label>Selling price (${esc(cfg.CURRENCY || '')})</label><input name="sell_price" type="number" min="0" step="0.01" inputmode="decimal" value="${v('sell_price', 0)}" ${dis}></div>
          ${canCost ? `<div><label>Cost price</label><input name="unit_cost" type="number" min="0" step="0.01" inputmode="decimal" value="${esc(cost)}" ${can('edit_products') ? '' : 'disabled'}></div>` : '<div></div>'}
        </div>
        <label>Barcodes</label>
        <div class="chips" id="chips"></div>
        ${canEdit ? `<div class="inline">
          <input id="codeIn" placeholder="Type or scan a barcode" autocomplete="off">
          <button type="button" class="btn" id="codeAdd">Add</button>
          <button type="button" class="btn" id="codeScan">Scan</button></div>` : ''}
        ${can('edit_products') && !isNew ? `<label>Adjust stock (stock count, damage, fixing a negative)</label>
        <div class="inline">
          <input id="adjDelta" type="number" step="1" inputmode="numeric" placeholder="+3 or -2" style="max-width:110px">
          <input id="adjReason" placeholder="Reason (required)" autocomplete="off">
          <button type="button" class="btn" id="adjBtn">Apply</button>
        </div>` : ''}
        ${!isNew ? `<div class="dlg-actions" style="margin-top:6px">
          <button class="btn" type="button" id="histBtn">Show stock history</button></div>
        <div id="histOut"></div>` : ''}
        <div class="error" id="perr"></div>
        <div class="dlg-actions">
          ${canEdit ? `<button class="btn primary" id="saveBtn" type="submit">${isNew ? 'Add part' : 'Save'}</button>` : ''}
          <button class="btn" type="button" id="closeBtn">Close</button>
          ${canEdit && !isNew ? '<button class="btn danger" type="button" id="archiveBtn">Archive</button>' : ''}
        </div>
      </form>`;
    showDlg();

    const renderChips = () => {
      $('#chips').innerHTML = codes.length
        ? codes.map(c => `<span class="chip">${esc(c)}${canEdit ? ` <button type="button" data-c="${esc(c)}" aria-label="Remove">&times;</button>` : ''}</span>`).join('')
        : '<span class="muted">None yet</span>';
      $('#chips').querySelectorAll('button[data-c]').forEach(b => {
        b.onclick = () => { codes = codes.filter(x => x !== b.dataset.c); renderChips(); };
      });
    };
    const addCode = c => {
      c = String(c || '').trim();
      if (!c) return;
      const owner = state.byBarcode.get(c);
      if (owner && (!p || owner !== p.id)) {
        const other = state.byId.get(owner);
        $('#perr').textContent = `That barcode already belongs to ${other ? other.part_number : 'another part'}.`;
        return;
      }
      $('#perr').textContent = '';
      if (!codes.includes(c)) codes.push(c);
      renderChips();
    };
    renderChips();

    $('#closeBtn').onclick = closeDlg;

    const histBtn = $('#histBtn');
    if (histBtn) histBtn.onclick = async () => {
      const out = $('#histOut');
      if (!isOnline()) {
        out.innerHTML = '<div class="banner">Stock history needs a connection.</div>';
        return;
      }
      histBtn.disabled = true;
      out.innerHTML = '<div class="empty">Loading...</div>';
      const { data, error } = await sb.rpc('product_ledger', { p_product_id: p.id, p_limit: 100 });
      histBtn.disabled = false;
      if (error) { out.innerHTML = `<div class="error">${esc(friendly(error))}</div>`; return; }
      if (!data || !data.length) { out.innerHTML = '<div class="empty">No stock movements yet.</div>'; return; }
      // running_total is the balance immediately after each movement.
      out.innerHTML = `<div class="tablewrap"><table class="rep">
        <thead><tr><th>When</th><th>Type</th><th class="r">Change</th><th class="r">After</th>
          <th>Who</th><th>Reason</th></tr></thead>
        <tbody>${data.map(r => `<tr>
          <td>${esc(F.fmtDateTime(r.occurred_at))}</td>
          <td>${esc(r.movement_type)}</td>
          <td class="r">${esc((Number(r.quantity) > 0 ? '+' : '') + r.quantity)}</td>
          <td class="r">${esc(r.running_total)}</td>
          <td>${esc(r.employee || '')}</td>
          <td>${esc(r.reason || '')}</td></tr>`).join('')}</tbody>
      </table></div>`;
    };

    const adjBtn = $('#adjBtn');
    if (adjBtn) adjBtn.onclick = async () => {
      const delta = parseInt($('#adjDelta').value, 10), reason = $('#adjReason').value.trim();
      const err = $('#perr');
      if (!Number.isInteger(delta) || delta === 0) { err.textContent = 'Enter how many to add (+) or remove (-).'; return; }
      if (!reason) { err.textContent = 'Enter a reason.'; return; }
      // The database refuses to let stock go below zero, so say so here
      // rather than queueing a record that is certain to be rejected.
      const have = qtyInfo(p).qty;
      if (delta < 0 && have + delta < 0) {
        err.textContent = `Only ${have} in stock, so you cannot remove ${Math.abs(delta)}.`;
        return;
      }
      try { await enqueue(newOp('adjust', { product_id: p.id, delta, reason })); }
      catch (e) { err.textContent = e.message; return; }
      closeDlg(); softRefresh();
      toast(isOnline() ? 'Adjustment recorded' : 'Saved on this device. It will be sent when you are online.');
      syncOutbox();
    };
    if (canEdit) {
      $('#codeAdd').onclick = () => { addCode($('#codeIn').value); $('#codeIn').value = ''; };
      $('#codeIn').addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); addCode($('#codeIn').value); $('#codeIn').value = ''; }
      });
      $('#codeScan').onclick = async () => {
        const c = await scanOnce('Scan barcode to attach');
        if (c) addCode(c);
      };
      const ab = $('#archiveBtn');
      if (ab) ab.onclick = async () => {
        if (!confirm('Archive this part? It will disappear from the list. Its sales history is kept.')) return;
        const { error } = await sb.from('products').update({ is_active: false }).eq('id', p.id);
        if (error) { $('#perr').textContent = friendly(error); return; }
        await loadData(); renderView(); closeDlg(); toast('Archived');
      };
      $('#pform').addEventListener('submit', async e => {
        e.preventDefault();
        const f = new FormData($('#pform'));
        const err = $('#perr'), btn = $('#saveBtn');
        const row = {
          part_number: String(f.get('part_number') || '').trim(),
          name: String(f.get('name') || '').trim(),
          brand: blankToNull(f.get('brand')),
          category: blankToNull(f.get('category')),
          vehicle_fitment: blankToNull(f.get('vehicle_fitment')),
          shelf_location: blankToNull(f.get('shelf_location')),
          sell_price: Number(f.get('sell_price') || 0),
          min_stock: parseInt(f.get('min_stock') || '0', 10)
        };
        if (!row.part_number) { err.textContent = 'Enter the part number.'; return; }
        if (!row.name) { err.textContent = 'Enter the part name.'; return; }
        if (!(row.sell_price >= 0)) { err.textContent = 'Selling price cannot be negative.'; return; }
        if (!Number.isInteger(row.min_stock) || row.min_stock < 0) { err.textContent = 'Low-stock level must be 0 or more.'; return; }
        const costRaw = f.has('unit_cost') ? String(f.get('unit_cost')).trim() : '';
        if (costRaw !== '' && !(Number(costRaw) >= 0)) { err.textContent = 'Cost price cannot be negative.'; return; }

        btn.disabled = true; err.textContent = '';
        const problems = [];
        try {
          const id = p ? p.id : crypto.randomUUID();
          if (isNew) {
            const { error } = await sb.from('products').insert({ id, ...row });
            if (error) throw error;
          } else {
            const { error } = await sb.from('products').update(row).eq('id', id);
            if (error) throw error;
          }
          const toRemove = original.filter(c => !codes.includes(c));
          const toAdd = codes.filter(c => !original.includes(c));
          if (toRemove.length) {
            const { error } = await sb.from('product_barcodes').delete()
              .eq('product_id', id).in('barcode', toRemove);
            if (error) problems.push('Could not remove a barcode: ' + friendly(error));
          }
          for (const c of toAdd) {
            const { error } = await sb.from('product_barcodes').insert({ barcode: c, product_id: id });
            if (error) problems.push(`Barcode ${c}: ${friendly(error)}`);
          }
          if (costRaw !== '' && Number(costRaw) !== cost) {
            const { error } = await sb.from('product_costs')
              .upsert({ product_id: id, unit_cost: Number(costRaw), updated_at: new Date().toISOString() },
                { onConflict: 'product_id' });
            if (error) problems.push('Cost not saved: ' + friendly(error));
          }
        } catch (ex) {
          btn.disabled = false;
          err.textContent = friendly(ex);
          return;
        }
        await loadData(); renderView(); closeDlg();
        if (problems.length) toast('Saved, but: ' + problems.join(' | '), true); else toast('Saved');
      });
    }
  }

  /* ---------- camera scanner ---------- */
  function scanOnce(title) {
    const d = $('#scanDlg');
    d.innerHTML = `<div class="dlg-body">
      <h2>${esc(title || 'Scan barcode')}</h2>
      <video id="scanVideo" playsinline muted></video>
      <p class="muted" id="scanMsg">Starting camera...</p>
      <div class="inline">
        <input id="scanManual" placeholder="Or type the code" autocomplete="off">
        <button type="button" class="btn" id="scanGo">OK</button>
      </div>
      <div class="dlg-actions"><button type="button" class="btn" id="scanCancel">Cancel</button></div>
    </div>`;
    if (!d.open) d.showModal();
    const video = $('#scanVideo'), msg = $('#scanMsg');

    return new Promise(resolve => {
      let done = false, stream = null, reader = null;
      const finish = value => {
        if (done) return;
        done = true;
        try { if (stream) stream.getTracks().forEach(t => t.stop()); } catch { /* ignore */ }
        try { if (reader) reader.reset(); } catch { /* ignore */ }
        if (d.open) d.close();
        resolve(value || null);
      };
      $('#scanCancel').onclick = () => finish(null);
      d.oncancel = () => finish(null);
      d.onclose = () => finish(null);
      const manual = () => { const v = $('#scanManual').value.trim(); if (v) finish(v); };
      $('#scanGo').onclick = manual;
      $('#scanManual').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); manual(); } });

      (async () => {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          msg.textContent = 'The camera needs a secure (https) connection. You can type the code instead.';
          return;
        }
        try {
          if ('BarcodeDetector' in window) {
            stream = await navigator.mediaDevices.getUserMedia(
              { video: { facingMode: { ideal: 'environment' } }, audio: false });
            video.srcObject = stream;
            await video.play();
            msg.textContent = 'Point the camera at the barcode';
            const detector = new window.BarcodeDetector();
            const loop = async () => {
              if (done) return;
              try {
                const found = await detector.detect(video);
                if (found.length && found[0].rawValue) return finish(found[0].rawValue);
              } catch { /* keep trying */ }
              setTimeout(loop, 150);
            };
            loop();
          } else {
            if (!window.ZXing) {
              msg.textContent = 'Starting the scanner...';
              try { await loadScript('vendor/zxing.min.js'); }
              catch {
                msg.textContent = 'The scanner could not start on this device. You can type the code instead.';
                return;
              }
            }
            if (done) return;
            reader = new window.ZXing.BrowserMultiFormatReader();
            msg.textContent = 'Point the camera at the barcode';
            reader.decodeFromVideoDevice(null, video, result => {
              if (result) finish(result.getText());
            }).catch(ex => { msg.textContent = cameraMessage(ex); });
          }
        } catch (ex) {
          msg.textContent = cameraMessage(ex);
        }
      })();
    });
  }

  function cameraMessage(ex) {
    const n = ex && ex.name;
    if (n === 'NotAllowedError') return 'Camera permission was denied. Allow the camera in your browser settings, or type the code instead.';
    if (n === 'NotFoundError') return 'No camera found. You can type the code instead.';
    return 'Could not start the camera. You can type the code instead.';
  }

  /* ---------- outbox: records saved on this device, waiting for the server ---------- */
  // Every sale / receipt / stock adjustment is written to the device FIRST, with
  // IDs generated here. Sending is then retried until the server confirms. The
  // server treats a repeated ID as "already done", so retries never double-count.
/* ---------- Cash sales voucher (A4 print) ---------- */
  // Print-only: the server and the outbox payload are untouched. Set your
  // details with SHOP_INFO in config.js (window.STOCKPILOT_CONFIG.SHOP_INFO).
  const SHOP_INFO = Object.assign(
    { name: 'YOUR COMPANY NAME', tin: '0000000000', tel: '', store: 'Main', unit: 'PCS', watermark: true },
    cfg.SHOP_INFO);
  const n2 = v => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const p2 = n => (n < 10 ? '0' : '') + n;

  function numWords(n) {
    const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
      'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
    const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
    const h = x => (x >= 100 ? a[Math.floor(x / 100)] + ' Hundred' + (x % 100 ? ' ' : '') : '') +
      (x % 100 < 20 ? a[x % 100] : b[Math.floor((x % 100) / 10)] + (x % 10 ? ' ' + a[x % 10] : ''));
    if (!n) return 'Zero';
    const out = [];
    [[1e9, 'Billion'], [1e6, 'Million'], [1e3, 'Thousand'], [1, '']].forEach(([d, w]) => {
      const q = Math.floor(n / d); n %= d;
      if (q) out.push((h(q) + ' ' + w).trim());
    });
    return out.join(' ');
  }

  // Per-device running number: CSV-00001-26. Use op.id instead if you need it unique across devices.
  function nextVoucherNo(fallback) {
    try {
      const k = 'stockpilot_voucher_seq', n = (Number(localStorage.getItem(k)) || 0) + 1;
      localStorage.setItem(k, String(n));
      return 'CSV-' + String(n).padStart(5, '0') + '-' + String(new Date().getFullYear()).slice(2);
    } catch { return 'CSV-' + String(fallback).slice(0, 8).toUpperCase(); }
  }

  function buildVoucher(t, items, op) {
    const lines = items.map(i => {
      const p = state.byId.get(i.product_id) || {};
      return { code: p.part_number || '', name: p.name || '', qty: i.quantity, price: i.unit_price,
        total: Math.round(i.quantity * i.unit_price * 100) / 100 };
    });
    const sub = Math.round(lines.reduce((a, l) => a + l.total * 100, 0)) / 100;
    const vat = t.vat ? Math.round(sub * 15) / 100 : 0;
    return { no: nextVoucherNo(op.id), at: new Date(op.occurredAt), by: op.userName, lines, sub, vat,
      grand: Math.round((sub + vat) * 100) / 100, to: t.customer, tin: t.tin, address: t.address,
      ref: t.ref, job: t.job, store: t.store || SHOP_INFO.store };
  }

  function printVoucher() {
    const v = state.lastVoucher;
    if (!v) return toast('No sale to print yet', true);
    const d = v.at, ymd = `${p2(d.getDate())}-${p2(d.getMonth() + 1)}-${d.getFullYear()}`;
    const cents = Math.round(v.grand * 100);
    const words = `${numWords(Math.floor(cents / 100))} birr and ${numWords(cents % 100)} Cents Only`;
    const row = (k, val) => `<div><span>${k}</span>: ${esc(val)}</div>`;
    $('#print-voucher').innerHTML = `<div class="pv-page">
      ${SHOP_INFO.watermark ? '<div class="pv-wm">Attachment</div>' : ''}
      <div class="pv-head">
        <div><b>${esc(SHOP_INFO.name)}</b><br>TIN : ${esc(SHOP_INFO.tin)}</div>
        <div class="pv-title">Cash sales voucher
          <div class="pv-box"><b>${esc(SHOP_INFO.name)}</b><br>Tel: ${esc(SHOP_INFO.tel)}</div></div>
      </div>
      <div class="pv-meta">
        <div class="pv-box">${row('To', v.to)}${row('TIN No', v.tin)}${row('Address', v.address)}${row('Ref.', v.ref)}</div>
        <div class="pv-box">${row('Voucher No', v.no)}${row('Date', ymd + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()))}${row('Job', v.job)}${row('Store', v.store)}</div>
      </div>
      <table class="pv-items"><thead><tr><th>SN</th><th>Code</th><th>Description</th><th>Qty</th><th>Unit</th><th>Unit Amount</th><th>Total</th></tr></thead>
        <tbody>${v.lines.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.code)}</td><td>${esc(l.name)}</td>
          <td class="r">${n2(l.qty)}</td><td>${esc(SHOP_INFO.unit)}</td><td class="r">${n2(l.price)}</td><td class="r">${n2(l.total)}</td></tr>`).join('')}</tbody></table>
      <div class="pv-sum">
        <div><div>Payment Method: Cash (${n2(v.grand)})</div><div>${esc(words)}</div></div>
        <table class="pv-tot"><tr><td>Sub Total</td><td class="r">${n2(v.sub)}</td></tr>
          <tr><td>VAT (15%)</td><td class="r">${n2(v.vat)}</td></tr>
          <tr><td><b>Grand Total</b></td><td class="r"><b>${n2(v.grand)}</b></td></tr></table>
      </div>
      <div class="pv-sign">By ${esc(v.by)} On ${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}
        <div><span>Prepare</span><span>Void</span></div></div>
      <div class="pv-foot">INVALID WITHOUT FISCAL OR REFUND RECEIPT ATTACHED<br>Page 1</div>
    </div>`;
    window.print();
  }
  function freshTrade(kind) {
    return kind === 'sale'
      ? { lines: [], customer: '', note: '', tin: '', address: '', ref: '', job: '', store: '', vat: false, printAfter: true }
      : { lines: [], supplier: '', reference: '', note: '' };
  }

  function deviceId() {
    try {
      let d = localStorage.getItem('stockpilot_device');
      if (!d) { d = 'dev-' + crypto.randomUUID().slice(0, 8); localStorage.setItem('stockpilot_device', d); }
      return d;
    } catch { return 'unknown'; }
  }

  function recomputePending() {
    const m = new Map();
    const add = (pid, n) => m.set(pid, (m.get(pid) || 0) + n);
    for (const op of state.outbox) {
      if (op.status !== 'pending') continue;
      if (op.type === 'sale') op.payload.items.forEach(i => add(i.product_id, -i.quantity));
      else if (op.type === 'receipt') op.payload.items.forEach(i => add(i.product_id, i.quantity));
      else if (op.type === 'adjust') add(op.payload.product_id, op.payload.delta);
    }
    state.pend = m;
  }

  // Quantity shown to staff = last known server quantity + records not yet sent.
  function qtyInfo(p) {
    const s = state.stock.get(p.id);
    const server = s ? Number(s.on_hand) || 0 : 0;
    const pend = state.pend.get(p.id) || 0;
    const qty = server + pend;
    const cls = qty < 0 ? 'bad' : (qty <= (p.min_stock || 0) ? 'warn' : '');
    return { qty, pend, cls };
  }

  function newOp(type, payload) {
    return {
      id: crypto.randomUUID(), type,
      userId: state.profile.id,
      userName: state.profile.full_name || state.profile.email,
      occurredAt: new Date().toISOString(),
      status: 'pending', error: null, payload
    };
  }

  async function enqueue(op) {
    state.outbox.push(op);
    try { await store.set('outbox', state.outbox, true); }
    catch {
      state.outbox.pop();
      throw new Error('Could not save on this device. Free some storage and try again.');
    }
    recomputePending();
    updateQueueChip();
  }

  async function saveOutbox() {
    try { await store.set('outbox', state.outbox, true); } catch { /* retried on the next change */ }
    recomputePending();
    updateQueueChip();
  }

  async function sendOp(op) {
    const p = op.payload;
    try {
      if (op.type === 'sale') {
        return await sb.rpc('record_sale', {
          p_sale_id: op.id, p_occurred_at: op.occurredAt, p_items: p.items,
          p_customer: p.customer, p_note: p.note, p_device_id: deviceId()
        });
      }
      if (op.type === 'receipt') {
        return await sb.rpc('receive_stock', {
          p_receipt_id: op.id, p_occurred_at: op.occurredAt, p_items: p.items,
          p_supplier: p.supplier, p_reference: p.reference, p_note: p.note, p_device_id: deviceId()
        });
      }
      return await sb.rpc('adjust_stock', {
        p_movement_id: op.id, p_product_id: p.product_id, p_delta: p.delta,
        p_reason: p.reason, p_device_id: deviceId(),
        p_occurred_at: op.occurredAt      // when it happened, not when it synced
      });
    } catch (e) {
      return { error: { message: String(e && e.message || e) }, status: 0 };
    }
  }

  // 'transient' = try again later, 'auth' = sign in again, 'permanent' = needs a human.
  function classify(res) {
    const e = res.error || {}, st = res.status || 0;
    if (isAuthError(e) || st === 401) return 'auth';
    if (!isOnline() || st === 0 || st >= 500 || st === 429 || st === 408 ||
        /Failed to fetch|NetworkError|Load failed|timeout/i.test(e.message || '')) return 'transient';
    return 'permanent';
  }

  // Sends waiting records in order. Returns how many were confirmed by the server.
  async function syncOutbox(manual) {
    if (state.syncing) { state.resync = true; return 0; }
    if (!isOnline() || !state.session || !state.profile) {
      if (manual) toast('You are offline. Records are safe on this device.', true);
      return 0;
    }
    const uid = state.session.user.id;
    state.syncing = true; updateQueueChip();
    let synced = 0, stop = false;
    try {
      do {
        state.resync = false;
        for (const op of state.outbox.slice()) {
          if (op.status !== 'pending' || op.userId !== uid) continue;
          const res = await sendOp(op);
          if (!res.error) {
            state.outbox = state.outbox.filter(o => o.id !== op.id);
            synced++;
            await saveOutbox();
            continue;
          }
          const kind = classify(res);
          if (kind === 'auth') { toast('Please sign in again to send waiting records.', true); stop = true; break; }
          if (kind === 'transient') { stop = true; break; }
          op.status = 'failed';
          op.error = friendly(res.error);
          op.hint = (res.error && res.error.hint) || null;
          await saveOutbox();
        }
      } while (state.resync && !stop);
    } finally {
      state.syncing = false;
    }
    if (synced) { await loadData(); toast(synced === 1 ? '1 record sent' : synced + ' records sent'); }
    softRefresh();
    return synced;
  }

  function softRefresh() {
    updateStatus(); updateQueueChip();
    if (state.view === 'products' && $('#list')) renderList();
    else if (state.view === 'sell') renderTradeLines('sale');
    else if (state.view === 'receive') renderTradeLines('receipt');
  }

  function updateQueueChip() {
    const b = $('#queueBtn'); if (!b) return;
    const failed = state.outbox.filter(o => o.status === 'failed').length;
    const pending = state.outbox.length - failed;
    if (!failed && !pending) { b.classList.add('hidden'); return; }
    b.classList.remove('hidden');
    b.textContent = failed ? '\u26A0 ' + failed + ' need attention'
      : (state.syncing ? 'Sending...' : pending + ' waiting to send');
    b.classList.toggle('alert', !!failed);
  }

  function opSummary(o) {
    const p = o.payload;
    if (o.type === 'sale') {
      const n = p.items.reduce((a, i) => a + i.quantity, 0);
      const tot = p.items.reduce((a, i) => a + i.quantity * i.unit_price, 0);
      return `Sale: ${n} item(s), ${money(tot)}`;
    }
    if (o.type === 'receipt') return `Stock received: ${p.items.reduce((a, i) => a + i.quantity, 0)} item(s)`;
    return `Stock adjustment ${p.delta > 0 ? '+' : ''}${p.delta}: ${p.reason}`;
  }

  function openOutbox() {
    const me = state.profile ? state.profile.id : null;
    const rows = state.outbox.map(o => {
      const mine = o.userId === me;
      const advice = o.hint === 'INSUFFICIENT_STOCK'
        ? '<div class="muted">To send this: receive the stock, or ask someone who can edit parts '
          + 'to add it with a stock adjustment. Then tap Retry. If the sale never actually '
          + 'happened, Discard it.</div>'
        : (o.hint === 'ID_IN_USE' ? '<div class="muted">Another account already sent this record. '
          + 'It is safe to Discard.</div>' : '');
      const note = o.status === 'failed'
        ? `<div class="warn-text">Not accepted by the server: ${esc(o.error)}</div>` + advice
        : (mine ? '<div class="muted">Waiting to send</div>'
          : `<div class="warn-text">Recorded by ${esc(o.userName)}. Only they can send it: sign in as them.</div>`);
      return `<div class="line" data-id="${esc(o.id)}">
        <div><b>${esc(opSummary(o))}</b>
          <div class="muted">${esc(new Date(o.occurredAt).toLocaleString())}</div>${note}</div>
        <div class="dlg-actions">
          ${o.status === 'failed' && mine ? '<button type="button" class="btn" data-act="retry">Retry</button>' : ''}
          ${o.status === 'failed' || !mine ? '<button type="button" class="btn danger" data-act="discard">Discard</button>' : ''}
        </div></div>`;
    }).join('');
    dlg().innerHTML = `<div class="dlg-body">
      <h2>Waiting to send</h2>
      <p class="muted">These records are saved on this device and are sent to the server when you are online.</p>
      ${rows || '<div class="empty">Nothing waiting.</div>'}
      <div class="dlg-actions">
        <button type="button" class="btn primary" id="syncNow">Send now</button>
        <button type="button" class="btn" id="closeD">Close</button>
      </div></div>`;
    showDlg();
    $('#closeD').onclick = closeDlg;
    $('#syncNow').onclick = async () => { await syncOutbox(true); openOutbox(); };
    dlg().querySelectorAll('.line').forEach(row => {
      const op = state.outbox.find(o => o.id === row.dataset.id);
      row.querySelectorAll('button[data-act]').forEach(b => {
        b.onclick = async () => {
          if (b.dataset.act === 'retry') {
            op.status = 'pending'; op.error = null;
            await saveOutbox(); await syncOutbox(true); openOutbox();
          } else if (confirm('Discard this record? It will NOT be saved on the server.')) {
            state.outbox = state.outbox.filter(o => o.id !== op.id);
            await saveOutbox(); softRefresh(); openOutbox();
          }
        };
      });
    });
  }

  /* ---------- Sell and Receive screens ---------- */
  function renderTrade(kind) {
    const isSale = kind === 'sale';
    const t = state.trade[kind];
    $('#main').innerHTML = `
      ${state.offlineData ? '<div class="banner">Offline: stock numbers are from this device and may be out of date. Records are saved here and sent later.</div>' : ''}
      ${isSale && state.lastVoucher ? '<div class="banner">Last sale recorded. <button type="button" class="btn" id="pvBtn">Print Voucher</button></div>' : ''}
      <div class="toolbar">
        <input id="pick" placeholder="Search or type a part number to add" autocomplete="off">
        <button class="btn" id="pickScan">Scan</button>
      </div>
      <div class="picklist" id="picks"></div>
      <div id="tlines"></div>
      <div class="total" id="ttotal"></div>
      ${isSale
        ? `<label>Customer (optional)</label><input data-t="customer" value="${esc(t.customer)}">
           <label>Customer TIN (optional)</label><input data-t="tin" value="${esc(t.tin)}">
           <label>Address (optional)</label><input data-t="address" value="${esc(t.address)}">
           <label>Ref. FS No. / MRC No. (optional)</label><input data-t="ref" value="${esc(t.ref)}">
           <label>Job (optional)</label><input data-t="job" value="${esc(t.job)}">
           <label>Store (optional)</label><input data-t="store" value="${esc(t.store)}" placeholder="${esc(SHOP_INFO.store)}">
           <label class="chk"><input type="checkbox" data-tc="vat" ${t.vat ? 'checked' : ''}> Add 15% VAT on the voucher</label>
           <label class="chk"><input type="checkbox" data-tc="printAfter" ${t.printAfter ? 'checked' : ''}> Print voucher after recording</label>
           <label>Note (optional)</label><input data-t="note" value="${esc(t.note)}">`
        : `<label>Supplier (optional)</label><input data-t="supplier" value="${esc(t.supplier)}">
           <label>Supplier invoice no. (optional)</label><input data-t="reference" value="${esc(t.reference)}">
           <label>Note (optional)</label><input data-t="note" value="${esc(t.note)}">`}
      <button class="btn primary big" id="tgo" style="margin-top:16px">${isSale ? 'Record sale' : 'Record received stock'}</button>`;

    $('#main').querySelectorAll('input[data-t]').forEach(inp => {
      inp.addEventListener('input', () => { t[inp.dataset.t] = inp.value; });
    });
    $('#main').querySelectorAll('input[data-tc]').forEach(inp => {
      inp.addEventListener('change', () => { t[inp.dataset.tc] = inp.checked; });
    });
    const pvBtn = $('#pvBtn'); if (pvBtn) pvBtn.onclick = printVoucher;

    const pick = $('#pick');
    const clearPick = () => { pick.value = ''; $('#picks').innerHTML = ''; };
    pick.addEventListener('input', () => {
      const q = pick.value.trim(), box = $('#picks');
      if (!q) { box.innerHTML = ''; return; }
      const res = search(q).slice(0, 6);
      box.innerHTML = res.length ? res.map(p => {
        const qi = qtyInfo(p);
        return `<button type="button" class="row" data-id="${esc(p.id)}">
          <div><span class="pn">${esc(p.part_number)}</span> <span class="muted">${esc(p.brand || '')}</span>
            <div>${esc(p.name)}</div></div>
          <div class="right"><span class="badge ${qi.cls}">${esc(qi.qty)}</span></div></button>`;
      }).join('') : '<div class="muted" style="padding:6px">No match</div>';
      box.querySelectorAll('.row').forEach(r => {
        r.onclick = () => { addLine(kind, r.dataset.id); clearPick(); pick.focus(); };
      });
    });
    pick.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const q = pick.value.trim(); if (!q) return;
      const p = findLocal(q) || search(q)[0];
      if (p) { addLine(kind, p.id); clearPick(); } else toast('No part matches ' + q, true);
    });
    $('#pickScan').onclick = async () => {
      const code = await scanOnce('Scan a part');
      if (!code) return;
      const p = findLocal(code);
      if (p) addLine(kind, p.id); else toast('No part matches ' + code, true);
    };
    $('#tgo').onclick = () => submitTrade(kind);
    renderTradeLines(kind);
  }

  function addLine(kind, pid) {
    const t = state.trade[kind];
    const p = state.byId.get(pid); if (!p) return;
    const ex = t.lines.find(l => l.pid === pid);
    if (ex) ex.qty += 1;
    else if (kind === 'sale') t.lines.push({ pid, qty: 1, price: Number(p.sell_price) || 0 });
    else t.lines.push({ pid, qty: 1, cost: state.costs.has(pid) ? state.costs.get(pid) : '' });
    renderTradeLines(kind);
  }

  function refreshTradeMeta(kind) {
    const t = state.trade[kind], isSale = kind === 'sale';
    const box = $('#tlines'); if (!box) return;
    box.querySelectorAll('.line').forEach(row => {
      const l = t.lines[Number(row.dataset.i)]; if (!l) return;
      const p = state.byId.get(l.pid), slot = row.querySelector('.warn-slot');
      if (!slot || !p) return;
      const qi = qtyInfo(p);
      slot.innerHTML = isSale && qi.qty < l.qty
        ? `<div class="warn-text">Only ${esc(qi.qty)} in stock. Stock cannot go below zero, so this
             line will be refused. Lower the quantity, or receive stock first.</div>` : '';
    });
    const n = t.lines.reduce((a, l) => a + (Number(l.qty) || 0), 0);
    let text = n ? `Items: ${n}` : '';
    if (isSale && n) text += ` &nbsp; Total: <b>${esc(money(t.lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.price) || 0), 0)))}</b>`;
    if (!isSale && n && can('view_costs')) {
      const sum = t.lines.reduce((a, l) => a + (Number(l.qty) || 0) * (l.cost === '' ? 0 : Number(l.cost) || 0), 0);
      if (sum) text += ` &nbsp; Total cost: <b>${esc(money(sum))}</b>`;
    }
    $('#ttotal').innerHTML = text;
  }

  function renderTradeLines(kind) {
    const box = $('#tlines'); if (!box) return;
    const isSale = kind === 'sale', t = state.trade[kind];
    const showCost = !isSale && can('view_costs');
    if (!t.lines.length) {
      box.innerHTML = '<div class="empty">Add parts above, or tap Scan.</div>';
      refreshTradeMeta(kind);
      return;
    }
    box.innerHTML = t.lines.map((l, i) => {
      const p = state.byId.get(l.pid); if (!p) return '';
      return `<div class="line" data-i="${i}">
        <div class="line-head">
          <div><span class="pn">${esc(p.part_number)}</span> ${esc(p.name)}
            <div class="muted">In stock here: ${esc(qtyInfo(p).qty)}</div></div>
          <button type="button" class="link" data-act="rm">Remove</button>
        </div>
        <div class="line-ctl">
          <div class="stepper">
            <button type="button" class="btn" data-act="dec">&minus;</button>
            <input data-f="qty" type="number" min="1" step="1" inputmode="numeric" value="${esc(l.qty)}">
            <button type="button" class="btn" data-act="inc">+</button>
          </div>
          ${isSale ? `<div><label>Price each</label><input data-f="price" type="number" min="0" step="0.01" inputmode="decimal" value="${esc(l.price)}"></div>`
            : (showCost ? `<div><label>Cost each</label><input data-f="cost" type="number" min="0" step="0.01" inputmode="decimal" value="${esc(l.cost)}"></div>` : '')}
        </div>
        <div class="warn-slot"></div>
      </div>`;
    }).join('');
    box.querySelectorAll('.line').forEach(row => {
      const l = t.lines[Number(row.dataset.i)];
      row.querySelectorAll('button[data-act]').forEach(b => {
        b.onclick = () => {
          if (b.dataset.act === 'rm') t.lines.splice(Number(row.dataset.i), 1);
          else if (b.dataset.act === 'inc') l.qty = (Number(l.qty) || 0) + 1;
          else l.qty = Math.max(1, (Number(l.qty) || 1) - 1);
          renderTradeLines(kind);
        };
      });
      row.querySelectorAll('input[data-f]').forEach(inp => {
        inp.addEventListener('input', () => {
          const f = inp.dataset.f;
          if (f === 'qty') l.qty = parseInt(inp.value, 10) || 0;
          else if (f === 'price') l.price = inp.value === '' ? 0 : Number(inp.value);
          else l.cost = inp.value === '' ? '' : Number(inp.value);
          refreshTradeMeta(kind);
        });
      });
    });
    refreshTradeMeta(kind);
  }

  async function submitTrade(kind) {
    const isSale = kind === 'sale', t = state.trade[kind];
    if (!t.lines.length) return toast('Add at least one part', true);
    // Stock can never go negative (enforced in record_sale). Catch it here so
    // the sale is not saved to this device only to be refused on sync. The
    // figure used is the last known server quantity plus anything still
    // waiting to send from this device.
    if (isSale) {
      const want = new Map();
      for (const l of t.lines) want.set(l.pid, (want.get(l.pid) || 0) + (Number(l.qty) || 0));
      for (const [pid, qty] of want) {
        const prod = state.byId.get(pid);
        if (!prod) continue;
        const have = qtyInfo(prod).qty;
        if (qty > have) {
          return toast(`Only ${have} of ${prod.part_number} in stock. `
            + 'Lower the quantity, or receive stock first.', true);
        }
      }
    }
    const items = [];
    for (const l of t.lines) {
      if (!Number.isInteger(l.qty) || l.qty < 1) return toast('Every quantity must be 1 or more', true);
      const it = { item_id: crypto.randomUUID(), product_id: l.pid, quantity: l.qty };
      if (isSale) {
        if (!(Number(l.price) >= 0)) return toast('Check the prices', true);
        it.unit_price = Number(l.price);
      } else if (can('view_costs') && l.cost !== '' && l.cost != null) {
        if (!(Number(l.cost) >= 0)) return toast('Check the costs', true);
        it.unit_cost = Number(l.cost);
      }
      items.push(it);
    }
    const btn = $('#tgo'); btn.disabled = true;
    try {
      const payload = isSale
        ? { items, customer: blankToNull(t.customer), note: blankToNull(t.note) }
        : { items, supplier: blankToNull(t.supplier), reference: blankToNull(t.reference), note: blankToNull(t.note) };
      const op = newOp(isSale ? 'sale' : 'receipt', payload);
      await enqueue(op);
      if (isSale) state.lastVoucher = buildVoucher(t, items, op);   // print-only; never sent to the server
    } catch (e) {
      btn.disabled = false;
      return toast(e.message, true);
    }
    state.trade[kind] = freshTrade(kind);
    toast(isOnline() ? (isSale ? 'Sale recorded' : 'Stock recorded') : 'Saved on this device. It will be sent when you are online.');
    renderTrade(kind);
    await syncOutbox();
    const bad = state.outbox.find(o => o.status === 'failed' && o.userId === state.profile.id);
    if (bad) toast('NOT saved on server: ' + bad.error, true);
    if (isSale && t.printAfter) printVoucher();
  }

  /* ---------- start up ---------- */
  function configured() {
    return cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY &&
      !/YOUR-PROJECT|YOUR-ANON/.test(cfg.SUPABASE_URL + cfg.SUPABASE_ANON_KEY);
  }

  async function boot() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => { /* needs https or localhost */ });
    }
    dlg().addEventListener('close', () => { dlg().innerHTML = ''; });

    if (!configured()) {
      $('#app').innerHTML = `<div class="center"><div class="card"><h1>Setup needed</h1>
        <p class="muted">Open <b>app/config.js</b> and fill in your Supabase project URL and
        anon key. Step 4 of DEPLOYMENT.md explains where to find them.</p></div></div>`;
      return;
    }
    if (!window.supabase) {
      $('#app').innerHTML = `<div class="center"><div class="card"><h1>Cannot start</h1>
        <p class="muted">A required app file (vendor/supabase.js) did not load. Reload the page.
        If it keeps happening, re-upload the whole <b>app</b> folder to your host.</p></div></div>`;
      return;
    }

    // An invitation or password-reset link returns here with type=invite or
    // type=recovery in the URL fragment. Read it BEFORE creating the client,
    // because supabase-js consumes the fragment as it starts up.
    const linkType = /[#&]type=(invite|recovery|signup)/.exec(location.hash || '');
    if (linkType) {
      state.needsPassword = true;
      state.inviteFlow = linkType[1] !== 'recovery';
    }
    sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    lock: async (name, acquireTimeout, fn) => {
      if (typeof navigator !== 'undefined' && navigator.locks) {
        try {
          return await navigator.locks.request(
            name,
            { mode: 'exclusive', ifAvailable: true },
            async (lock) => {
              if (!lock) return await fn();
              return await fn();
            }
          );
        } catch {
          return await fn();
        }
      }
      return await fn();
    },
  },
});
    sb.auth.onAuthStateChange(event => {
      if (event === 'SIGNED_OUT' && state.session) {
        state.session = null;
        setTimeout(() => renderLogin('You were signed out.'), 0);
      }
    });

    window.addEventListener('offline', () => { updateStatus(); toast('You are offline', true); });
    window.addEventListener('online', async () => {
      if (state.profile && state.profile.is_active && (state.session || state.offlineOnly)) {
        if (state.offlineOnly) {
          const { data } = await sb.auth.getSession();
          if (data && data.session) { state.session = data.session; state.offlineOnly = false; }
          else { updateStatus(); return; }
        }
        const sent = await syncOutbox();
        if (!sent) await loadData();
        updateStatus(); updateQueueChip();
        if (state.view === 'products' || state.view === 'scan') renderView(); else softRefresh();
        toast('Back online');
      }
    });

    state.outbox = (await store.get('outbox')) || [];
    recomputePending();
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* ignore */ }
    setInterval(async () => {
      if (document.visibilityState !== 'visible' || !isOnline() || !state.session ||
          !state.profile || !state.profile.is_active) return;
      const sent = await syncOutbox();
      if (!sent) { await loadData(); softRefresh(); }
    }, 120000);

    let session = null;
    try { ({ data: { session } } = await sb.auth.getSession()); } catch { /* offline */ }
    state.session = session;
    if (session) return enterApp();

    // No live session. If offline and this device has saved data, open it read-only.
    if (!isOnline() && await store.get('profile') && await store.get('catalog')) {
      state.offlineOnly = true;
      return enterApp();
    }
    renderLogin(isOnline() ? '' : 'You are offline. Sign in once while online to use this device offline.');
  }

  boot();
})();
