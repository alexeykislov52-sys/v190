'use strict';
// Аналитика по выгрузкам: при каждой загрузке реестра сохраняется снимок долга по договорам,
// затем снимки сравниваются между собой, показываются в динамике и сопоставляются с отправкой претензий.

const P = require('../core/period');
const round2 = (n) => Math.round(n * 100) / 100;
const EPS = 0.005;
const RETENTION_DAYS = 366;               // снимки хранятся 1 год
const nameKey = (n) => String(n || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
const OK_BATCH = "coalesce(b.state,'')<>'rolled_back'";

function snapFilter(f, alias = 's') {
  const where = [], args = [];
  if (f.ao !== undefined && f.ao !== null && f.ao !== '') { where.push(`${alias}.ao=?`); args.push(f.ao === '__none__' ? '' : String(f.ao)); }
  if (f.supplierId) { where.push(`${alias}.supplier_id=?`); args.push(Number(f.supplierId)); }
  if (f.district) { where.push(`${alias}.supplier_id IN (SELECT supplier_id FROM supplier_districts WHERE district=?)`); args.push(String(f.district)); }
  return { where, args };
}
const sumTotals = (rows) => ({
  debt: round2(rows.reduce((a, r) => a + r.debt, 0)), penalty: round2(rows.reduce((a, r) => a + r.penalty, 0)),
  total: round2(rows.reduce((a, r) => a + r.debt + r.penalty, 0)),
  debtors: new Set(rows.filter((r) => r.debt + r.penalty > EPS).map((r) => nameKey(r.consumer_name))).size,
});

/** Таблица снимков; при выбранных периодах суммы долга и пеней берутся только по этим месяцам. */
function snapTable(periods) {
  const list = P.cleanPeriods(periods);
  if (!list.length) return 'contract_snapshots';
  const inList = list.map((m) => `'${m}'`).join(',');
  const part = (col) => `(SELECT coalesce(sum(l.${col}),0) FROM snapshot_lines l WHERE l.batch_id=x.batch_id AND l.contract_id=x.contract_id AND l.month IN (${inList})) ${col}`;
  return `(SELECT x.id,x.batch_id,x.contract_id,x.consumer_id,x.consumer_name,x.supplier_id,x.supplier_name,x.ao,x.contract_number,x.kp_number,${part('debt')},${part('penalty')}
    FROM contract_snapshots x WHERE x.batch_id IN (SELECT batch_id FROM snapshot_lines))`;
}

module.exports = {
  /** Строки долга по месяцам PERIODS для снимка загрузки. Остаток без строк услуг попадает в «Без периода». */
  snapshotLines(batchId) {
    this.db.prepare('DELETE FROM snapshot_lines WHERE batch_id=?').run(batchId);
    const acc = new Map();
    const add = (contractId, month, debt, penalty) => {
      const k = `${contractId}|${month}`;
      const x = acc.get(k) || { contractId, month, debt: 0, penalty: 0 };
      x.debt += debt; x.penalty += penalty; acc.set(k, x);
    };
    const sums = new Map();
    for (const l of this.db.prepare('SELECT contract_id, period, debt, penalty FROM debt_lines').all()) {
      add(l.contract_id, P.monthKey(l.period), l.debt, l.penalty);
      const s = sums.get(l.contract_id) || { debt: 0, penalty: 0 };
      s.debt += l.debt; s.penalty += l.penalty; sums.set(l.contract_id, s);
    }
    for (const c of this.db.prepare('SELECT id, debt, penalty FROM contracts').all()) {
      const s = sums.get(c.id) || { debt: 0, penalty: 0 };
      const d = c.debt - s.debt, p = c.penalty - s.penalty;
      if (d > EPS || p > EPS) add(c.id, P.NONE, Math.max(0, d), Math.max(0, p));
    }
    const ins = this.db.prepare('INSERT INTO snapshot_lines(batch_id,contract_id,month,debt,penalty) VALUES(?,?,?,?,?)');
    const known = new Set(this.db.prepare('SELECT contract_id id FROM contract_snapshots WHERE batch_id=?').all(batchId).map((r) => r.id));
    for (const x of acc.values()) if (known.has(x.contractId)) ins.run(batchId, x.contractId, x.month, round2(x.debt), round2(x.penalty));
  },

  /** После обновления программы: периоды восстанавливаются только для последней загрузки и только если её снимок совпадает с текущим долгом. */
  ensureBaselineLines() {
    const b = this.db.prepare("SELECT id FROM import_batches WHERE coalesce(state,'')<>'rolled_back' ORDER BY imported_at DESC, id DESC LIMIT 1").get();
    if (!b || this.db.prepare('SELECT 1 FROM snapshot_lines WHERE batch_id=? LIMIT 1').get(b.id)) return false;
    const snap = this.db.prepare('SELECT contract_id,debt,penalty FROM contract_snapshots WHERE batch_id=?').all(b.id);
    const now = new Map(this.db.prepare('SELECT id,debt,penalty FROM contracts').all().map((c) => [c.id, c]));
    const same = snap.length && snap.every((s) => { const c = now.get(s.contract_id); return c && Math.abs(c.debt - s.debt) <= EPS && Math.abs(c.penalty - s.penalty) <= EPS; });
    if (!same) return false;
    this.tx(() => this.snapshotLines(b.id));
    return true;
  },

  /** Все месяцы PERIODS, встречающиеся в текущем долге и в истории выгрузок (новые сверху). */
  periodList() {
    const set = new Set(this.db.prepare('SELECT DISTINCT month FROM snapshot_lines').all().map((r) => r.month));
    for (const r of this.db.prepare('SELECT DISTINCT period FROM debt_lines').all()) set.add(P.monthKey(r.period));
    return [...set].sort((a, b) => (a === P.NONE) - (b === P.NONE) || b.localeCompare(a)).map((id) => ({ id, title: P.monthTitle(id) }));
  },

  /** Снимок долга по всем договорам для загрузки batchId + очистка снимков старше года. */
  takeSnapshot(batchId) {
    this.db.prepare('DELETE FROM contract_snapshots WHERE batch_id=?').run(batchId);
    this.db.prepare(`INSERT INTO contract_snapshots(batch_id,contract_id,consumer_id,consumer_name,supplier_id,supplier_name,ao,contract_number,kp_number,debt,penalty)
      SELECT ?,ct.id,c.id,c.full_name,s.id,s.name,trim(coalesce(s.ao,'')),ct.contract_number,ct.kp_number,ct.debt,ct.penalty
      FROM contracts ct JOIN consumers c ON c.id=ct.consumer_id JOIN suppliers s ON s.id=ct.supplier_id`).run(batchId);
    this.snapshotLines(batchId);
    this.db.prepare(`DELETE FROM snapshot_lines WHERE batch_id IN (SELECT id FROM import_batches WHERE imported_at < datetime('now', ?))`).run(`-${RETENTION_DAYS} days`);
    this.db.prepare(`DELETE FROM contract_snapshots WHERE batch_id IN (SELECT id FROM import_batches WHERE imported_at < datetime('now', ?))`).run(`-${RETENTION_DAYS} days`);
  },

  /** Для базы, где снимков ещё нет, текущее состояние становится точкой отсчёта последней загрузки. */
  ensureBaselineSnapshot() {
    if (this.db.prepare('SELECT 1 FROM contract_snapshots LIMIT 1').get()) return false;
    const b = this.db.prepare("SELECT id FROM import_batches WHERE coalesce(state,'')<>'rolled_back' ORDER BY imported_at DESC, id DESC LIMIT 1").get();
    if (!b || !this.db.prepare('SELECT 1 FROM contracts LIMIT 1').get()) return false;
    this.takeSnapshot(b.id);
    return true;
  },

  /** Выгрузки, по которым есть снимки (новые сверху). */
  analyticsBatches() {
    return this.db.prepare(`SELECT b.id,b.file_name,b.imported_at,count(s.id) contracts,coalesce(sum(s.debt),0) debt,coalesce(sum(s.penalty),0) penalty,
        count(DISTINCT CASE WHEN s.debt+s.penalty>0 THEN rulower(s.consumer_name) END) debtors,
        EXISTS(SELECT 1 FROM snapshot_lines l WHERE l.batch_id=b.id) has_periods
      FROM import_batches b JOIN contract_snapshots s ON s.batch_id=b.id WHERE ${OK_BATCH} GROUP BY b.id ORDER BY b.imported_at DESC, b.id DESC`).all()
      .map((b) => ({ ...b, debt: round2(b.debt), penalty: round2(b.penalty), total: round2(b.debt + b.penalty) }));
  },

  /** Сравнение двух выгрузок по потребителям: кто появился, погасил, у кого долг вырос или снизился. */
  analyticsCompare(f = {}) {
    const batches = this.analyticsBatches();
    if (batches.length < 2) return { ok: false, reason: 'need-two', batches, rows: [], summary: null, byAo: [], bySupplier: [] };
    const periods = P.cleanPeriods(f.periods);
    const usable = periods.length ? batches.filter((b) => b.has_periods) : batches;
    const toId = Number(f.toBatch) || (usable[0] && usable[0].id), fromId = Number(f.fromBatch) || (usable[1] && usable[1].id);
    if (periods.length && (usable.length < 2 || [toId, fromId].some((id) => batches.some((b) => b.id === id && !b.has_periods)))) return { ok: false, reason: 'no-periods', batches, rows: [], summary: null, byAo: [], bySupplier: [] };
    const meta = (id) => batches.find((b) => b.id === id);
    if (!meta(toId) || !meta(fromId)) return { ok: false, reason: 'bad-batch', batches, rows: [], summary: null, byAo: [], bySupplier: [] };
    const { where, args } = snapFilter(f);
    const load = (id) => this.db.prepare(`SELECT s.consumer_id,s.consumer_name,s.supplier_id,s.supplier_name,s.ao,s.contract_number,s.kp_number,s.debt,s.penalty FROM ${snapTable(periods)} s WHERE s.batch_id=? ${where.length ? 'AND ' + where.join(' AND ') : ''}`).all(id, ...args);
    const A = load(fromId), B = load(toId);
    // признаки «номер договора» и «КП»: строка сравнения делится по ним (внутри потребителя и поставщика)
    const detail = ['contract_number', 'kp_number'].filter((k) => Array.isArray(f.detail) && f.detail.includes(k));
    const keyOf = (r) => [nameKey(r.consumer_name), ...(detail.length ? [r.supplier_id, ...detail.map((k) => String(r[k] || '').trim())] : [])].join('\u0001');
    const q = nameKey(f.search);
    const found = (r) => !q || nameKey(r.consumer_name).includes(q) || detail.some((k) => nameKey(r[k]).includes(q));
    const agg = (rows) => {
      const m = new Map();
      for (const r of rows) {
        const k = keyOf(r);
        const x = m.get(k) || { id: r.consumer_id, name: r.consumer_name, aos: new Set(), suppliers: new Set(), debt: 0, penalty: 0, contract_number: r.contract_number || '', kp_number: r.kp_number || '' };
        x.debt += r.debt; x.penalty += r.penalty; x.aos.add(r.ao || ''); x.suppliers.add(r.supplier_name);
        m.set(k, x);
      }
      return m;
    };
    const mA = agg(A), mB = agg(B);
    const all = [];
    const counts = { new: 0, repaid: 0, grew: 0, fell: 0, same: 0 };
    const amounts = { new: 0, repaid: 0, grew: 0, fell: 0 };
    for (const k of new Set([...mA.keys(), ...mB.keys()])) {
      const a = mA.get(k), b = mB.get(k);
      const tf = round2((a ? a.debt + a.penalty : 0)), tt = round2((b ? b.debt + b.penalty : 0));
      if (tf <= EPS && tt <= EPS) continue;
      const d = round2(tt - tf);
      const status = tf <= EPS ? 'new' : tt <= EPS ? 'repaid' : Math.abs(d) <= EPS ? 'same' : d > 0 ? 'grew' : 'fell';
      counts[status]++;
      if (status !== 'same') amounts[status] += d;
      const src = b || a;
      const aos = [...new Set([...(a ? a.aos : []), ...(b ? b.aos : [])])];
      all.push({
        consumer_id: (b || a).id || null, consumer_name: (b || a).name, ...Object.fromEntries(detail.map((k) => [k, (b || a)[k]])), ao: aos.map((x) => x || 'Без АО').join(', '),
        suppliers: [...new Set([...(a ? a.suppliers : []), ...(b ? b.suppliers : [])])].join(', '),
        debt_from: round2(a ? a.debt : 0), penalty_from: round2(a ? a.penalty : 0), total_from: tf,
        debt_to: round2(b ? b.debt : 0), penalty_to: round2(b ? b.penalty : 0), total_to: tt,
        delta_debt: round2((b ? b.debt : 0) - (a ? a.debt : 0)), delta_penalty: round2((b ? b.penalty : 0) - (a ? a.penalty : 0)), delta_total: d,
        status, in_from: !!a, in_to: !!b, _src: src && src.name,
      });
    }
    for (const k of Object.keys(amounts)) amounts[k] = round2(amounts[k]);
    const group = (field) => {
      const m = new Map();
      const add = (rows, side) => { for (const r of rows) { const key = field === 'ao' ? (r.ao || 'Без АО') : r.supplier_name; const x = m.get(key) || { name: key, from: 0, to: 0 }; x[side] += r.debt + r.penalty; m.set(key, x); } };
      add(A, 'from'); add(B, 'to');
      return [...m.values()].map((x) => ({ name: x.name, from: round2(x.from), to: round2(x.to), delta: round2(x.to - x.from) })).filter((x) => x.from || x.to).sort((p, q) => Math.abs(q.delta) - Math.abs(p.delta));
    };
    const sf = sumTotals(A), st = sumTotals(B);
    const summary = {
      from: sf, to: st, counts, amounts,
      delta: { debt: round2(st.debt - sf.debt), penalty: round2(st.penalty - sf.penalty), total: round2(st.total - sf.total), debtors: st.debtors - sf.debtors },
    };
    // фильтры строк (карточки сводки считаются до них)
    const statuses = Array.isArray(f.status) ? f.status : f.status ? [f.status] : [];
    const minDelta = Math.abs(Number(f.minDelta) || 0);
    const rows = all.filter((r) => found(r) && (!statuses.length || statuses.includes(r.status)) && (!minDelta || Math.abs(r.delta_total) >= minDelta))
      .map(({ _src, ...r }) => r);
    // разбивка по месяцам PERIODS (если периоды сохранены в обеих выгрузках)
    let byPeriod = null;
    if (meta(fromId).has_periods && meta(toId).has_periods) {
      const m = new Map();
      for (const [side, id] of [['from', fromId], ['to', toId]]) {
        const lines = this.db.prepare(`SELECT l.month,s.consumer_name,s.contract_number,s.kp_number,l.debt,l.penalty FROM snapshot_lines l JOIN contract_snapshots s ON s.batch_id=l.batch_id AND s.contract_id=l.contract_id WHERE l.batch_id=? ${where.length ? 'AND ' + where.join(' AND ') : ''}`).all(id, ...args);
        for (const l of lines) {
          if (periods.length && !periods.includes(l.month)) continue;
          if (!found(l)) continue;
          const x = m.get(l.month) || { month: l.month, from: 0, to: 0 };
          x[side] += l.debt + l.penalty; m.set(l.month, x);
        }
      }
      byPeriod = [...m.values()].sort((a, b) => (a.month === P.NONE) - (b.month === P.NONE) || b.month.localeCompare(a.month))
        .map((x) => ({ month: x.month, title: P.monthTitle(x.month), from: round2(x.from), to: round2(x.to), delta: round2(x.to - x.from) }));
    }
    return { ok: true, detail, byPeriod, from: meta(fromId), to: meta(toId), batches, rows, summary, byAo: group('ao'), bySupplier: group('supplier').slice(0, 15) };
  },

  /** Динамика по всем выгрузкам: итоги, количество должников, разбивка по АО. */
  analyticsTrend(f = {}) {
    const { where, args } = snapFilter(f);
    const w = [OK_BATCH, ...where];
    const a = [...args];
    if (f.dateFrom) { w.push('b.imported_at >= ?'); a.push(`${f.dateFrom} 00:00:00`); }
    if (f.dateTo) { w.push('b.imported_at <= ?'); a.push(`${f.dateTo} 23:59:59`); }
    const periods = P.cleanPeriods(f.periods), snaps = snapTable(periods);
    const skipped = periods.length ? this.analyticsBatches().filter((b) => !b.has_periods).length : 0;
    const points = this.db.prepare(`SELECT b.id,b.file_name,b.imported_at,coalesce(sum(s.debt),0) debt,coalesce(sum(s.penalty),0) penalty,count(CASE WHEN s.debt+s.penalty>0 THEN 1 END) contracts,
        count(DISTINCT CASE WHEN s.debt+s.penalty>0 THEN rulower(s.consumer_name) END) debtors
      FROM import_batches b JOIN ${snaps} s ON s.batch_id=b.id WHERE ${w.join(' AND ')} GROUP BY b.id ORDER BY b.imported_at, b.id`).all(...a)
      .map((p, i, arr) => {
        const total = round2(p.debt + p.penalty), prev = i ? round2(arr[i - 1].debt + arr[i - 1].penalty) : null;
        return { ...p, debt: round2(p.debt), penalty: round2(p.penalty), total, delta_total: prev === null ? null : round2(total - prev), delta_pct: prev ? round2(((total - prev) / prev) * 100) : null };
      });
    const rows = this.db.prepare(`SELECT b.id,s.ao,sum(s.debt+s.penalty) total FROM import_batches b JOIN ${snaps} s ON s.batch_id=b.id WHERE ${w.join(' AND ')} GROUP BY b.id,s.ao`).all(...a);
    const aos = [...new Set(rows.map((r) => r.ao || ''))].sort((x, y) => (x === '') - (y === '') || x.localeCompare(y, 'ru', { numeric: true }));
    const aoSeries = {};
    for (const ao of aos) aoSeries[ao || 'Без АО'] = points.map((p) => round2((rows.find((r) => r.id === p.id && (r.ao || '') === ao) || { total: 0 }).total));
    return { points, skipped, aos: aos.map((x) => x || 'Без АО'), aoSeries };
  },

  /**
   * Эффект претензий: долг по договору в последней выгрузке до отправки и в первой выгрузке после «срока» (windowDays дней).
   * outcome: paid — долг погашен/договора нет в реестре, partial — снизился, none — без изменений, grew — вырос, pending — выгрузки после срока ещё нет.
   */
  analyticsEffect(f = {}) {
    const windowDays = Math.max(1, Math.min(365, Number(f.windowDays) || 30));
    const w = ["cl.status='sent'"], a = [];
    if (f.ao !== undefined && f.ao !== null && f.ao !== '') { w.push("trim(coalesce(s.ao,''))=?"); a.push(f.ao === '__none__' ? '' : String(f.ao)); }
    if (f.supplierId) { w.push('ct.supplier_id=?'); a.push(Number(f.supplierId)); }
    if (f.district) { w.push('ct.supplier_id IN (SELECT supplier_id FROM supplier_districts WHERE district=?)'); a.push(String(f.district)); }
    const claims = this.db.prepare(`SELECT cl.id,cl.claim_ref,cl.contract_id,cl.total ctotal,ct.consumer_id,ct.supplier_id,c.full_name consumer_name,s.name supplier_name,trim(coalesce(s.ao,'')) ao,
        ct.contract_number,ct.kp_number,min(se.created_at) sent_at
      FROM claims cl JOIN contracts ct ON ct.id=cl.contract_id JOIN consumers c ON c.id=ct.consumer_id JOIN suppliers s ON s.id=ct.supplier_id
      JOIN sends se ON se.claim_id=cl.id AND se.status IN ('sent','queued','delivered') WHERE ${w.join(' AND ')} GROUP BY cl.id ORDER BY sent_at DESC`).all(...a);
    const periods = P.cleanPeriods(f.periods), snaps = snapTable(periods);
    const linesOnly = periods.length ? 'AND EXISTS(SELECT 1 FROM snapshot_lines l WHERE l.batch_id=b.id)' : '';
    const before = this.db.prepare(`SELECT s.debt+s.penalty t FROM ${snaps} s JOIN import_batches b ON b.id=s.batch_id
      WHERE s.contract_id=? AND b.imported_at<=? AND ${OK_BATCH} ${linesOnly} ORDER BY b.imported_at DESC, b.id DESC LIMIT 1`);
    const afterBatch = this.db.prepare(`SELECT b.id,b.imported_at FROM import_batches b WHERE b.imported_at >= datetime(?, ?) AND ${OK_BATCH}
      AND EXISTS(SELECT 1 FROM contract_snapshots x WHERE x.batch_id=b.id) ${linesOnly} ORDER BY b.imported_at, b.id LIMIT 1`);
    const afterRow = this.db.prepare(`SELECT debt+penalty t FROM ${snaps} s WHERE batch_id=? AND contract_id=?`);
    const q = nameKey(f.search);
    const from = f.sentFrom ? `${f.sentFrom} 00:00:00` : '', to = f.sentTo ? `${f.sentTo} 23:59:59` : '';
    let rows = [];
    for (const c of claims) {
      if (q && !nameKey(c.consumer_name).includes(q)) continue;
      if ((from && c.sent_at < from) || (to && c.sent_at > to)) continue;
      const b = before.get(c.contract_id, c.sent_at);
      // при фильтре по PERIODS учитываются только претензии, у которых на момент отправки был долг за эти месяцы
      if (periods.length && (!b || b.t <= EPS)) continue;
      const tb = round2(b ? b.t : c.ctotal);
      const ab = afterBatch.get(c.sent_at, `+${windowDays} days`);
      let ta = null, outcome = 'pending';
      if (ab) {
        const r = afterRow.get(ab.id, c.contract_id);
        ta = round2(r ? r.t : 0);
        const d = ta - tb;
        outcome = ta <= EPS ? 'paid' : Math.abs(d) <= EPS ? 'none' : d < 0 ? 'partial' : 'grew';
      }
      rows.push({
        claim_id: c.id, claim_ref: c.claim_ref, consumer_id: c.consumer_id, supplier_id: c.supplier_id, consumer_name: c.consumer_name, supplier_name: c.supplier_name, ao: c.ao || 'Без АО',
        contract: `${c.contract_number || '—'} / ${c.kp_number || '—'}`, sent_at: c.sent_at, total_before: tb, total_after: ta,
        delta: ta === null ? null : round2(ta - tb), recovered: ta === null ? null : round2(Math.max(0, tb - ta)), after_date: ab ? ab.imported_at : null, outcome,
      });
    }
    const counts = { paid: 0, partial: 0, none: 0, grew: 0, pending: 0 };
    for (const r of rows) counts[r.outcome]++;
    const evaluated = rows.filter((r) => r.outcome !== 'pending');
    const sumBefore = round2(evaluated.reduce((s, r) => s + r.total_before, 0));
    const recovered = round2(evaluated.reduce((s, r) => s + r.recovered, 0));
    const grouped = (key) => {
      const m = new Map();
      for (const r of rows) {
        const x = m.get(r[key]) || { name: r[key], claims: 0, evaluated: 0, paid: 0, partial: 0, before: 0, recovered: 0 };
        x.claims++;
        if (r.outcome !== 'pending') { x.evaluated++; x.before += r.total_before; x.recovered += r.recovered; if (r.outcome === 'paid') x.paid++; if (r.outcome === 'partial') x.partial++; }
        m.set(r[key], x);
      }
      return [...m.values()].map((x) => ({ ...x, before: round2(x.before), recovered: round2(x.recovered), rate: x.before ? round2((x.recovered / x.before) * 100) : null })).sort((p, q) => q.recovered - p.recovered);
    };
    const summary = { windowDays, claims: rows.length, counts, evaluated: evaluated.length, sumBefore, recovered, rate: sumBefore ? round2((recovered / sumBefore) * 100) : null, byAo: grouped('ao'), bySupplier: grouped('supplier_name').slice(0, 15) };
    if (f.outcome) { const set = Array.isArray(f.outcome) ? f.outcome : [f.outcome]; rows = rows.filter((r) => set.includes(r.outcome)); }
    return { rows, summary };
  },
};
