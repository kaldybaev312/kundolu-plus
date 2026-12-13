// Модели предметной области.
//
// Урок (lesson) — простой объект в том же виде, что ходит между браузером и сервером:
//   { k: 'staff|school|grade|subject|subgroup', day: 'YYYY-MM-DD', n: номер пары, id: scheduleItemId|null, g: подгруппа }
// id === null — «заглушка»: дата есть в журнале, но урока нет в расписании; запись запрещена.
//
// Содержимое (content) — { topic, task }.

export const Status = Object.freeze({
  NO_DATA: 'Нет данных в Excel',
  MATCH: 'Совпадает',
  FILL: 'Заполнить',
  REPLACE: 'Заменить',
  CLOSED: 'Закрыто для редактирования',
  NO_ID: 'Нет ID урока',
  NO_LESSON: 'Нет урока в журнале',
  CONFLICT: 'Конфликт данных — пропущено',
  FILLED: 'Заполнено',
  REPLACED: 'Заменено',
  PARTIAL: 'Заполнено, замена выключена',
  SKIPPED_REPLACE: 'Пропущено: замена выключена',
  NOT_APPLIED: 'Сервер не применил',
  ERROR: 'Ошибка — остановлено',
  PENDING: 'Не обработано',
});

export const STATUS_TAG = Object.freeze({
  [Status.FILL]: 'fill', [Status.REPLACE]: 'replace', [Status.MATCH]: 'match',
  [Status.FILLED]: 'done', [Status.REPLACED]: 'done', [Status.PARTIAL]: 'done',
  [Status.CLOSED]: 'closed', [Status.NO_DATA]: 'closed', [Status.SKIPPED_REPLACE]: 'closed',
  [Status.PENDING]: 'neutral',
  [Status.NO_ID]: 'problem', [Status.NO_LESSON]: 'problem', [Status.CONFLICT]: 'problem',
  [Status.NOT_APPLIED]: 'problem', [Status.ERROR]: 'problem',
});

export const isWritable = (status) => status === Status.FILL || status === Status.REPLACE;

export function content(topic, task) {
  return { topic: String(topic ?? '').trim(), task: String(task ?? '').trim() };
}

export const EMPTY = Object.freeze({ topic: '', task: '' });
export const isEmpty = (c) => !c.topic && !c.task;
export const contentEq = (a, b) => a.topic === b.topic && a.task === b.task;

export function subjectKey(row) {
  return [row.staffId, row.schoolId, row.gradeId, row.subjectId, row.subjectGroupId || ''].join('|');
}

export function parseKey(k) {
  const parts = String(k).split('|');
  if (parts.length !== 5) throw new TypeError('Неверный ключ предмета');
  const [staffId, schoolId, gradeId, subjectId, subjectGroupId] = parts;
  return { staffId, schoolId, gradeId, subjectId, subjectGroupId: subjectGroupId || null };
}

/** Сортировка уроков: дата, пара, id. */
export function lessonCmp(a, b) {
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  if (a.n !== b.n) return a.n - b.n;
  const x = a.id || '', y = b.id || '';
  return x < y ? -1 : x > y ? 1 : 0;
}

// Мультимножество содержимого (аналог Python Counter).
const ck = (c) => JSON.stringify([c.topic, c.task]);

export class Counter {
  constructor(items = []) { this.map = new Map(); items.forEach((c) => this.add(c)); }
  add(c, n = 1) { const k = ck(c); this.map.set(k, (this.map.get(k) || 0) + n); return this; }
  total() { let s = 0; for (const v of this.map.values()) s += v; return s; }
  get size() { return this.map.size; }
  elements() {
    const out = [];
    for (const [k, v] of this.map) { const [topic, task] = JSON.parse(k); for (let i = 0; i < v; i++) out.push({ topic, task }); }
    return out;
  }
  first() { return this.elements()[0]; }
  equals(other) {
    if (!other) return this.total() === 0;
    const keys = new Set([...this.map.keys(), ...other.map.keys()]);
    for (const k of keys) if ((this.map.get(k) || 0) !== (other.map.get(k) || 0)) return false;
    return true;
  }
}

export const counterEq = (a, b) => (a ? a.equals(b) : !b || b.total() === 0);
