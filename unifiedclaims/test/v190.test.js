'use strict';
// 1.9.0: фильтр по PERIODS и сводная по нескольким полям
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppDatabase } = require('../src/db/appDatabase');
const P = require('../src/core/period');

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uc190-'));
  const file = path.join(dir, 'x.sqlite');
  const db = new AppDatabase(file);
  try { return fn(db, file); } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
function load(db, lines, when) {
  const id = Number(db.db.prepare('INSERT INTO import_batches(file_name,imported_at) VALUES(?,?)').run(`${when}.xlsx`, `${when} 10:00:00`).lastInsertRowid);
  const ct = db.db.prepare('SELECT id FROM contracts').get().id;
  db.db.prepare('DELETE FROM debt_lines').run();
  for (const [period, debt] of lines) db.db.prepare('INSERT INTO debt_lines(contract_id,batch_id,period,service_name,debt,penalty) VALUES(?,?,?,?,?,0)').run(ct, id, period, 'Отопление', debt);
  db.db.prepare('UPDATE contracts SET debt=?,penalty=0 WHERE id=?').run(lines.reduce((a, l) => a + l[1], 0), ct);
  db.takeSnapshot(id);
  return id;
}
function seed(db) {
  const sid = db.saveSupplier({ name: 'ГБУ Тест' });
  const cid = db.saveConsumer({ full_name: 'Иванов Иван' });
  db.db.prepare('INSERT INTO contracts(consumer_id,supplier_id,contract_number,kp_number,debt,penalty) VALUES(?,?,?,?,0,0)').run(cid, sid, 'Д-1', 'К-1');
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const a = load(db, [['01.08.2026', 100], ['01.09.2026', 200]], day(30));
  const b = load(db, [['01.09.2026', 50], ['01.10.2026', 300]], day(1));
  return { a, b };
}

test('1.9.0: разбор PERIODS', () => {
  for (const v of ['01.09.2026', '09.2026', '2026-09-01', 'Сентябрь 2026', '46266']) assert.equal(P.monthKey(v), '2026-09', v);
  assert.equal(P.monthKey('мусор'), 'none');
  assert.deepEqual(P.cleanPeriods(["x' OR 1", '2026-09']), ['2026-09']);
});

test('1.9.0: сравнение, динамика и факты фильтруются по периоду', () => withDb((db) => {
  seed(db);
  const r = db.analyticsCompare({ periods: ['2026-09'] });
  assert.equal(r.summary.from.total, 200);
  assert.equal(r.summary.to.total, 50);
  assert.deepEqual(r.byPeriod.map((x) => x.delta), [-150]);
  assert.deepEqual(db.analyticsCompare({}).byPeriod.map((x) => x.month), ['2026-10', '2026-09', '2026-08']);
  assert.deepEqual(db.analyticsTrend({ periods: ['2026-08'] }).points.map((p) => p.total), [100, 0]);
  const [f] = db.insFacts({ periods: ['2026-09'] });
  assert.equal(f.total, 50);
  assert.equal(f.delta, -150);
  assert.equal(db.insFacts({ periods: ['2025-01'] }).length, 0);
}));

test('1.9.0: несколько строк, столбцов и показателей', () => withDb((db) => {
  seed(db);
  const r = db.insightsPivot({}, { rows: ['supplier', 'period_month'], cols: ['ao', 'period_year'], measures: ['total', 'contracts'] });
  assert.deepEqual(r.rows.map((x) => x.parts), [['ГБУ Тест', '10.2026'], ['ГБУ Тест', '09.2026']]);
  assert.deepEqual(r.rows[0].cells, [300, 1]);
  assert.deepEqual(r.grandTotals, [350, 1]);
  const d = db.insightsDrill({}, { rows: r.rowDims, cols: r.colDims, rowKey: r.rows[1].parts, colKey: r.colParts[0] });
  assert.equal(d.total, 50);
}));

test('1.9.0: периоды последней выгрузки восстанавливаются после обновления, старые помечаются', () => withDb((db) => {
  const { a, b } = seed(db);
  db.db.prepare('DELETE FROM snapshot_lines').run();
  assert.equal(db.ensureBaselineLines(), true);
  const flags = new Map(db.analyticsBatches().map((x) => [x.id, x.has_periods]));
  assert.equal(flags.get(b), 1);
  assert.equal(flags.get(a), 0);
  assert.equal(db.analyticsCompare({ periods: ['2026-09'] }).reason, 'no-periods');
}));
