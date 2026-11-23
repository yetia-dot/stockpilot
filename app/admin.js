/* StockPilot : Employees and activity history. Owner only.
 *
 * SECURITY MODEL
 *   This screen is a convenience, never a gate.
 *     - The tab is only offered to the owner, but hiding it proves nothing:
 *       every action below goes through a server-side check.
 *     - Inviting goes to the invite-employee Edge Function, which verifies
 *       the caller's token and re-checks is_owner on the server before it
 *       touches the service-role key. The service-role key never reaches
 *       this file, the browser, or the repository.
 *     - Permissions go through the set_employee_access RPC, which is owner
 *       only, refuses to target the owner's own row, and is the ONLY path
 *       that can write those columns (no client role has UPDATE privilege
 *       on them).
 *     - The activity log comes from recent_activity(), which is owner only.
 */
(() => {
  'use strict';

  const F = window.SPFormat;

  const PERMS = [
    ['can_record_sales', 'Record sales', 'Use the Sell screen.'],
    ['can_receive_stock', 'Receive stock', 'Use the Receive screen.'],
    ['can_edit_products', 'Edit parts and adjust stock', 'Add, change and archive parts, attach barcodes, correct stock.'],
    ['can_view_costs', 'See cost prices and profit', 'Cost prices, profit and the financial reports. Grant carefully.']
  ];

  const REPORT_CHOICES = [
    ['inventory', 'Complete inventory'],
    ['sales', 'Sales'],
    ['receiving', 'Stock receiving'],
    ['adjustments', 'Stock adjustments'],
    ['movements', 'Stock movement ledger'],
    ['low_stock', 'Low stock'],
    ['valuation', 'Inventory valuation (needs cost access)'],
    ['profit', 'Revenue and profit (needs cost access)']
    // employee_activity is deliberately absent: it is owner-only in the
    // database and cannot be granted to an employee.
  ];

  const state = { tab: 'people', people: null, activity: null, loading: false };

  /* ---------- data ---------- */

  async function loadPeople(ctx) {
    const { data, error } = await ctx.sb.from('profiles')
      .select('id,email,full_name,is_owner,is_active,can_record_sales,can_receive_stock,'
            + 'can_view_costs,can_edit_products,allowed_reports,invited_at,created_at')
      .order('is_owner', { ascending: false })
      .order('created_at');
    if (error) throw error;
    state.people = data || [];
    ctx.setEmployees(state.people.map(p => ({ id: p.id, name: p.full_name || p.email })));
    return state.people;
  }

  async function loadActivity(ctx) {
    const { data, error } = await ctx.sb.rpc('recent_activity', { p_limit: 300 });
    if (error) throw error;
    state.activity = data || [];
    return state.activity;
  }

  /* ---------- render ---------- */

  function render(main, ctx) {
    const esc = ctx.esc;
    main.innerHTML = `
      <div class="subtabs">
        <button data-sub="people" class="${state.tab === 'people' ? 'active' : ''}">Employees</button>
        <button data-sub="activity" class="${state.tab === 'activity' ? 'active' : ''}">Activity history</button>
      </div>
      <div id="adminBody"></div>`;
    main.querySelectorAll('.subtabs button').forEach(b => {
      b.onclick = () => { state.tab = b.dataset.sub; render(main, ctx); };
    });
    const body = main.querySelector('#adminBody');
    if (state.tab === 'activity') renderActivity(body, ctx);
    else renderPeople(body, ctx);
  }

  /* ----- employees ----- */

  function statusOf(p) {
    if (p.is_owner) return { label: 'Owner', cls: 'ok' };
    if (p.is_active) return { label: 'Active', cls: 'ok' };
    if (p.invited_at) return { label: 'Invited, not active yet', cls: 'warn' };
    return { label: 'Not active', cls: 'warn' };
  }

  function summarise(p) {
    if (p.is_owner) return 'Full access to everything.';
    const on = PERMS.filter(x => p[x[0]]).map(x => x[1]);
    const n = (p.allowed_reports || []).length;
    if (!on.length && !n) return 'No permissions yet.';
    const bits = on.slice();
    if (n) bits.push(n + ' report' + (n === 1 ? '' : 's'));
    return bits.join(' · ');
  }

  async function renderPeople(body, ctx) {
    const esc = ctx.esc;
    if (!ctx.isOnline()) {
      body.innerHTML = '<div class="banner">Managing employees needs a connection.</div>';
      return;
    }
    if (!state.people) {
      body.innerHTML = '<div class="empty">Loading employees...</div>';
      try { await loadPeople(ctx); }
      catch (e) { body.innerHTML = `<div class="error">${esc(ctx.friendly(e))}</div>`; return; }
    }

    body.innerHTML = `
      <div class="toolbar">
        <div class="muted">${state.people.length} account(s)</div>
        <button class="btn" id="adminRefresh" title="Refresh">&#8635;</button>
        <button class="btn primary" id="inviteBtn">+ Invite employee</button>
      </div>
      <div class="list">
        ${state.people.map(p => {
          const st = statusOf(p);
          return `<div class="row static" data-id="${esc(p.id)}">
            <div>
              <div><b>${esc(p.full_name || '(no name yet)')}</b>
                ${p.id === ctx.myId() ? ' <span class="muted">(you)</span>' : ''}</div>
              <div class="muted">${esc(p.email)}</div>
              <div class="muted">${esc(summarise(p))}</div>
            </div>
            <div class="right">
              <span class="badge ${st.cls === 'ok' ? '' : 'warn'}">${esc(st.label)}</span>
              ${p.is_owner ? '' : '<div><button class="link" data-act="edit">Change access</button></div>'}
            </div>
          </div>`;
        }).join('')}
      </div>
      <div class="muted" style="margin-top:14px">
        The owner account cannot be deactivated or demoted, by anyone, including the owner.
        Transferring ownership is a database operation: see ADMIN_GUIDE.md.
      </div>`;

    body.querySelector('#adminRefresh').onclick = async () => {
      state.people = null; await renderPeople(body, ctx);
    };
    body.querySelector('#inviteBtn').onclick = () => openInvite(ctx, body);
    body.querySelectorAll('button[data-act="edit"]').forEach(b => {
      b.onclick = () => {
        const id = b.closest('.row').dataset.id;
        openAccess(ctx, body, state.people.find(p => p.id === id));
      };
    });
  }

  /* ----- invite dialog ----- */

  function openInvite(ctx, body) {
    const esc = ctx.esc;
    ctx.dialog(`
      <form class="dlg-body" id="invForm" novalidate>
        <h2>Invite an employee</h2>
        <p class="muted">They get an email with a link, and choose their own password.
          You never see or set it. They start with <b>no access</b> until you grant it.</p>
        <label for="invEmail">Their work email</label>
        <input id="invEmail" type="email" inputmode="email" autocomplete="off" required>
        <label for="invName">Their name (optional)</label>
        <input id="invName" autocomplete="off">
        <div class="error" id="invErr"></div>
        <div class="dlg-actions">
          <button class="btn primary" id="invGo" type="submit">Send invitation</button>
          <button class="btn" type="button" id="invCancel">Cancel</button>
        </div>
      </form>`);
    const err = () => document.querySelector('#invErr');
    document.querySelector('#invCancel').onclick = ctx.closeDialog;
    document.querySelector('#invForm').addEventListener('submit', async e => {
      e.preventDefault();
      const email = document.querySelector('#invEmail').value.trim();
      const name = document.querySelector('#invName').value.trim();
      const btn = document.querySelector('#invGo');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        err().textContent = 'Enter a valid email address.'; return;
      }
      btn.disabled = true; err().textContent = '';
      try {
        const { data, error } = await ctx.sb.functions.invoke('invite-employee', {
          body: { email: email, full_name: name, action: 'invite' }
        });
        if (error) throw await readFnError(error);
        ctx.closeDialog();
        ctx.toast((data && data.message) || 'Invitation sent');
        state.people = null;
        await renderPeople(body, ctx);
      } catch (ex) {
        btn.disabled = false;
        err().textContent = ex.message || String(ex);
      }
    });
    setTimeout(() => { const el = document.querySelector('#invEmail'); if (el) el.focus(); }, 30);
  }

  // supabase-js wraps a non-2xx Edge Function reply in a FunctionsHttpError
  // whose body holds our real message. Dig it out so the owner sees the
  // actual reason (rate limit, already exists, SMTP not configured).
  async function readFnError(error) {
    try {
      if (error && error.context && typeof error.context.json === 'function') {
        const body = await error.context.json();
        if (body && body.error) return new Error(body.error);
      }
    } catch { /* fall through to the generic message */ }
    const m = String((error && error.message) || 'The invitation failed');
    if (/Failed to (send|fetch)|NetworkError/i.test(m)) {
      return new Error('Could not reach the server. Check your connection, and that the '
        + 'invite-employee function is deployed (see DEPLOYMENT.md).');
    }
    return new Error(m);
  }

  /* ----- access dialog ----- */

  function openAccess(ctx, body, p) {
    if (!p) return;
    const esc = ctx.esc;
    const reports = new Set(p.allowed_reports || []);

    ctx.dialog(`
      <form class="dlg-body" id="accForm" novalidate>
        <h2>${esc(p.full_name || p.email)}</h2>
        <div class="muted">${esc(p.email)}</div>

        <label for="accName">Name</label>
        <input id="accName" value="${esc(p.full_name || '')}" autocomplete="off">

        <label class="check big-check">
          <input type="checkbox" id="accActive" ${p.is_active ? 'checked' : ''}>
          <span><b>Account is active</b>
            <div class="muted">Turn this off and they lose access immediately, on every
              device. Records already on their phone will be refused when they sync.</div></span>
        </label>

        <h3>What they can do</h3>
        ${PERMS.map(([key, label, help]) => `
          <label class="check">
            <input type="checkbox" data-perm="${key}" ${p[key] ? 'checked' : ''}>
            <span>${esc(label)}<div class="muted">${esc(help)}</div></span>
          </label>`).join('')}

        <h3>Reports they can open</h3>
        <div class="muted">Each report is granted one by one. The two financial reports
          also need "See cost prices and profit" above.</div>
        ${REPORT_CHOICES.map(([slug, label]) => `
          <label class="check">
            <input type="checkbox" data-report="${slug}" ${reports.has(slug) ? 'checked' : ''}>
            <span>${esc(label)}</span>
          </label>`).join('')}

        <div class="error" id="accErr"></div>
        <div class="dlg-actions">
          <button class="btn primary" id="accSave" type="submit">Save access</button>
          <button class="btn" type="button" id="accCancel">Cancel</button>
        </div>
      </form>`);

    document.querySelector('#accCancel').onclick = ctx.closeDialog;
    document.querySelector('#accForm').addEventListener('submit', async e => {
      e.preventDefault();
      const err = document.querySelector('#accErr');
      const btn = document.querySelector('#accSave');
      const get = sel => !!document.querySelector(sel) && document.querySelector(sel).checked;
      const perm = k => get(`input[data-perm="${k}"]`);
      const picked = REPORT_CHOICES
        .map(([slug]) => slug)
        .filter(slug => get(`input[data-report="${slug}"]`));

      // Mirror the server rule, so the owner gets a clear message instead of
      // a refusal: the financial reports are useless without cost access.
      if (!perm('can_view_costs') && picked.some(s => s === 'valuation' || s === 'profit')) {
        err.textContent = 'Valuation and profit need "See cost prices and profit". '
          + 'Either tick that, or untick those two reports.';
        return;
      }

      btn.disabled = true; err.textContent = '';
      const { error } = await ctx.sb.rpc('set_employee_access', {
        p_user_id: p.id,
        p_is_active: get('#accActive'),
        p_can_record_sales: perm('can_record_sales'),
        p_can_receive_stock: perm('can_receive_stock'),
        p_can_view_costs: perm('can_view_costs'),
        p_can_edit_products: perm('can_edit_products'),
        p_allowed_reports: picked,
        p_full_name: document.querySelector('#accName').value.trim() || null
      });
      if (error) { btn.disabled = false; err.textContent = ctx.friendly(error); return; }
      ctx.closeDialog();
      ctx.toast('Access updated');
      state.people = null;
      await renderPeople(body, ctx);
    });
  }

  /* ----- activity history ----- */

  const TABLE_LABEL = {
    profiles: 'Employee account',
    products: 'Part',
    product_barcodes: 'Barcode',
    product_costs: 'Cost price',
    sales: 'Sale',
    stock_receipts: 'Stock received',
    stock_movements: 'Stock movement'
  };
  const ACTION_LABEL = { INSERT: 'created', UPDATE: 'changed', DELETE: 'removed' };

  async function renderActivity(body, ctx) {
    const esc = ctx.esc;
    if (!ctx.isOnline()) {
      body.innerHTML = '<div class="banner">The activity history needs a connection.</div>';
      return;
    }
    if (!state.activity) {
      body.innerHTML = '<div class="empty">Loading history...</div>';
      try { await loadActivity(ctx); }
      catch (e) { body.innerHTML = `<div class="error">${esc(ctx.friendly(e))}</div>`; return; }
    }
    body.innerHTML = `
      <div class="toolbar">
        <input id="actQ" type="search" placeholder="Filter by person, part or action" autocomplete="off">
        <button class="btn" id="actRefresh" title="Refresh">&#8635;</button>
      </div>
      <div class="muted rep-count">The last ${state.activity.length} recorded changes.
        Cost amounts are deliberately not stored in this log.</div>
      <div class="tablewrap"><table class="rep" id="actTable">
        <thead><tr><th>When</th><th>Who</th><th>What</th><th>Which</th></tr></thead>
        <tbody></tbody>
      </table></div>`;

    const draw = (q) => {
      const needle = String(q || '').trim().toLowerCase();
      const rows = state.activity.filter(a => {
        if (!needle) return true;
        return [a.actor, a.table_name, a.action, a.summary]
          .filter(Boolean).join(' ').toLowerCase().includes(needle);
      });
      const tb = body.querySelector('#actTable tbody');
      tb.innerHTML = rows.length ? rows.map(a => `
        <tr>
          <td>${esc(F.fmtDateTime(a.at))}</td>
          <td>${esc(a.actor || 'system')}</td>
          <td>${esc((TABLE_LABEL[a.table_name] || a.table_name) + ' '
                   + (ACTION_LABEL[a.action] || a.action))}</td>
          <td>${esc(a.summary || '')}</td>
        </tr>`).join('')
        : '<tr><td colspan="4" class="muted">Nothing matches that.</td></tr>';
    };
    draw('');
    body.querySelector('#actQ').addEventListener('input', e => draw(e.target.value));
    body.querySelector('#actRefresh').onclick = async () => {
      state.activity = null; await renderActivity(body, ctx);
    };
  }

  /* ---------- register ---------- */
  window.StockPilotModules = window.StockPilotModules || {};
  window.StockPilotModules.admin = {
    id: 'admin',
    label: 'Employees',
    available: ctx => ctx.isOwner(),
    render: render,
    // Called when the owner needs the employee list for a report filter.
    ensurePeople: loadPeople,
    reset: () => { state.people = null; state.activity = null; }
  };
})();
