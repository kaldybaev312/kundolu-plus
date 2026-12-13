// Даты — строки 'YYYY-MM-DD' (их можно сравнивать как строки). Вся арифметика в UTC.
import { LOCAL_OFFSET_HOURS } from './config.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s) {
  if (typeof s !== 'string' || !ISO.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0 = понедельник … 6 = воскресенье (как Python date.weekday()). */
export function weekday(iso) {
  return (new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7;
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
}

export function todayLocal(now = new Date()) {
  return new Date(now.getTime() + LOCAL_OFFSET_HOURS * 3_600_000).toISOString().slice(0, 10);
}

export function fmt(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}
