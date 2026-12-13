// Расписание учебного года → предметы и уроки с точными scheduleItemId.
// У каждой недели свой scheduleItemId для каждого урока: ID другой недели подставлять нельзя.
import { EDU_YEAR_START, EDU_YEAR_SWITCH, SCHEDULE_REFRESH_DAYS, SCHEDULE_WEEKS_AHEAD } from './config.js';
import { addDays, daysBetween, isIsoDate, weekday } from './dates.js';
import { lessonCmp, subjectKey } from './models.js';

/** Поля строки расписания, которые хранятся в кэше браузера. */
export const STORED_FIELDS = ['staffId', 'schoolId', 'gradeId', 'subjectId', 'subjectGroupId', 'subjectGroupName',
  'gradeName', 'subjectName', 'lessonDay', 'lesson', 'scheduleItemId'];

export function educationYearStart(today) {
  const y = Number(today.slice(0, 4));
  const year = today >= `${y}-${EDU_YEAR_SWITCH}` ? y : y - 1;
  return `${year}-${EDU_YEAR_START}`;
}

export const monday = (day) => addDays(day, -weekday(day));

export function weekMondays(start, end) {
  const first = monday(start), last = monday(end);
  const out = [];
  for (let i = 0; i <= daysBetween(first, last) / 7; i++) out.push(addDays(first, 7 * i));
  return out;
}

/** Какие недели нужны и какие нужно перекачать (старые берутся из кэша). */
export function weeksPlan(today) {
  const yearStart = educationYearStart(today);
  return {
    yearStart, today,
    weeks: weekMondays(yearStart, addDays(today, 7 * SCHEDULE_WEEKS_AHEAD)),
    refreshFrom: monday(addDays(today, -SCHEDULE_REFRESH_DAYS)),
  };
}

const UUID = /^\{?([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})\}?$/i;
export function normUuid(v) {
  const m = UUID.exec(String(v ?? ''));
  return m ? m.slice(1).join('-').toLowerCase() : null;
}

export function storedRow(r) {
  const out = {};
  for (const k of STORED_FIELDS) out[k] = k === 'scheduleItemId' ? (r[k] || r.objectId || null) : (r[k] ?? null);
  return out;
}

const lessonNumber = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };

/**
 * Сырые строки расписания → список предметов, отсортированный по группе и названию.
 * @returns {{key, grade, title, subjectName, groupName, lessons}[]}
 */
export function buildCatalog(rows) {
  const subjects = new Map();
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    if (!row.staffId || !row.schoolId || !row.gradeId || !row.subjectId) continue;
    const day = String(row.lessonDay ?? '').slice(0, 10);
    if (!isIsoDate(day)) continue;
    const id = normUuid(row.scheduleItemId || row.objectId);
    if (!id) continue;
    const k = subjectKey(row), g = row.subjectGroupName || '';
    if (!subjects.has(k)) {
      const name = row.subjectName || '?';
      subjects.set(k, { key: k, grade: row.gradeName || '?', subjectName: name, groupName: g,
        title: name + (g ? ` (${g})` : ''), lessons: new Map() });
    }
    subjects.get(k).lessons.set(id, { k, day, n: lessonNumber(row.lesson), id, g });
  }
  return [...subjects.values()]
    .map((s) => ({ ...s, lessons: [...s.lessons.values()].sort(lessonCmp) }))
    .sort((a, b) => (a.grade !== b.grade ? (a.grade < b.grade ? -1 : 1) : a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
}

/**
 * Скачать расписание всего года на сервере (для использования без браузера).
 * cache — объект {yearStart, weeks: {monday: {fetched, rows}}}, меняется на месте.
 */
export async function loadYear(api, today, { cache = {}, onProgress, isCancelled } = {}) {
  const plan = weeksPlan(today);
  if (cache.yearStart !== plan.yearStart) { cache.yearStart = plan.yearStart; cache.weeks = {}; }
  cache.weeks ||= {};
  const todo = plan.weeks.filter((w) => !cache.weeks[w] || w >= plan.refreshFrom);
  for (let i = 0; i < todo.length; i++) {
    if (isCancelled?.()) throw new Error('Загрузка расписания остановлена');
    onProgress?.(i, todo.length, todo[i]);
    const rows = await api.weekSchedule(todo[i]);
    cache.weeks[todo[i]] = { fetched: new Date().toISOString(), rows: rows.map(storedRow) };
  }
  return buildCatalog(plan.weeks.flatMap((w) => cache.weeks[w]?.rows || []));
}
