'use strict';
// Период образования задолженности (PERIODS): приведение к месяцу 'ГГГГ-ММ' и подписи.
const NONE = 'none';
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'ма[йя]', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function monthKey(value) {
  const t = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
  const ok = (y, m) => (Number(m) >= 1 && Number(m) <= 12 ? `${y}-${String(Number(m)).padStart(2, '0')}` : NONE);
  let m = /^\d{1,2}\.(\d{1,2})\.(\d{4})/.exec(t); if (m) return ok(m[2], m[1]);
  m = /^(\d{1,2})[./](\d{4})$/.exec(t); if (m) return ok(m[2], m[1]);
  m = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?/.exec(t); if (m) return ok(m[1], m[2]);
  m = /^([а-яё]+)\.?\s+(\d{4})/.exec(t);
  if (m) { const i = MONTHS.findIndex((p) => new RegExp(`^${p}`).test(m[1])); return i < 0 ? NONE : ok(m[2], i + 1); }
  if (/^\d{5}$/.test(t)) { const d = new Date(Date.UTC(1899, 11, 30) + Number(t) * 86400000); return ok(d.getUTCFullYear(), d.getUTCMonth() + 1); }
  return NONE;
}
const monthTitle = (k) => (k === NONE ? 'Без периода' : `${k.slice(5, 7)}.${k.slice(0, 4)}`);
const quarterTitle = (k) => (k === NONE ? 'Без периода' : `${Math.ceil(Number(k.slice(5, 7)) / 3)} кв. ${k.slice(0, 4)}`);
const yearTitle = (k) => (k === NONE ? 'Без периода' : k.slice(0, 4));
/** Только допустимые ключи: значения подставляются в SQL. Пустой список = фильтр выключен. */
const cleanPeriods = (list) => [...new Set((Array.isArray(list) ? list : []).filter((k) => k === NONE || /^\d{4}-(0[1-9]|1[0-2])$/.test(k)))];

module.exports = { NONE, monthKey, monthTitle, quarterTitle, yearTitle, cleanPeriods };
