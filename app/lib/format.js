/* StockPilot shared formatting + CSV generation.
 *
 * Deliberately dependency-free and side-effect-free so it runs identically in
 * the browser and under Node, which is what tests/run.js exercises.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SPFormat = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- numbers and money ---------- */

  function num(v, dp) {
    var n = Number(v);
    if (!isFinite(n)) return '';
    return n.toLocaleString('en-US', {
      minimumFractionDigits: dp == null ? 2 : dp,
      maximumFractionDigits: dp == null ? 2 : dp
    });
  }

  // 1234.5 -> "1,234.50 ETB"
  function money(v, currency) {
    if (v == null || v === '') return '';
    var s = num(v, 2);
    return s === '' ? '' : s + (currency ? ' ' + currency : '');
  }

  function intOrDash(v) {
    var n = Number(v);
    return isFinite(n) ? String(Math.round(n)) : '';
  }

  /* ---------- dates ---------- */

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  // Local date, unambiguous and sortable: 2026-11-23
  function fmtDate(v) {
    if (!v) return '';
    var d = v instanceof Date ? v : new Date(v);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  // Local date and time: 2026-11-23 14:05
  function fmtDateTime(v) {
    if (!v) return '';
    var d = v instanceof Date ? v : new Date(v);
    if (isNaN(d.getTime())) return '';
    return fmtDate(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  // Start of a local day, as an ISO instant, for sending to Postgres.
  function dayStartISO(yyyy_mm_dd) {
    if (!yyyy_mm_dd) return null;
    var p = String(yyyy_mm_dd).split('-');
    if (p.length !== 3) return null;
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 0, 0, 0, 0);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

  // Start of the day AFTER the given one, so a filter can be [from, to).
  // This is why every report RPC uses `occurred_at < p_to`: an end date of
  // the 23rd then includes everything that happened on the 23rd.
  function dayEndISO(yyyy_mm_dd) {
    if (!yyyy_mm_dd) return null;
    var p = String(yyyy_mm_dd).split('-');
    if (p.length !== 3) return null;
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + 1, 0, 0, 0, 0);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

  function periodLabel(from, to) {
    if (from && to) return fmtDate(from) + ' to ' + fmtDate(to);
    if (from) return 'from ' + fmtDate(from);
    if (to) return 'up to ' + fmtDate(to);
    return 'all dates';
  }

  /* ---------- CSV ----------
   *
   * CSV FORMULA INJECTION
   * Excel and LibreOffice treat a cell beginning with = + - @ (or a tab or
   * carriage return) as a formula. A product name typed as
   * =HYPERLINK("http://evil","click") would then execute in whoever opens
   * the export. Quoting alone does NOT stop it: the spreadsheet strips the
   * quotes first.
   *
   * So any TEXT value that starts with one of those characters gets a single
   * leading apostrophe, which spreadsheets treat as "this is text". Numbers
   * are written as bare numbers and are never prefixed, so a negative
   * quantity stays numeric and still sums correctly.
   */
  var RISKY = /^[=+\-@\t\r]/;

  function csvCell(v) {
    if (v == null) return '';
    if (typeof v === 'number') return isFinite(v) ? String(v) : '';
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (v instanceof Date) return fmtDateTime(v);

    var s = String(v);
    if (s === '') return '';
    if (RISKY.test(s)) s = "'" + s;
    if (/[",\t\r\n]/.test(s) || /^\s|\s$/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  /* columns: [{ key, label, type }]  type: 'text'|'number'|'money'|'int'|'date'|'datetime'|'bool'
   * Returns a complete CSV document, including a UTF-8 BOM so that Excel on
   * Windows opens non-ASCII text correctly.                              */
  function toCsv(columns, rows, opts) {
    opts = opts || {};
    var out = [];
    out.push(columns.map(function (c) { return csvCell(c.label); }).join(','));
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i], line = [];
      for (var j = 0; j < columns.length; j++) {
        line.push(csvCell(csvValue(r[columns[j].key], columns[j].type)));
      }
      out.push(line.join(','));
    }
    if (opts.totals) {
      out.push(columns.map(function (c) {
        var t = opts.totals[c.key];
        return t == null ? '' : csvCell(csvValue(t, c.type));
      }).join(','));
    }
    return (opts.bom === false ? '' : '﻿') + out.join('\r\n') + '\r\n';
  }

  // Values keep their type in CSV so spreadsheets can sum them. Money is a
  // plain number; the ETB unit lives in the column heading.
  function csvValue(v, type) {
    if (v == null || v === '') return '';
    switch (type) {
      case 'number':
      case 'money':   return isFinite(Number(v)) ? Number(Number(v).toFixed(2)) : '';
      case 'int':     return isFinite(Number(v)) ? Math.round(Number(v)) : '';
      case 'date':     return fmtDate(v);
      case 'datetime': return fmtDateTime(v);
      case 'bool':     return !!v;
      default:         return v;
    }
  }

  function safeFileName(s) {
    return String(s || 'export')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 80) || 'export';
  }

  /* ---------- part numbers ---------- */
  function normPart(s) {
    return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  return {
    num: num, money: money, intOrDash: intOrDash,
    fmtDate: fmtDate, fmtDateTime: fmtDateTime,
    dayStartISO: dayStartISO, dayEndISO: dayEndISO, periodLabel: periodLabel,
    csvCell: csvCell, csvValue: csvValue, toCsv: toCsv,
    safeFileName: safeFileName, normPart: normPart
  };
});
