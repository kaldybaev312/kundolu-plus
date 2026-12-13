// Запись тем/ДЗ с проверкой до и после каждого поля.
//
// Правила (из истории проекта):
// * никогда не писать без точного scheduleItemId этой даты;
// * resultCode 0 — не доказательство: после каждого поля журнал перечитывается;
// * если изменилась другая дата или другая пара — остановить весь пакет.
import { ApiError } from './http.js';
import { contentEq, EMPTY, isEmpty, Status, STATUS_TAG } from './models.js';
import { dayConsistent, snapshot } from './journalState.js';
import { changedFields, inWindow, same } from './mapping.js';

/** Журнал неоднозначен для этого урока; ничего не записано. */
export class RowConflict extends Error {
  constructor(m) { super(m); this.name = 'RowConflict'; }
}
/** Что-то отправлено, а результат не тот, что ожидался: остановить всё. */
export class UnsafeWrite extends Error {
  constructor(m) { super(m); this.name = 'UnsafeWrite'; }
}

async function readDay(api, lesson, siblings) {
  const snap = await snapshot(api, lesson);
  const currents = new Map();
  for (const s of siblings) currents.set(s.id, await api.current(s));
  return [snap, currents];
}

/**
 * siblings — все уроки этого предмета в тот же день (включая lesson).
 * @returns {Promise<{current, status}>}
 */
export async function writeLesson(api, lesson, siblings, wanted, allowReplace, { clear = false } = {}) {
  // clear — только для «Вернуть как было»: пустое значение очищает поле. Обычная запись никогда не очищает.
  if (isEmpty(wanted) && !clear) return { current: EMPTY, status: Status.NO_DATA };
  if (!siblings.some((s) => s.id === lesson.id)) siblings = [...siblings, lesson];
  let [before, currents] = await readDay(api, lesson, siblings);
  if (!dayConsistent(before.get(lesson.day), [...currents.values()])) throw new RowConflict('Список тем и тема урока не совпадают');
  const initial = currents.get(lesson.id);
  let current = initial;
  const fields = changedFields(current, wanted, { clear });
  if (!fields.length) return { current, status: Status.MATCH };
  const blocked = fields.filter((f) => current[f] && !allowReplace);
  const todo = fields.filter((f) => !blocked.includes(f));
  if (!todo.length) return { current, status: Status.SKIPPED_REPLACE };

  for (const field of todo) {
    const value = wanted[field];
    let after, afterCurrents;
    try {
      await api.save(lesson, field, value);
      [after, afterCurrents] = await readDay(api, lesson, siblings);
    } catch (e) {
      if (e instanceof ApiError) throw new UnsafeWrite(`Запись отправлена, результат не подтверждён: ${e.message}`);
      throw e;
    }
    const otherDays = new Set([...before.keys(), ...after.keys()]);
    otherDays.delete(lesson.day);
    for (const d of otherDays) {
      const a = before.get(d), b = after.get(d);
      if (!(a && b ? a.equals(b) : !a && !b)) throw new UnsafeWrite('Изменилась другая дата журнала. Проверьте журнал на сайте!');
    }
    for (const [id, c] of currents) {
      if (id !== lesson.id && !contentEq(afterCurrents.get(id), c)) throw new UnsafeWrite('Изменилась другая пара этого дня. Проверьте журнал на сайте!');
    }
    const got = afterCurrents.get(lesson.id);
    const other = field === 'topic' ? 'task' : 'topic';
    if (!(same(got[field], value) && got[other] === current[other])) {
      if (contentEq(got, current)) return { current, status: Status.NOT_APPLIED };
      throw new UnsafeWrite('Неожиданное изменение полей урока');
    }
    if (after.has(lesson.day) && !dayConsistent(after.get(lesson.day), [...afterCurrents.values()])) {
      throw new UnsafeWrite('После записи список тем расходится с уроком');
    }
    before = after; currents = afterCurrents; current = { ...current, [field]: got[field] };
  }

  if (blocked.length) return { current, status: Status.PARTIAL };
  return { current, status: todo.some((f) => initial[f]) ? Status.REPLACED : Status.FILLED };
}

/**
 * Обработать один урок пакета: свежий период → проверки → запись.
 * Возвращает итог; stop: true — пакет нужно прекратить.
 */
export async function processLesson(api, lesson, siblings, wanted, allowReplace, window, { clear = false } = {}) {
  const out = (status, current = EMPTY, message = '') =>
    ({ status, tag: STATUS_TAG[status] || 'neutral', stop: status === Status.ERROR, current, message });
  if (!lesson.id) return out(Status.NO_ID);
  if (!inWindow(lesson.day, window)) return out(Status.CLOSED);
  try {
    const { current, status } = await writeLesson(api, lesson, siblings, wanted, allowReplace, { clear });
    return out(status, current);
  } catch (e) {
    if (e instanceof RowConflict) return out(Status.CONFLICT, EMPTY, e.message);
    if (e?.name === 'AuthRequired') throw e;
    return out(Status.ERROR, EMPTY, e?.message || String(e));
  }
}

/** Пакет целиком (для использования без браузера). Останавливается на первой ошибке. */
export async function runBatch(api, items, allLessons, window, allowReplace, { onProgress, isCancelled } = {}) {
  const results = [];
  for (let n = 0; n < items.length; n++) {
    if (isCancelled?.()) break;
    const { lesson, wanted } = items[n];
    const siblings = allLessons.filter((l) => l.id && l.day === lesson.day);
    const r = await processLesson(api, lesson, siblings, wanted, allowReplace, window);
    results.push({ item: items[n], ...r });
    onProgress?.(n + 1, items.length, results.at(-1));
    if (r.stop) break;
  }
  return results;
}
