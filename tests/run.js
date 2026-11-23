/* StockPilot unit tests. Run: npm test
 *
 * These cover the pure logic that export security and report correctness
 * depend on. Everything that needs a database or a browser is covered by
 * database/tests/security_tests.sql and the manual checklist in
 * TEST_REPORT.md instead - this file never pretends to test those.
 */
const F = require('../app/lib/format.js');

let pass = 0, fail = 0;
const failures = [];

function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; return; }
  fail++; failures.push(`${name}\n    got:  ${g}\n    want: ${w}`);
}
function ok(name, cond) { eq(name, !!cond, true); }

/* ---------- CSV formula injection (the security-critical part) ---------- */

eq('csv: plain text untouched', F.csvCell('Brake pad'), 'Brake pad');

eq('csv: leading = is neutralised',
   F.csvCell('=HYPERLINK("http://evil","x")'),
   '"\'=HYPERLINK(""http://evil"",""x"")"');

eq('csv: leading + is neutralised', F.csvCell('+1+1'), "'+1+1");
eq('csv: leading @ is neutralised', F.csvCell('@SUM(A1:A9)'), "'@SUM(A1:A9)");
eq('csv: leading - on TEXT is neutralised', F.csvCell('-cmd|calc'), "'-cmd|calc");
eq('csv: leading tab is neutralised', F.csvCell('\tx'), '"\'\tx"');
eq('csv: leading CR is neutralised', F.csvCell('\rx'), '"\'\rx"');

// A negative NUMBER must stay a number, or spreadsheet totals break.
eq('csv: negative number stays numeric', F.csvCell(-5), '-5');
eq('csv: negative decimal stays numeric', F.csvCell(-12.5), '-12.5');
eq('csv: zero stays numeric', F.csvCell(0), '0');

eq('csv: comma forces quoting', F.csvCell('Pad, front'), '"Pad, front"');
eq('csv: quote is doubled', F.csvCell('12" hose'), '"12"" hose"');
eq('csv: newline forces quoting', F.csvCell('a\nb'), '"a\nb"');
eq('csv: surrounding space is preserved by quoting', F.csvCell(' x '), '" x "');
eq('csv: null is empty', F.csvCell(null), '');
eq('csv: undefined is empty', F.csvCell(undefined), '');
eq('csv: boolean true', F.csvCell(true), 'Yes');
eq('csv: boolean false', F.csvCell(false), 'No');
eq('csv: NaN is empty', F.csvCell(NaN), '');
eq('csv: Infinity is empty', F.csvCell(Infinity), '');

/* ---------- full CSV document ---------- */

const cols = [
  { key: 'part_number', label: 'Part number', type: 'text' },
  { key: 'qty', label: 'Qty', type: 'int' },
  { key: 'price', label: 'Price (ETB)', type: 'money' }
];
const csv = F.toCsv(cols, [
  { part_number: '=BAD()', qty: 3, price: 1234.567 },
  { part_number: 'OK-1', qty: -2, price: 0 }
], { bom: false, totals: { part_number: 'TOTAL', qty: 1, price: 1234.567 } });

eq('toCsv: header row', csv.split('\r\n')[0], 'Part number,Qty,Price (ETB)');
eq('toCsv: dangerous cell neutralised in document', csv.split('\r\n')[1], '\'=BAD(),3,1234.57');
eq('toCsv: negative int stays numeric in document', csv.split('\r\n')[2], 'OK-1,-2,0');
eq('toCsv: totals row is appended', csv.split('\r\n')[3], 'TOTAL,1,1234.57');
ok('toCsv: ends with CRLF', csv.endsWith('\r\n'));
ok('toCsv: BOM added by default', F.toCsv(cols, []).charCodeAt(0) === 0xFEFF);
ok('toCsv: BOM suppressible', F.toCsv(cols, [], { bom: false }).charCodeAt(0) !== 0xFEFF);

// A product named "OK-1" is text starting with a letter, so no apostrophe.
// But a part number literally starting with "-" must be protected.
eq('toCsv: part number starting with dash is neutralised',
   F.toCsv([cols[0]], [{ part_number: '-99' }], { bom: false }).split('\r\n')[1], "'-99");

/* ---------- money and numbers ---------- */

eq('money: thousands and 2dp with currency', F.money(1234.5, 'ETB'), '1,234.50 ETB');
eq('money: zero', F.money(0, 'ETB'), '0.00 ETB');
eq('money: rounds half up at 2dp', F.money(2.345, 'ETB'), '2.35 ETB');
eq('money: null is empty', F.money(null, 'ETB'), '');
eq('money: empty string is empty', F.money('', 'ETB'), '');
eq('money: no currency given', F.money(5, ''), '5.00');
eq('num: integer with 0dp', F.num(1234, 0), '1,234');

/* ---------- dates and the [from, to) window ---------- */

eq('fmtDate: ISO input', F.fmtDate('2026-11-23T09:30:00Z').length, 10);
eq('fmtDate: invalid input is empty', F.fmtDate('not a date'), '');
eq('fmtDate: null is empty', F.fmtDate(null), '');

// dayEndISO must be the START of the NEXT day, so that `occurred_at < p_to`
// still includes everything that happened on the end date itself.
const from = F.dayStartISO('2026-11-23');
const to = F.dayEndISO('2026-11-23');
ok('dayStartISO: parses', !!from);
ok('dayEndISO: parses', !!to);
eq('date window is exactly 24 hours',
   (new Date(to) - new Date(from)) / 3600000, 24);
ok('a sale at 23:59:59 on the end date is inside the window',
   new Date('2026-11-23T23:59:59' + tzSuffix()) < new Date(to));
ok('a sale at 00:00:00 on the next day is outside the window',
   new Date('2026-11-24T00:00:00' + tzSuffix()) >= new Date(to));
eq('dayStartISO: rejects junk', F.dayStartISO('23/11/2026'), null);
eq('dayStartISO: null in, null out', F.dayStartISO(''), null);

function tzSuffix() {
  const off = -new Date('2026-11-23T12:00:00').getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0');
}

eq('periodLabel: both ends', F.periodLabel('2026-11-01', '2026-11-23'), '2026-11-01 to 2026-11-23');
eq('periodLabel: neither end', F.periodLabel(null, null), 'all dates');

/* ---------- file names ---------- */

eq('safeFileName: strips path separators',
   F.safeFileName('../../etc/passwd'), 'etc-passwd');
eq('safeFileName: strips spaces and punctuation',
   F.safeFileName('Sales report 2026/11'), 'Sales-report-2026-11');
eq('safeFileName: empty falls back', F.safeFileName(''), 'export');

/* ---------- part number normalisation ---------- */

eq('normPart: strips dashes and case', F.normPart('04152-yzza1'), '04152YZZA1');
eq('normPart: strips spaces', F.normPart(' 04152 yzza1 '), '04152YZZA1');
eq('normPart: null safe', F.normPart(null), '');

/* ---------- report row helpers used by the export builders ---------- */

eq('csvValue: money rounds to 2dp', F.csvValue(1.005, 'money'), 1);
eq('csvValue: int rounds', F.csvValue(2.6, 'int'), 3);
eq('csvValue: empty stays empty', F.csvValue(null, 'money'), '');

/* ---------- report ---------- */

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.log('\nFAILURES:');
  for (const f of failures) console.log('  ' + f);
  process.exit(1);
}
