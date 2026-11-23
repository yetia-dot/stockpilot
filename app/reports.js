/* StockPilot : Reports and exports.
 *
 * SECURITY MODEL (read before changing a column list)
 *   Nothing here decides what anyone may see. Every report comes from a
 *   report_* RPC that checks, on the server:
 *     - the report slug against the employee's profiles.allowed_reports
 *     - can_view_costs before it returns ANY cost or profit value
 *   Cost columns come back NULL for an employee without cost access, so an
 *   export cannot leak what the screen hides, and neither can a hand-written
 *   API call. Dropping the columns below is tidiness, not protection.
 *
 * EXPORTS
 *   CSV  : built by app/lib/format.js, which neutralises formula injection.
 *   Excel: app/vendor/xlsx.mini.min.js (SheetJS Community Edition, bundled
 *          locally so exports keep working offline). Two sheets per report:
 *          a Summary with the period and totals, and the Data rows with
 *          column widths, a filter row and ETB number formats.
 */
(() => {
  'use strict';

  const F = window.SPFormat;
  const ETB_FMT = (cur) => '#,##0.00' + (cur ? '" ' + cur + '"' : '');

  /* ---------- report definitions ---------- */

  const T = { txt: 'text', int: 'int', money: 'money', dt: 'datetime', bool: 'bool', num: 'number' };

  // cost:true marks a column the server nulls without can_view_costs.
  const REPORTS = [
    {
      slug: 'inventory', label: 'Complete inventory', rpc: 'report_inventory',
      filters: ['category'], sheet: 'Inventory',
      about: 'Every active part with its current quantity and value.',
      cols: [
        { key: 'part_number', label: 'Part number', type: T.txt, w: 18 },
        { key: 'name', label: 'Name', type: T.txt, w: 30 },
        { key: 'brand', label: 'Brand', type: T.txt, w: 14 },
        { key: 'category', label: 'Category', type: T.txt, w: 14 },
        { key: 'vehicle_fitment', label: 'Fits vehicles', type: T.txt, w: 26 },
        { key: 'shelf_location', label: 'Shelf', type: T.txt, w: 10 },
        { key: 'on_hand', label: 'On hand', type: T.int, w: 9, total: 'sum' },
        { key: 'min_stock', label: 'Low-stock level', type: T.int, w: 14 },
        { key: 'is_low', label: 'Low?', type: T.bool, w: 7 },
        { key: 'sell_price', label: 'Sell price', type: T.money, w: 14 },
        { key: 'stock_retail_value', label: 'Retail value', type: T.money, w: 16, total: 'sum' },
        { key: 'unit_cost', label: 'Unit cost', type: T.money, w: 14, cost: true },
        { key: 'stock_cost_value', label: 'Cost value', type: T.money, w: 16, cost: true, total: 'sum' }
      ]
    },
    {
      slug: 'sales', label: 'Sales', rpc: 'report_sales',
      filters: ['dates', 'product', 'category', 'employee'], sheet: 'Sales',
      about: 'One row per sold line.',
      cols: [
        { key: 'occurred_at', label: 'When', type: T.dt, w: 17 },
        { key: 'part_number', label: 'Part number', type: T.txt, w: 18 },
        { key: 'product_name', label: 'Name', type: T.txt, w: 28 },
        { key: 'category', label: 'Category', type: T.txt, w: 14 },
        { key: 'quantity', label: 'Qty', type: T.int, w: 7, total: 'sum' },
        { key: 'unit_price', label: 'Price each', type: T.money, w: 14 },
        { key: 'line_total', label: 'Line total', type: T.money, w: 15, total: 'sum' },
        { key: 'unit_cost', label: 'Cost each', type: T.money, w: 14, cost: true },
        { key: 'line_cost', label: 'Line cost', type: T.money, w: 15, cost: true, total: 'sum' },
        { key: 'line_profit', label: 'Line profit', type: T.money, w: 15, cost: true, total: 'sum' },
        { key: 'employee', label: 'Recorded by', type: T.txt, w: 22 },
        { key: 'customer_name', label: 'Customer', type: T.txt, w: 20 },
        { key: 'note', label: 'Note', type: T.txt, w: 24 },
        { key: 'recorded_at', label: 'Reached server', type: T.dt, w: 17 },
        { key: 'sale_ref', label: 'Sale reference', type: T.txt, w: 38 }
      ]
    },
    {
      slug: 'receiving', label: 'Stock receiving', rpc: 'report_receiving',
      filters: ['dates', 'product', 'category', 'employee'], sheet: 'Receiving',
      about: 'One row per received line.',
      cols: [
        { key: 'occurred_at', label: 'When', type: T.dt, w: 17 },
        { key: 'part_number', label: 'Part number', type: T.txt, w: 18 },
        { key: 'product_name', label: 'Name', type: T.txt, w: 28 },
        { key: 'category', label: 'Category', type: T.txt, w: 14 },
        { key: 'quantity', label: 'Qty', type: T.int, w: 7, total: 'sum' },
        { key: 'unit_cost', label: 'Cost each', type: T.money, w: 14, cost: true },
        { key: 'line_cost', label: 'Line cost', type: T.money, w: 15, cost: true, total: 'sum' },
        { key: 'supplier', label: 'Supplier', type: T.txt, w: 22 },
        { key: 'reference', label: 'Invoice no.', type: T.txt, w: 16 },
        { key: 'employee', label: 'Recorded by', type: T.txt, w: 22 },
        { key: 'note', label: 'Note', type: T.txt, w: 24 },
        { key: 'recorded_at', label: 'Reached server', type: T.dt, w: 17 },
        { key: 'receipt_ref', label: 'Receipt reference', type: T.txt, w: 38 }
      ]
    },
    {
      slug: 'adjustments', label: 'Stock adjustments', rpc: 'report_adjustments',
      filters: ['dates', 'product', 'category', 'employee'], sheet: 'Adjustments',
      about: 'Manual corrections: stock counts, damage, write-offs.',
      cols: [
        { key: 'occurred_at', label: 'When', type: T.dt, w: 17 },
        { key: 'part_number', label: 'Part number', type: T.txt, w: 18 },
        { key: 'product_name', label: 'Name', type: T.txt, w: 28 },
        { key: 'category', label: 'Category', type: T.txt, w: 14 },
        { key: 'quantity', label: 'Change', type: T.int, w: 9, total: 'sum' },
        { key: 'reason', label: 'Reason', type: T.txt, w: 30 },
        { key: 'employee', label: 'Recorded by', type: T.txt, w: 22 },
        { key: 'device_id', label: 'Device', type: T.txt, w: 12 },
        { key: 'recorded_at', label: 'Reached server', type: T.dt, w: 17 }
      ]
    },
    {
      slug: 'movements', label: 'Stock movement ledger', rpc: 'report_movements',
      filters: ['dates', 'product', 'category', 'employee', 'type'], sheet: 'Movements',
      about: 'Every stock movement of every kind, in one list.',
      cols: [
        { key: 'occurred_at', label: 'When', type: T.dt, w: 17 },
        { key: 'movement_type', label: 'Type', type: T.txt, w: 12 },
        { key: 'part_number', label: 'Part number', type: T.txt, w: 18 },
        { key: 'product_name', label: 'Name', type: T.txt, w: 28 },
        { key: 'category', label: 'Category', type: T.txt, w: 14 },
        { key: 'quantity', label: 'Change', type: T.int, w: 9, total: 'sum' },
        { key: 'reason', label: 'Reason', type: T.txt, w: 26 },
        { key: 'employee', label: 'Recorded by', type: T.txt, w: 22 },
        { key: 'device_id', label: 'Device', type: T.txt, w: 12 },
        { key: 'recorded_at', label: 'Reached server', type: T.dt, w: 17 }
      ]
    },
    {
      slug: 'low_stock', label: 'Low stock', rpc: 'report_low_stock',
      filters: ['category'], sheet: 'Low stock',
      about: 'Parts at or below their low-stock level. Worst shortfall first.',
      cols: [
        { key: 'part_number', label: 'Part number', type: T.txt, w: 18 },
        { key: 'name', label: 'Name', type: T.txt, w: 30 },
        { key: 'brand', label: 'Brand', type: T.txt, w: 14 },
        { key: 'category', label: 'Category', type: T.txt, w: 14 },
        { key: 'shelf_location', label: 'Shelf', type: T.txt, w: 10 },
        { key: 'on_hand', label: 'On hand', type: T.int, w: 9 },
        { key: 'min_stock', label: 'Low-stock level', type: T.int, w: 14 },
        { key: 'shortfall', label: 'Short by', type: T.int, w: 10, total: 'sum' },
        { key: 'sell_price', label: 'Sell price', type: T.money, w: 14 }
      ]
    },
    {
      slug: 'valuation', label: 'Inventory valuation', rpc: 'report_valuation',
      filters: ['category'], sheet: 'Valuation', financial: true,
      about: 'What the stock on the shelf is worth, at cost and at retail.',
      cols: [
        { key: 'part_number', label: 'Part number', type: T.txt, w: 18 },
        { key: 'name', label: 'Name', type: T.txt, w: 30 },
        { key: 'category', label: 'Category', type: T.txt, w: 14 },
        { key: 'on_hand', label: 'On hand', type: T.int, w: 9, total: 'sum' },
        { key: 'unit_cost', label: 'Unit cost', type: T.money, w: 14, cost: true },
        { key: 'cost_value', label: 'Value at cost', type: T.money, w: 17, cost: true, total: 'sum' },
        { key: 'sell_price', label: 'Sell price', type: T.money, w: 14 },
        { key: 'retail_value', label: 'Value at retail', type: T.money, w: 17, total: 'sum' },
        { key: 'potential_margin', label: 'Potential margin', type: T.money, w: 18, cost: true, total: 'sum' }
      ]
    },
    {
      slug: 'profit', label: 'Revenue and profit', rpc: 'report_profit',
      filters: ['dates', 'product', 'category', 'employee'], sheet: 'Profit', financial: true,
      about: 'Revenue, cost of sales and profit per part, for the period.',
      cols: [
        { key: 'part_number', label: 'Part number', type: T.txt, w: 18 },
        { key: 'product_name', label: 'Name', type: T.txt, w: 30 },
        { key: 'category', label: 'Category', type: T.txt, w: 14 },
        { key: 'quantity_sold', label: 'Qty sold', type: T.int, w: 10, total: 'sum' },
        { key: 'revenue', label: 'Revenue', type: T.money, w: 16, total: 'sum' },
        { key: 'cost_of_sales', label: 'Cost of sales', type: T.money, w: 16, cost: true, total: 'sum' },
        { key: 'profit', label: 'Profit', type: T.money, w: 16, cost: true, total: 'sum' },
        { key: 'margin_pct', label: 'Margin %', type: T.num, w: 11 }
      ]
    },
    {
      slug: 'employee_activity', label: 'Employee activity', rpc: 'report_employee_activity',
      filters: ['dates', 'employee'], sheet: 'Employee activity', ownerOnly: true,
      about: 'What each employee recorded in the period.',
      cols: [
        { key: 'employee', label: 'Employee', type: T.txt, w: 24 },
        { key: 'email', label: 'Email', type: T.txt, w: 26 },
        { key: 'is_owner', label: 'Owner', type: T.bool, w: 8 },
        { key: 'is_active', label: 'Active', type: T.bool, w: 8 },
        { key: 'sales_count', label: 'Sales', type: T.int, w: 8, total: 'sum' },
        { key: 'items_sold', label: 'Items sold', type: T.int, w: 11, total: 'sum' },
        { key: 'revenue', label: 'Revenue', type: T.money, w: 16, total: 'sum' },
        { key: 'receipts_count', label: 'Receipts', type: T.int, w: 10, total: 'sum' },
        { key: 'items_received', label: 'Items received', type: T.int, w: 14, total: 'sum' },
        { key: 'adjustments_count', label: 'Adjustments', type: T.int, w: 12, total: 'sum' },
        { key: 'adjustment_net', label: 'Net adjusted', type: T.int, w: 13, total: 'sum' },
        { key: 'last_activity', label: 'Last activity', type: T.dt, w: 17 }
      ]
    }
  ];

  /* ---------- which reports may this person open? ---------- */

  function visibleReports(ctx) {
    if (ctx.isOwner()) return REPORTS;
    const allowed = ctx.allowedReports();
    return REPORTS.filter(r =>
      !r.ownerOnly &&
      allowed.indexOf(r.slug) !== -1 &&
      (!r.financial || ctx.can('view_costs')));
  }

  // Cost columns are dropped for anyone without cost access. The server has
  // already nulled them; this just avoids a wall of empty columns.
  function columnsFor(rep, ctx) {
    const costs = ctx.isOwner() || ctx.can('view_costs');
    return rep.cols.filter(c => !c.cost || costs);
  }

  /* ---------- totals ---------- */

  function totalsFor(cols, rows) {
    const t = {};
    for (const c of cols) {
      if (c.total !== 'sum') continue;
      let sum = 0, any = false;
      for (const r of rows) {
        const v = Number(r[c.key]);
        if (isFinite(v)) { sum += v; any = true; }
      }
      if (any) t[c.key] = c.type === 'int' ? Math.round(sum) : Number(sum.toFixed(2));
    }
    // Margin % is a ratio, not a sum: recompute it from the totals.
    if (t.revenue != null && t.profit != null && t.revenue !== 0) {
      t.margin_pct = Number((100 * t.profit / t.revenue).toFixed(2));
    }
    return t;
  }

  /* ---------- running a report ---------- */

  function argsFor(rep, f) {
    const a = {};
    if (rep.filters.indexOf('dates') !== -1) {
      a.p_from = F.dayStartISO(f.from);
      a.p_to = F.dayEndISO(f.to);
    }
    if (rep.filters.indexOf('product') !== -1) a.p_product = f.product || null;
    if (rep.filters.indexOf('category') !== -1) a.p_category = f.category || null;
    if (rep.filters.indexOf('employee') !== -1) a.p_employee = f.employee || null;
    if (rep.filters.indexOf('type') !== -1) a.p_type = f.type || null;
    return a;
  }

  async function run(ctx, rep, f) {
    const { data, error } = await ctx.sb.rpc(rep.rpc, argsFor(rep, f));
    if (error) throw error;
    return data || [];
  }

  /* ---------- download plumbing ---------- */

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function baseName(rep, f) {
    const period = (rep.filters.indexOf('dates') !== -1 && (f.from || f.to))
      ? '_' + (f.from || 'start') + '_to_' + (f.to || 'today') : '';
    return F.safeFileName('stockpilot_' + rep.slug + period + '_' + F.fmtDate(new Date()));
  }

  function exportCsv(ctx, rep, f, cols, rows) {
    const csv = F.toCsv(
      cols.map(c => ({ key: c.key, label: labelWithUnit(c, ctx), type: c.type })),
      rows,
      { totals: Object.assign({ [cols[0].key]: 'TOTAL' }, totalsFor(cols, rows)) }
    );
    download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), baseName(rep, f) + '.csv');
  }

  // Money columns say so in the heading, because the CSV cell itself is a
  // bare number so spreadsheets can still add it up.
  function labelWithUnit(c, ctx) {
    return c.type === 'money' ? c.label + ' (' + (ctx.currency() || '') + ')' : c.label;
  }

  // Loaded on demand; the service worker keeps a copy so this still works
  // offline once the device has been online at least once.
  async function ensureXlsx(ctx) {
    if (window.XLSX) return window.XLSX;
    try { await ctx.loadScript('vendor/xlsx.mini.min.js'); }
    catch {
      throw new Error('The Excel library could not be loaded. Use CSV instead, or '
        + 'connect to the internet once so it can be saved on this device.');
    }
    if (!window.XLSX) throw new Error('The Excel library did not start. Use CSV instead.');
    return window.XLSX;
  }

  function exportXlsx(ctx, rep, f, cols, rows, X) {
    const cur = ctx.currency();
    const totals = totalsFor(cols, rows);

    /* --- sheet 1: Summary --- */
    const who = ctx.profileName();
    const sum = [
      ['StockPilot - ' + rep.label],
      [],
      ['Generated', F.fmtDateTime(new Date())],
      ['Generated by', who],
      ['Period', rep.filters.indexOf('dates') !== -1 ? F.periodLabel(f.from, f.to) : 'current stock'],
      ['Currency', cur || '(not set)'],
      ['Rows', rows.length]
    ];
    const activeFilters = describeFilters(ctx, rep, f);
    if (activeFilters.length) { sum.push([]); sum.push(['Filters']); activeFilters.forEach(x => sum.push(x)); }
    if (Object.keys(totals).length) {
      sum.push([]); sum.push(['Totals']);
      for (const c of cols) {
        if (totals[c.key] == null) continue;
        sum.push([labelWithUnit(c, ctx), totals[c.key]]);
      }
    }
    if (!(ctx.isOwner() || ctx.can('view_costs'))) {
      sum.push([]);
      sum.push(['Note', 'Cost and profit columns are not included: your account does not have cost access.']);
    }
    const wsSum = X.utils.aoa_to_sheet(sum);
    wsSum['!cols'] = [{ wch: 26 }, { wch: 40 }];
    // Money rows in the totals block get the currency format.
    for (let i = 0; i < sum.length; i++) {
      const label = sum[i][0];
      const col = cols.find(c => labelWithUnit(c, ctx) === label);
      const ref = X.utils.encode_cell({ r: i, c: 1 });
      if (col && col.type === 'money' && wsSum[ref]) wsSum[ref].z = ETB_FMT(cur);
    }

    /* --- sheet 2: Data --- */
    const header = cols.map(c => labelWithUnit(c, ctx));
    const body = rows.map(r => cols.map(c => xlsxValue(r[c.key], c.type)));
    const footer = Object.keys(totals).length
      ? [cols.map((c, i) => (i === 0 ? 'TOTAL' : (totals[c.key] == null ? null : totals[c.key])))]
      : [];
    const ws = X.utils.aoa_to_sheet([header].concat(body, footer));
    ws['!cols'] = cols.map(c => ({ wch: c.w || 14 }));
    ws['!autofilter'] = { ref: X.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: cols.length - 1 } }) };
    ws['!freeze'] = { xSplit: 0, ySplit: 1 };
    // Number formats, column by column.
    const lastRow = rows.length + footer.length;
    for (let ci = 0; ci < cols.length; ci++) {
      const c = cols[ci];
      if (c.type !== 'money' && c.type !== 'int' && c.type !== 'number') continue;
      for (let ri = 1; ri <= lastRow; ri++) {
        const ref = X.utils.encode_cell({ r: ri, c: ci });
        if (!ws[ref]) continue;
        ws[ref].z = c.type === 'money' ? ETB_FMT(cur) : (c.type === 'int' ? '0' : '0.00');
      }
    }

    const wb = X.utils.book_new();
    X.utils.book_append_sheet(wb, wsSum, 'Summary');
    X.utils.book_append_sheet(wb, ws, safeSheetName(rep.sheet));
    const out = X.write(wb, { bookType: 'xlsx', type: 'array' });
    download(new Blob([out], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    }), baseName(rep, f) + '.xlsx');
  }

  // Excel tab names: 31 chars, and none of : \ / ? * [ ]
  function safeSheetName(s) {
    return (String(s || 'Data').replace(/[:\\\/?*\[\]]/g, ' ').trim().slice(0, 31)) || 'Data';
  }

  // Numbers stay numbers so Excel can total them; dates become text in the
  // local timezone, which is what a shop needs to read, not a UTC instant.
  function xlsxValue(v, type) {
    if (v == null || v === '') return null;
    switch (type) {
      case 'money':
      case 'number': return isFinite(Number(v)) ? Number(Number(v).toFixed(2)) : null;
      case 'int':    return isFinite(Number(v)) ? Math.round(Number(v)) : null;
      case 'date':     return F.fmtDate(v);
      case 'datetime': return F.fmtDateTime(v);
      case 'bool':     return v ? 'Yes' : 'No';
      default:         return String(v);
    }
  }

  function describeFilters(ctx, rep, f) {
    const out = [];
    if (f.category) out.push(['Category', f.category]);
    if (f.product) {
      const p = ctx.productById(f.product);
      out.push(['Part', p ? p.part_number + ' ' + p.name : f.product]);
    }
    if (f.employee) out.push(['Employee', ctx.employeeName(f.employee) || f.employee]);
    if (f.type) out.push(['Transaction type', f.type]);
    return out;
  }

  /* ---------- UI ---------- */

  const state = { slug: null, rows: null, ran: null, filters: {}, busy: false };

  function render(main, ctx) {
    const esc = ctx.esc;
    const list = visibleReports(ctx);

    if (!list.length) {
      main.innerHTML = '<div class="empty">You do not have access to any reports yet. '
        + 'Ask the owner to give you the reports you need.</div>';
      return;
    }
    if (!state.slug || !list.some(r => r.slug === state.slug)) state.slug = list[0].slug;
    const rep = list.find(r => r.slug === state.slug);

    const f = state.filters;
    if (f.from === undefined) {
      const d = new Date(); d.setDate(d.getDate() - 30);
      f.from = F.fmtDate(d); f.to = F.fmtDate(new Date());
    }

    const cats = ctx.categories();
    const emps = ctx.employees();
    const has = k => rep.filters.indexOf(k) !== -1;

    main.innerHTML = `
      ${!ctx.isOnline() ? '<div class="banner">Reports need a connection: they are calculated on the server.</div>' : ''}
      <div class="rep-pick">
        <label for="repSel">Report</label>
        <select id="repSel">
          ${list.map(r => `<option value="${esc(r.slug)}" ${r.slug === state.slug ? 'selected' : ''}>${esc(r.label)}</option>`).join('')}
        </select>
        <div class="muted">${esc(rep.about)}</div>
      </div>
      <div class="rep-filters">
        ${has('dates') ? `
          <div><label for="fFrom">From</label><input id="fFrom" type="date" value="${esc(f.from || '')}"></div>
          <div><label for="fTo">To</label><input id="fTo" type="date" value="${esc(f.to || '')}"></div>` : ''}
        ${has('category') ? `
          <div><label for="fCat">Category</label><select id="fCat">
            <option value="">All categories</option>
            ${cats.map(c => `<option value="${esc(c)}" ${f.category === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
          </select></div>` : ''}
        ${has('type') ? `
          <div><label for="fType">Transaction type</label><select id="fType">
            <option value="">All types</option>
            ${['receipt', 'sale', 'adjustment'].map(t =>
              `<option value="${t}" ${f.type === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select></div>` : ''}
        ${has('employee') ? `
          <div><label for="fEmp">Employee</label><select id="fEmp">
            <option value="">Everyone</option>
            ${emps.map(e => `<option value="${esc(e.id)}" ${f.employee === e.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
          </select></div>` : ''}
        ${has('product') ? `
          <div class="grow"><label for="fProd">Part (optional)</label>
            <input id="fProd" list="repProducts" placeholder="Part number or name" value="${esc(f.productText || '')}" autocomplete="off">
            <datalist id="repProducts">
              ${ctx.products().slice(0, 500).map(p =>
                `<option value="${esc(p.part_number)}">${esc(p.name)}</option>`).join('')}
            </datalist></div>` : ''}
      </div>
      <div class="rep-actions">
        <button class="btn primary" id="repRun" ${ctx.isOnline() ? '' : 'disabled'}>Run report</button>
        <button class="btn" id="repCsv" disabled>Download CSV</button>
        <button class="btn" id="repXlsx" disabled>Download Excel</button>
      </div>
      <div class="error" id="repErr"></div>
      <div id="repOut"></div>`;

    const sel = main.querySelector('#repSel');
    sel.onchange = () => { state.slug = sel.value; state.rows = null; render(main, ctx); };

    const readFilters = () => {
      const g = id => { const el = main.querySelector(id); return el ? el.value : ''; };
      if (has('dates')) { f.from = g('#fFrom'); f.to = g('#fTo'); }
      if (has('category')) f.category = g('#fCat');
      if (has('type')) f.type = g('#fType');
      if (has('employee')) f.employee = g('#fEmp');
      if (has('product')) {
        f.productText = g('#fProd');
        const p = ctx.findProduct(f.productText);
        f.product = p ? p.id : null;
        if (f.productText && !p) return 'No part matches "' + f.productText + '".';
      }
      if (has('dates') && f.from && f.to && f.from > f.to) return 'The "From" date is after the "To" date.';
      return null;
    };

    const err = main.querySelector('#repErr');
    const out = main.querySelector('#repOut');
    const btnCsv = main.querySelector('#repCsv');
    const btnXlsx = main.querySelector('#repXlsx');

    main.querySelector('#repRun').onclick = async () => {
      err.textContent = '';
      const problem = readFilters();
      if (problem) { err.textContent = problem; return; }
      if (!ctx.isOnline()) { err.textContent = 'Reports need a connection.'; return; }
      out.innerHTML = '<div class="empty">Working...</div>';
      btnCsv.disabled = btnXlsx.disabled = true;
      try {
        state.rows = await run(ctx, rep, f);
        state.ran = Object.assign({}, f);
        renderTable(out, ctx, rep, state.rows);
        btnCsv.disabled = btnXlsx.disabled = !state.rows.length;
      } catch (e) {
        state.rows = null;
        out.innerHTML = '';
        err.textContent = ctx.friendly(e);
      }
    };

    btnCsv.onclick = () => {
      try { exportCsv(ctx, rep, state.ran || f, columnsFor(rep, ctx), state.rows || []); ctx.toast('CSV downloaded'); }
      catch (e) { err.textContent = ctx.friendly(e); }
    };
    btnXlsx.onclick = async () => {
      err.textContent = '';
      btnXlsx.disabled = true;
      try {
        const X = await ensureXlsx(ctx);
        exportXlsx(ctx, rep, state.ran || f, columnsFor(rep, ctx), state.rows || [], X);
        ctx.toast('Excel file downloaded');
      } catch (e) { err.textContent = ctx.friendly(e); }
      btnXlsx.disabled = !(state.rows && state.rows.length);
    };

    if (state.rows) {
      renderTable(out, ctx, rep, state.rows);
      btnCsv.disabled = btnXlsx.disabled = !state.rows.length;
    }
  }

  const PREVIEW = 200;

  function renderTable(out, ctx, rep, rows) {
    const esc = ctx.esc;
    const cols = columnsFor(rep, ctx);
    if (!rows.length) {
      out.innerHTML = '<div class="empty">Nothing matched those filters.</div>';
      return;
    }
    const totals = totalsFor(cols, rows);
    const shown = rows.slice(0, PREVIEW);
    const cell = (r, c) => {
      const v = r[c.key];
      if (v == null || v === '') return '';
      if (c.type === 'money') return esc(F.money(v, ctx.currency()));
      if (c.type === 'int') return esc(F.intOrDash(v));
      if (c.type === 'number') return esc(F.num(v, 2));
      if (c.type === 'datetime') return esc(F.fmtDateTime(v));
      if (c.type === 'date') return esc(F.fmtDate(v));
      if (c.type === 'bool') return v ? 'Yes' : 'No';
      return esc(v);
    };
    const numeric = c => c.type === 'money' || c.type === 'int' || c.type === 'number';
    out.innerHTML = `
      <div class="muted rep-count">${rows.length} row(s)${rows.length > PREVIEW
        ? ` &mdash; showing the first ${PREVIEW}. The download contains all of them.` : ''}</div>
      <div class="tablewrap"><table class="rep">
        <thead><tr>${cols.map(c =>
          `<th class="${numeric(c) ? 'r' : ''}">${esc(c.label)}</th>`).join('')}</tr></thead>
        <tbody>${shown.map(r => `<tr>${cols.map(c =>
          `<td class="${numeric(c) ? 'r' : ''}">${cell(r, c)}</td>`).join('')}</tr>`).join('')}</tbody>
        ${Object.keys(totals).length ? `<tfoot><tr>${cols.map((c, i) => {
          if (i === 0) return '<th>TOTAL</th>';
          if (totals[c.key] == null) return '<th></th>';
          return `<th class="r">${cell(totals, c)}</th>`;
        }).join('')}</tr></tfoot>` : ''}
      </table></div>`;
  }

  /* ---------- register ---------- */
  window.StockPilotModules = window.StockPilotModules || {};
  window.StockPilotModules.reports = {
    id: 'reports',
    label: 'Reports',
    available: ctx => visibleReports(ctx).length > 0,
    render: render,
    reset: () => { state.rows = null; state.ran = null; }
  };
})();
