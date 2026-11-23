#!/usr/bin/env node
/* StockPilot : independent data export.
 *
 * WHY THIS EXISTS
 *   Supabase's free plan gives you no downloadable database backup, and a
 *   free project is paused after a week without use. This script is your own
 *   copy of the data, under your control, that does not depend on Supabase
 *   keeping anything for you.
 *
 * WHAT IT DOES
 *   Signs in as the OWNER and reads every table through the normal API, so
 *   it needs no special key and no extra software - just Node. Row Level
 *   Security still applies, which is exactly why it must be the owner: the
 *   owner is the only account that can read everything.
 *
 * WHAT IT WRITES
 *   backups/<timestamp>/<table>.json   exact data, for restoring
 *   backups/<timestamp>/<table>.csv    same data, for reading in Excel
 *   backups/<timestamp>/manifest.json  row count and checksum per table
 *
 * USAGE
 *   node scripts/export-tables.js
 *   STOCKPILOT_OWNER_EMAIL=you@shop.com STOCKPILOT_OWNER_PASSWORD=secret \
 *     node scripts/export-tables.js        (for an unattended run)
 *
 * The password is used only to sign in and is never written to disk.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const F = require('../app/lib/format.js');

// Every table worth keeping. Products can be retyped; a year of sales cannot.
const TABLES = [
  'profiles',
  'products',
  'product_barcodes',
  'product_costs',
  'stock_receipts',
  'stock_receipt_items',
  'stock_receipt_item_costs',
  'sales',
  'sale_items',
  'sale_item_costs',
  'stock_movements',
  'audit_log'
];

function readConfig() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY) {
    return {
      url: process.env.SUPABASE_URL.replace(/\/+$/, ''),
      key: process.env.SUPABASE_ANON_KEY
    };
  }
  const file = path.join(__dirname, '..', 'app', 'config.js');
  const src = fs.readFileSync(file, 'utf8');
  const url = /SUPABASE_URL:\s*["']([^"']+)["']/.exec(src);
  const key = /SUPABASE_ANON_KEY:\s*["']([^"']+)["']/.exec(src);
  if (!url || !key) throw new Error('Could not read the Supabase settings from app/config.js');
  if (/YOUR-PROJECT|YOUR-ANON/.test(url[1] + key[1])) {
    throw new Error('app/config.js still holds the placeholder values. Fill it in first (see DEPLOYMENT.md).');
  }
  return { url: url[1].replace(/\/+$/, ''), key: key[1] };
}

// Reads a line. With hidden=true the typed characters are not echoed.
function ask(question, hidden) {
  return new Promise(resolve => {
    const rl = readline.createInterface({
      input: process.stdin, output: process.stdout, terminal: true
    });
    if (hidden) {
      rl._writeToOutput = function (s) {
        if (s.indexOf(question) !== -1) rl.output.write(question);
      };
    }
    rl.question(question, answer => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(String(answer).trim());
    });
  });
}

async function signIn(cfg, email, password) {
  const res = await fetch(cfg.url + '/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email, password: password })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error('Sign-in failed: ' + (body.error_description || body.msg || body.error || res.status));
  }
  return body.access_token;
}

async function fetchTable(cfg, token, table) {
  const out = [];
  const size = 1000;
  for (let from = 0; ; from += size) {
    const res = await fetch(cfg.url + '/rest/v1/' + table + '?select=*', {
      headers: {
        apikey: cfg.key,
        Authorization: 'Bearer ' + token,
        Range: from + '-' + (from + size - 1),
        'Range-Unit': 'items'
      }
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(res.status + ' ' + txt.slice(0, 160));
    }
    const rows = await res.json();
    out.push.apply(out, rows);
    if (rows.length < size) break;
  }
  return out;
}

function toCsvFor(rows) {
  if (!rows.length) return '';
  const keys = Object.keys(rows[0]);
  const cols = keys.map(k => ({ key: k, label: k, type: 'text' }));
  // Nested values (audit_log JSON) are stored as JSON text in the CSV.
  const flat = rows.map(r => {
    const o = {};
    for (const k of keys) {
      const v = r[k];
      o[k] = (v !== null && typeof v === 'object') ? JSON.stringify(v) : v;
    }
    return o;
  });
  return F.toCsv(cols, flat);
}

(async function main() {
  let cfg;
  try { cfg = readConfig(); }
  catch (e) { console.error('\n' + e.message + '\n'); process.exit(1); }

  console.log('StockPilot backup');
  console.log('Project: ' + cfg.url + '\n');

  const email = process.env.STOCKPILOT_OWNER_EMAIL || await ask('Owner email: ');
  const password = process.env.STOCKPILOT_OWNER_PASSWORD || await ask('Owner password: ', true);

  let token;
  try { token = await signIn(cfg, email, password); }
  catch (e) { console.error('\n' + e.message + '\n'); process.exit(1); }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(__dirname, '..', 'backups', stamp);
  fs.mkdirSync(dir, { recursive: true });

  const manifest = { exported_at: new Date().toISOString(), project: cfg.url, tables: {} };
  let total = 0;
  let problems = 0;

  for (const table of TABLES) {
    process.stdout.write('  ' + table.padEnd(26));
    try {
      const rows = await fetchTable(cfg, token, table);
      const json = JSON.stringify(rows, null, 2);
      fs.writeFileSync(path.join(dir, table + '.json'), json);
      fs.writeFileSync(path.join(dir, table + '.csv'), toCsvFor(rows));
      manifest.tables[table] = {
        rows: rows.length,
        sha256: crypto.createHash('sha256').update(json).digest('hex')
      };
      total += rows.length;
      console.log(String(rows.length).padStart(7) + ' rows');
    } catch (e) {
      problems++;
      manifest.tables[table] = { error: e.message };
      console.log('FAILED: ' + e.message);
    }
  }

  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  console.log('\n' + total + ' rows written to ' + dir);
  if (problems) {
    console.log('\n' + problems + ' table(s) failed. If those are the cost tables, you signed in');
    console.log('as someone who is not the owner. Only the owner can export everything.');
    process.exit(2);
  }
  console.log('\nKeep a copy somewhere other than this computer as well:');
  console.log('a cloud drive or a USB stick. See BACKUP_AND_RECOVERY.md.\n');
})().catch(e => { console.error('\nUnexpected failure: ' + e.message + '\n'); process.exit(1); });
