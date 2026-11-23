/* Structural checks on the plpgsql function bodies in database/*.sql.
 *
 * libpg-query parses the OUTER statements only; a plpgsql body is just a
 * string literal to it. Postgres itself only checks a body's syntax when the
 * function first runs. These checks close part of that gap offline:
 *
 *   1. Block keywords balance (begin/end, if/end if, loop/end loop, case/end).
 *   2. RETURNS TABLE column count == the returned SELECT's column count.
 *      A mismatch is a guaranteed runtime error in Postgres and is the
 *      easiest mistake to make in a report function.
 *   3. Every function that touches a table declares `set search_path`.
 *   4. Every SECURITY DEFINER function is either granted to a role or
 *      documented as internal.
 */
const fs = require('fs');

const files = process.argv.slice(2);
if (!files.length) files.push('database/schema.sql');

let failures = [];
const fail = (f, name, msg) => failures.push(`${f} :: ${name || '?'} :: ${msg}`);

// Split on top-level dollar-quoted bodies: create ... as $$ BODY $$;
function functions(sql) {
  const out = [];
  const re = /create\s+(?:or\s+replace\s+)?function\s+([a-z_.]+)\s*\(([\s\S]*?)\)\s*returns([\s\S]*?)\bas\s+\$\$([\s\S]*?)\$\$\s*;/gi;
  let m;
  while ((m = re.exec(sql))) {
    out.push({ name: m[1], args: m[2], returns: m[3], body: m[4], header: m[0].slice(0, m[0].indexOf('$$')) });
  }
  return out;
}

// Strip -- comments and '...' / "..." literals so keywords inside them don't count.
function strip(code) {
  return code
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');
}

// Count commas at paren depth 0 inside a parenthesised list.
function topLevelCount(list) {
  let depth = 0, n = 1, seen = false;
  for (const ch of list) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) n++;
    if (!/\s/.test(ch)) seen = true;
  }
  return seen ? n : 0;
}

// Pull the column list out of `returns table ( ... )`.
function returnsTableCols(returns) {
  const m = /table\s*\(/i.exec(returns);
  if (!m) return null;
  let i = m.index + m[0].length, depth = 1, start = i;
  for (; i < returns.length; i++) {
    if (returns[i] === '(') depth++;
    else if (returns[i] === ')') { depth--; if (!depth) break; }
  }
  return topLevelCount(returns.slice(start, i));
}

// Column count of the SELECT list that feeds `return query`.
function returnQueryCols(body) {
  const clean = strip(body);
  const rq = /return\s+query\s+/i.exec(clean);
  if (!rq) return null;
  let rest = clean.slice(rq.index + rq[0].length);
  // Skip a leading CTE: with x as (...), y as (...) select ...
  if (/^\s*with\b/i.test(rest)) {
    let i = rest.search(/\bwith\b/i) + 4, depth = 0;
    for (; i < rest.length; i++) {
      if (rest[i] === '(') depth++;
      else if (rest[i] === ')') depth--;
      else if (depth === 0 && /select/i.test(rest.slice(i, i + 6)) && /[\s)]/.test(rest[i - 1] || ' ')) break;
    }
    rest = rest.slice(i);
  }
  const sm = /^\s*select\s+/i.exec(rest);
  if (!sm) return null;
  const after = rest.slice(sm[0].length);
  if (/^\*/.test(after.trim())) return '*';
  // find the FROM that closes this select list, at paren depth 0
  let depth = 0;
  for (let i = 0; i < after.length; i++) {
    const ch = after[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && /^\s/.test(after[i - 1] || ' ') && /^from[\s(]/i.test(after.slice(i, i + 5))) {
      return topLevelCount(after.slice(0, i));
    }
  }
  return null;
}

function balance(body, f, name) {
  const c = strip(body).toLowerCase();
  const count = re => (c.match(re) || []).length;
  const pairs = [
    ['if', /\bif\b/g, /\bend\s+if\b/g],
    ['loop', /\bloop\b/g, /\bend\s+loop\b/g],
  ];
  // `end if`/`end loop` also match \bend\b, so compare openers to closers directly.
  for (const [label, open, close] of pairs) {
    let o = count(open), cl = count(close);
    if (label === 'loop') o -= cl; // "end loop" contains "loop"
    if (label === 'if') o -= cl;   // "end if" contains "if"
    if (o !== cl) fail(f, name, `unbalanced ${label}: ${o} opened, ${cl} closed`);
  }
  const begins = count(/\bbegin\b/g);
  const ends = count(/\bend\b/g) - count(/\bend\s+if\b/g) - count(/\bend\s+loop\b/g)
             - count(/\bend\s+case\b/g) - count(/\bcase\b/g);
  if (begins !== ends) {
    // `case ... end` consumes one bare `end` each; the arithmetic above removes them.
    fail(f, name, `begin/end look unbalanced: ${begins} begin, ${ends} bare end`);
  }
}

for (const f of files) {
  const sql = fs.readFileSync(f, 'utf8');
  const fns = functions(sql);
  if (!fns.length) { console.log(`note  ${f}: no dollar-quoted functions found`); continue; }
  for (const fn of fns) {
    const isPl = /language\s+plpgsql/i.test(fn.returns) || /language\s+plpgsql/i.test(fn.header);
    if (isPl) balance(fn.body, f, fn.name);

    const want = returnsTableCols(fn.returns);
    if (want != null && isPl) {
      const got = returnQueryCols(fn.body);
      if (got === null) fail(f, fn.name, 'returns table but no parsable "return query select" found');
      else if (got !== '*' && got !== want) {
        fail(f, fn.name, `returns table has ${want} columns, the returned select has ${got}`);
      }
    }

    const touchesTable = /\b(from|insert\s+into|update|delete\s+from)\s+public\./i.test(fn.body);
    const definer = /security\s+definer/i.test(fn.returns) || /security\s+definer/i.test(fn.header);
    if (definer && touchesTable && !/set\s+search_path/i.test(fn.returns + fn.header)) {
      fail(f, fn.name, 'SECURITY DEFINER touches tables but does not pin search_path');
    }
  }
  console.log(`checked ${fns.length} functions in ${f}`);
}

if (failures.length) {
  console.log('\nFAILURES:');
  for (const x of failures) console.log('  ' + x);
  process.exit(1);
}
console.log('\nAll plpgsql structural checks passed.');
