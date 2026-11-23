// Parses every .sql file with the REAL PostgreSQL parser (libpg-query, the
// actual Postgres grammar compiled to a native/wasm module). This catches
// syntax errors before anything is pasted into the Supabase SQL Editor.
// It does NOT validate semantics (missing columns, bad references) - only a
// real database can do that.
const fs = require('fs');
const path = require('path');

(async () => {
  const pg = require('libpg-query');
  const parse = pg.parseQuery || pg.parse;
  const files = process.argv.slice(2);
  if (!files.length) {
    const dirs = ['database', 'database/tests', 'database/migrations'];
    for (const d of dirs) {
      if (!fs.existsSync(d)) continue;
      for (const f of fs.readdirSync(d)) if (f.endsWith('.sql')) files.push(path.join(d, f));
    }
  }
  let bad = 0;
  for (const f of files) {
    const sql = fs.readFileSync(f, 'utf8');
    try {
      const res = await parse(sql);
      const stmts = (res && res.stmts) ? res.stmts.length : (res.parse_tree ? res.parse_tree.stmts.length : '?');
      console.log(`PASS  ${f}  (${stmts} statements parsed)`);
    } catch (e) {
      bad++;
      console.log(`FAIL  ${f}\n      ${e.message}`);
    }
  }
  process.exit(bad ? 1 : 0);
})();
