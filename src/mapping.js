// Чистая логика: сравнение содержимого, сопоставление строк Excel с уроками, статусы.
import { EMPTY, isEmpty, isWritable, Status, STATUS_TAG } from './models.js';

export const norm = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
export const same = (a, b) => norm(a) === norm(b);

/** Поля, которые Excel заполняет и которые отличаются от журнала. Пустая ячейка Excel журнал не очищает. */
export const changedFields = (current, wanted, { clear = false } = {}) =>
  ['topic', 'task'].filter((f) => (wanted[f] || (clear && current[f])) && !same(wanted[f], current[f]));

export function compare(current, wanted) {
  if (isEmpty(wanted)) return Status.NO_DATA;
  const fields = changedFields(current, wanted);
  if (!fields.length) return Status.MATCH;
  return fields.some((f) => current[f]) ? Status.REPLACE : Status.FILL;
}

export const inWindow = (day, [from, to]) => from <= day && day <= to;

export function evaluate(lesson, row, current, window, conflict = false) {
  if (!lesson) return Status.NO_LESSON;
  const wanted = row || EMPTY;
  if (isEmpty(wanted)) return Status.NO_DATA;
  if (!lesson.id) return Status.NO_ID;
  if (conflict) return Status.CONFLICT;
  if (!inWindow(lesson.day, window)) return Status.CLOSED;
  return compare(current, wanted);
}

/**
 * Сдвиг: строка i ↔ урок i+offset, подобранный по уже заполненным в журнале темам.
 * null — совпадений нет или несколько сдвигов одинаково хороши.
 */
export function autoOffset(rows, currents) {
  const filled = [];
  currents.forEach((c, i) => { if (c.topic) filled.push([i, norm(c.topic)]); });
  if (!filled.length) return null;
  const scores = new Map();
  rows.forEach((row, r) => {
    const topic = norm(row.topic);
    if (!topic) return;
    for (const [i, existing] of filled) if (existing === topic) scores.set(i - r, (scores.get(i - r) || 0) + 1);
  });
  if (!scores.size) return null;
  // Стабильная сортировка по убыванию — как sorted() в Python (порядок первого появления).
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) return null;
  return ranked[0][0];
}

/**
 * Строка i ставится на урок i+offset; строки после последнего урока — «нет урока».
 * rows: {number, topic, task}[]
 */
export function buildPlan(rows, lessons, currents, conflicts, offset, window) {
  const items = [];
  rows.forEach((row, r) => {
    const li = r + offset;
    if (li < 0) return;
    const wanted = { topic: row.topic || '', task: row.task || '' };
    if (li >= lessons.length) {
      items.push(planItem(items.length, null, row.number, wanted, EMPTY, Status.NO_LESSON));
      return;
    }
    const status = evaluate(lessons[li], wanted, currents[li], window, conflicts[li]);
    items.push(planItem(items.length, lessons[li], row.number, wanted, currents[li], status));
  });
  return items;
}

function planItem(index, lesson, row, wanted, current, status) {
  return { index, lesson, row, wanted, current, status, tag: STATUS_TAG[status] || 'neutral', writable: isWritable(status) };
}
