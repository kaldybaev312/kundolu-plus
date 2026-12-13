// Что уже есть в журнале предмета.
//
// GetTopicsByScheduleJournal отдаёт записи только по датам (без ID урока), а
// GetCurrentTopicAndTaskJournal — один точный урок. День считается надёжным, только если
// оба источника совпадают: мультимножество тем уроков дня = записи на эту дату.
// Это же покрывает несколько пар в один день.
import { content, Counter, EMPTY, isEmpty, lessonCmp } from './models.js';
import { isIsoDate } from './dates.js';
import { educationYearStart } from './schedule.js';

function recordDay(record) {
  const d = String(record?.lessonDay ?? '').slice(0, 10);
  return isIsoDate(d) ? d : null;
}

/** Map<день, Counter> записей подгруппы урока в текущем учебном году. */
export async function snapshot(api, lesson) {
  const yearStart = educationYearStart(lesson.day);
  const out = new Map();
  for (const record of await api.topicList(lesson)) {
    const day = recordDay(record);
    if (!day || day < yearStart || (record.groupName || '') !== (lesson.g || '')) continue;
    if (!out.has(day)) out.set(day, new Counter());
    out.get(day).add(content(record.name, record.taskName));
  }
  return out;
}

export function dayConsistent(listed, currents) {
  // Урок, которого ещё нет в списке (обычно будущий), должен быть пустым.
  if (!listed || listed.total() === 0) return currents.every(isEmpty);
  return listed.equals(new Counter(currents));
}

function referenceLesson(lessons, today) {
  const past = lessons.filter((l) => l.day <= today);
  return past.length ? past.at(-1) : lessons[0];
}

/** Даты журнала, где записей больше, чем известных уроков, остаются «заглушками» — строки Excel не съезжают. */
function withPlaceholders(lessons, snap) {
  const perDay = new Map();
  for (const l of lessons) perDay.set(l.day, (perDay.get(l.day) || 0) + 1);
  const { k, g } = lessons[0];
  const extra = [];
  for (const [day, records] of snap) {
    for (let i = 0; i < records.total() - (perDay.get(day) || 0); i++) extra.push({ k, day, n: 0, id: null, g });
  }
  return [...lessons, ...extra].sort(lessonCmp);
}

/**
 * @returns {Promise<{lessons, currents, conflicts}>}
 */
export async function loadState(api, lessons, today, onProgress) {
  if (!lessons.length) return { lessons: [], currents: [], conflicts: [] };
  lessons = [...lessons].sort(lessonCmp);
  const snap = await snapshot(api, referenceLesson(lessons, today));
  const all = withPlaceholders(lessons, snap);
  const byDay = new Map();
  all.forEach((l, i) => { if (!byDay.has(l.day)) byDay.set(l.day, []); byDay.get(l.day).push(i); });
  const currents = all.map(() => EMPTY);
  const conflicts = all.map(() => false);
  const days = [...byDay.keys()].sort();
  for (let n = 0; n < days.length; n++) {
    const day = days[n], indexes = byDay.get(day);
    onProgress?.(n, days.length, day);
    const listed = snap.get(day);
    const group = indexes.map((i) => all[i]);
    let dayConflict;
    if (group.some((l) => !l.id)) {
      dayConflict = true;
      const values = listed ? listed.elements() : [];
      for (const i of indexes) currents[i] = values.length ? values.shift() : EMPTY;
    } else if (group.length === 1 && listed && listed.total() === 1) {
      currents[indexes[0]] = listed.first();
      dayConflict = false;
    } else {
      const values = [];
      for (const l of group) values.push(await api.current(l));
      indexes.forEach((i, j) => { currents[i] = values[j]; });
      dayConflict = !dayConsistent(listed, values);
    }
    for (const i of indexes) conflicts[i] = dayConflict && Boolean(all[i].id);
  }
  return { lessons: all, currents, conflicts };
}
