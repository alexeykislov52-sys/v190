'use strict';
// 1.10.0: номер договора и КП в сравнении и сводной
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppDatabase } = require('../src/db/appDatabase');

test('1.10.0: сравнение и сводная делятся по номеру договора и КП', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uc1100-'));
  const db = new AppDatabase(path.join(dir, 'x.sqlite'));
  try {
    const sid = db.saveSupplier({ name: 'ГБУ Тест' });
    const cid = db.saveConsumer({ full_name: 'Иванов Иван' });
    const ins = db.db.prepare('INSERT INTO contracts(consumer_id,supplier_id,contract_number,kp_number,debt,penalty) VALUES(?,?,?,?,?,0)');
    ins.run(cid, sid, 'Д-1', 'КП-1', 100); ins.run(cid, sid, 'Д-2', 'КП-2', 200);
    for (const day of [30, 1]) {
      const at = new Date(Date.now() - day * 86400000).toISOString().slice(0, 10);
      const id = Number(db.db.prepare('INSERT INTO import_batches(file_name,imported_at) VALUES(?,?)').run('r.xlsx', `${at} 10:00:00`).lastInsertRowid);
      db.takeSnapshot(id);
      db.db.prepare("UPDATE contracts SET debt=150 WHERE contract_number='Д-1'").run();
    }
    assert.equal(db.analyticsCompare({}).rows.length, 1);
    const r = db.analyticsCompare({ detail: ['contract_number', 'kp_number'] });
    assert.deepEqual(r.rows.map((x) => [x.contract_number, x.kp_number, x.delta_total]).sort(), [['Д-1', 'КП-1', 50], ['Д-2', 'КП-2', 0]]);
    assert.equal(db.analyticsCompare({ detail: ['kp_number'], search: 'кп-2' }).rows.length, 1);
    const p = db.insightsPivot({}, { rows: ['contract_number', 'kp_number'] });
    assert.deepEqual(p.rows.map((x) => x.parts), [['Д-2', 'КП-2'], ['Д-1', 'КП-1']]);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('1.10.1: «Все» — сводная без ограничения строк', () => {
  const { pivot } = require('../src/core/insights');
  const facts = Array.from({ length: 500 }, (_, i) => ({ contract_id: i, consumer_id: i, consumer: `П${i}`, total: 1, debt: 1, penalty: 0, age_days: 0 }));
  assert.equal(pivot(facts, { rows: 'consumer' }).rows.length, 15);
  assert.equal(pivot(facts, { rows: 'consumer', topN: 'all' }).rows.length, 500);
  assert.equal(pivot(facts, { rows: 'ao', cols: 'consumer', topN: 'all' }).colKeys.length, 500);
});

test('1.11.0: изменение долга и пеней раздельно', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uc1110-'));
  const db = new AppDatabase(path.join(dir, 'x.sqlite'));
  try {
    const sid = db.saveSupplier({ name: 'ГБУ Тест' });
    const cid = db.saveConsumer({ full_name: 'Иванов Иван' });
    db.db.prepare("INSERT INTO contracts(consumer_id,supplier_id,contract_number,kp_number,debt,penalty) VALUES(?,?,'1','2',100,10)").run(cid, sid);
    const ct = db.db.prepare('SELECT id FROM contracts').get().id;
    const line = db.db.prepare("INSERT INTO debt_lines(contract_id,period,service_name,debt,penalty) VALUES(?,'01.09.2026','Вода',?,?)");
    const snap = (day, d, p) => {
      db.db.prepare('DELETE FROM debt_lines').run(); line.run(ct, d, p);
      db.db.prepare('UPDATE contracts SET debt=?,penalty=?').run(d, p);
      const at = new Date(Date.now() - day * 86400000).toISOString().slice(0, 10);
      db.takeSnapshot(Number(db.db.prepare('INSERT INTO import_batches(file_name,imported_at) VALUES(?,?)').run('r.xlsx', `${at} 10:00:00`).lastInsertRowid));
    };
    snap(30, 100, 10); snap(1, 70, 25);
    for (const [filter, rows] of [[{}, 'ao'], [{}, 'period_month'], [{ periods: ['2026-09'] }, 'ao']]) {
      assert.deepEqual(db.insightsPivot(filter, { rows, measures: ['delta', 'delta_debt', 'delta_penalty'] }).grandTotals, [-15, -30, 15]);
    }
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
