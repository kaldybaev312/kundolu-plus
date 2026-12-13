// Оценки и пропуски.
//
//   POST journal/GetJournalStudentsDataGridListPaged
//        {input: {scheduleItemId, gradeId, subjectId, staffId, schoolId}, loadOptions: {take, skip}}
//        → data[]: {objectId (= studentId), studentFullName, averageMark,
//                   markDetails[]: {lessonDay 'dd.mm.yyyy', mark, customMark, absent, scheduleItemId},
//                   scheduleItems[]: {scheduleItemId, lessonDay, lesson, bell}}
//   POST journal/NewMarkItemsJournal
//        {Items: [{objectId: null, schoolId, staffId, studentId, scheduleItemId, gradeId, subjectId,
//                  mark, markType: 'general', absent, customMark: null, note: '', concurrencyToken: 0}]}
//
// Правило то же, что для тем: ответ resultCode 0 — не доказательство. До и после записи
// сетка перечитывается; если изменилось что-то кроме нужных ячеек — пакет останавливается.
import { ApiError } from './http.js';
import { isIsoDate } from './dates.js';
import { parseKey } from './models.js';
import { RowConflict, UnsafeWrite } from './filler.js';

export const MarkStatus = Object.freeze({
  FILL: 'Поставить',
  REPLACE: 'Заменить',
  MATCH: 'Совпадает',
  NO_INPUT: 'Без изменений',
  SKIPPED_REPLACE: 'Замена выключена',
  MULTIPLE: 'Несколько оценок — пропущено',
  FILLED: 'Поставлено',
  REPLACED: 'Заменено',
  NOT_APPLIED: 'Сервер не применил',
  ERROR: 'Ошибка — остановлено',
});

export const MARK_TAG = Object.freeze({
  [MarkStatus.FILL]: 'fill', [MarkStatus.REPLACE]: 'replace', [MarkStatus.MATCH]: 'match',
  [MarkStatus.NO_INPUT]: 'closed', [MarkStatus.SKIPPED_REPLACE]: 'closed',
  [MarkStatus.MULTIPLE]: 'problem', [MarkStatus.FILLED]: 'done', [MarkStatus.REPLACED]: 'done',
  [MarkStatus.NOT_APPLIED]: 'problem', [MarkStatus.ERROR]: 'problem',
});

// ------------------------------------------------------------ значения
/** Оценка: {mark: 1..5 | 0, absent: bool, custom: string|null}. Пропуск — {mark: 0, absent: true}. */
export function markValue(d) {
  const absent = Boolean(d?.absent);
  const mark = Number.isFinite(Number(d?.mark)) ? Number(d.mark) : 0;
  return { mark: absent ? 0 : mark, absent, custom: d?.customMark ?? d?.custom ?? null };
}

export const markText = (v) => (!v ? '' : v.absent ? 'Н' : v.custom ? String(v.custom) : v.mark ? String(v.mark) : '');
const markKey = (v) => (v.absent ? 'Н' : v.custom ? 'c:' + v.custom : String(v.mark));
const listKey = (list) => (list || []).map(markKey).sort().join(',');

const ABSENT_WORDS = new Set(['н', 'нб', 'n', 'ж', 'жок', 'отс', 'н/б']);

/** Ввод пользователя → оценка; '' → null (не менять). Неверный ввод — исключение. */
export function parseMarkInput(s) {
  const t = String(s ?? '').trim().toLowerCase();
  if (!t) return null;
  if (ABSENT_WORDS.has(t)) return { mark: 0, absent: true, custom: null };
  if (/^[1-5]$/.test(t)) return { mark: Number(t), absent: false, custom: null };
  throw new RangeError(`Неверная оценка: «${s}» (нужно 1–5 или Н)`);
}

const ruDate = (s) => {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})/.exec(String(s ?? ''));
  const iso = m ? `${m[3]}-${m[2]}-${m[1]}` : String(s ?? '').slice(0, 10);
  return isIsoDate(iso) ? iso : null;
};

// ------------------------------------------------------------ сетка
/**
 * Ответ сайта → {columns: [{id, day, n, bell}], students: [{id, name, average, marks: {scheduleItemId: [value]}}]}
 */
export function parseGrid(result) {
  const data = Array.isArray(result) ? result : result?.data;
  if (!Array.isArray(data)) throw new ApiError('Неизвестный формат списка учеников');
  const columns = new Map();
  const students = [];
  for (const s of data) {
    if (!s || typeof s !== 'object' || !s.objectId) continue;
    for (const c of Array.isArray(s.scheduleItems) ? s.scheduleItems : []) {
      const day = ruDate(c?.lessonDay);
      if (c?.scheduleItemId && day && !columns.has(c.scheduleItemId)) {
        columns.set(c.scheduleItemId, { id: c.scheduleItemId, day, n: parseInt(c.lesson, 10) || 0, bell: c.bell || '' });
      }
    }
    const marks = {};
    for (const m of Array.isArray(s.markDetails) ? s.markDetails : []) {
      if (!m?.scheduleItemId) continue;
      (marks[m.scheduleItemId] ||= []).push(markValue(m));
    }
    students.push({ id: s.objectId, name: String(s.studentFullName || '').trim() || '?', average: s.averageMark ?? null, marks });
  }
  const cols = [...columns.values()].sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.n - b.n));
  return { columns: cols, students };
}

export function gridBody(lesson, take = 2000) {
  if (!lesson?.id) throw new ApiError('У урока нет ID');
  const key = parseKey(lesson.k);
  return {
    input: { scheduleItemId: lesson.id, gradeId: key.gradeId, subjectId: key.subjectId, staffId: key.staffId, schoolId: key.schoolId },
    loadOptions: { take, skip: 0 },
  };
}

export function markItem(lesson, studentId, value, markType = 'general') {
  const key = parseKey(lesson.k);
  return {
    objectId: null, schoolId: key.schoolId, staffId: key.staffId, studentId, scheduleItemId: lesson.id,
    gradeId: key.gradeId, subjectId: key.subjectId, mark: value.absent ? 0 : value.mark, markType,
    absent: Boolean(value.absent), customMark: null, note: '', concurrencyToken: 0,
  };
}

// ------------------------------------------------------------ план
/**
 * wanted: {studentId: value|null}. Возвращает строку на каждого ученика.
 */
export function planMarks(grid, scheduleItemId, wanted, allowReplace) {
  return grid.students.map((st) => {
    const current = st.marks[scheduleItemId] || [];
    const want = wanted[st.id] ?? null;
    let status;
    if (!want) status = MarkStatus.NO_INPUT;
    else if (current.length > 1) status = MarkStatus.MULTIPLE;
    else if (current.length === 1 && markKey(current[0]) === markKey(want)) status = MarkStatus.MATCH;
    else if (current.length === 1) status = allowReplace ? MarkStatus.REPLACE : MarkStatus.SKIPPED_REPLACE;
    else status = MarkStatus.FILL;
    return { studentId: st.id, name: st.name, current, wanted: want, status, tag: MARK_TAG[status] };
  });
}

// ------------------------------------------------------------ запись
function changedCells(before, after, targets, scheduleItemId) {
  const a = new Map(after.students.map((s) => [s.id, s]));
  const problems = [];
  for (const s of before.students) {
    const t = a.get(s.id);
    if (!t) { problems.push(`${s.name}: пропал из списка`); continue; }
    const sids = new Set([...Object.keys(s.marks), ...Object.keys(t.marks)]);
    for (const sid of sids) {
      if (targets.has(s.id) && sid === scheduleItemId) continue;
      if (listKey(s.marks[sid]) !== listKey(t.marks[sid])) {
        const col = before.columns.find((c) => c.id === sid) || after.columns.find((c) => c.id === sid);
        problems.push(`${s.name}${col ? ', ' + col.day.split('-').reverse().join('.') : ''}: изменилась чужая оценка`);
      }
    }
  }
  return problems;
}

/**
 * Записать оценки одного урока.
 * Пустые ячейки — пачками; замены — по одной с проверкой после каждой: если сайт вместо замены
 * добавит вторую оценку, это обнаружится на первом ученике, и остальные не будут отправлены.
 * @param api {marksGrid(lesson), saveMarks(items)}
 * @param wanted {studentId: value|null}
 * @returns {Promise<{rows, grid, stop, message}>}
 */
export async function writeMarks(api, lesson, wanted, allowReplace, { chunk = 50 } = {}) {
  let before = await api.marksGrid(lesson);
  if (!before.columns.some((c) => c.id === lesson.id)) throw new RowConflict('Этого урока нет в журнале оценок');
  const unknown = Object.keys(wanted).filter((id) => wanted[id] && !before.students.some((s) => s.id === id));
  if (unknown.length) throw new RowConflict('Часть учеников не найдена в журнале — обновите список');
  const rows = planMarks(before, lesson.id, wanted, allowReplace);
  const fills = rows.filter((r) => r.status === MarkStatus.FILL);
  const replaces = rows.filter((r) => r.status === MarkStatus.REPLACE);
  const phases = [];
  for (let i = 0; i < fills.length; i += chunk) phases.push(fills.slice(i, i + chunk));
  for (const r of replaces) phases.push([r]);
  const result = new Map(rows.map((r) => [r.studentId, r]));
  const problems = [];
  let sendError = null;

  for (const phase of phases) {
    try {
      await api.saveMarks(phase.map((r) => markItem(lesson, r.studentId, r.wanted)));
    } catch (e) {
      if (e?.name === 'AuthRequired') throw e;
      sendError = e; // часть могла записаться — перечитываем и показываем правду
    }
    let after;
    try { after = await api.marksGrid(lesson); } catch (e) {
      throw new UnsafeWrite(`Оценки отправлены, результат не подтверждён: ${e.message}`);
    }
    const targets = new Set(phase.map((r) => r.studentId));
    problems.push(...changedCells(before, after, targets, lesson.id));
    const byId = new Map(after.students.map((s) => [s.id, s]));
    for (const r of phase) {
      const got = byId.get(r.studentId)?.marks[lesson.id] || [];
      let status;
      if (got.length === 1 && markKey(got[0]) === markKey(r.wanted)) status = r.current.length ? MarkStatus.REPLACED : MarkStatus.FILLED;
      else if (listKey(got) === listKey(r.current)) status = MarkStatus.NOT_APPLIED;
      else { status = MarkStatus.ERROR; problems.push(`${r.name}: стало «${got.map(markText).join(', ') || 'пусто'}» вместо «${markText(r.wanted)}»`); }
      result.set(r.studentId, { ...r, current: got, status, tag: MARK_TAG[status] });
    }
    before = after;
    if (problems.length || sendError) break;
  }
  const stop = problems.length > 0 || Boolean(sendError);
  const message = [sendError ? `Сайт ответил ошибкой: ${sendError.message}` : '', ...problems,
    stop && phases.length > 1 ? 'Остальные оценки не отправлялись.' : ''].filter(Boolean).join('\n');
  return { rows: rows.map((r) => result.get(r.studentId)), grid: before, stop, message };
}

// ------------------------------------------------------------ вставка из Excel
export const normName = (s) => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-яөүңәһіїұқғ\s-]/gi, ' ')
  .replace(/\s+/g, ' ').trim();

/** Строки «ФИО ⇥ оценка» (копия из Excel, через ; или пробел) → сопоставление с учениками журнала. */
export function matchPasted(text, students) {
  const list = students.map((s) => ({ ...s, n: normName(s.name) }));
  const out = [];
  String(text ?? '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/^\s*\d+[.)]?\s+/, '').trim();
    if (!line) return;
    const m = /^(.*?)[\t;,| ]+([1-5]|н\/б|нб|н|n|ж|жок|отс)\s*$/i.exec(line);
    if (!m) { out.push({ line: i + 1, text: raw.trim(), studentId: null, problem: 'нет оценки в конце строки' }); return; }
    const name = normName(m[1]);
    let value;
    try { value = parseMarkInput(m[2]); } catch (e) { out.push({ line: i + 1, text: raw.trim(), studentId: null, problem: e.message }); return; }
    const words = name.split(' ');
    const candidates = [
      list.filter((s) => s.n === name),
      list.filter((s) => s.n.startsWith(name + ' ') || s.n === name),
      words.length >= 2 ? list.filter((s) => s.n.split(' ').slice(0, 2).join(' ') === words.slice(0, 2).join(' ')) : [],
      words.length === 1 ? list.filter((s) => s.n.split(' ')[0] === name) : [],
    ];
    const hit = candidates.find((c) => c.length === 1)?.[0];
    const many = candidates.some((c) => c.length > 1);
    out.push({ line: i + 1, text: raw.trim(), value, studentId: hit?.id ?? null, matchedName: hit?.name ?? null,
      problem: hit ? null : many ? 'несколько похожих учеников' : 'ученик не найден' });
  });
  const seen = new Map();
  for (const r of out) {
    if (!r.studentId) continue;
    if (seen.has(r.studentId)) { r.problem = `повтор строки ${seen.get(r.studentId)}`; r.studentId = null; } else seen.set(r.studentId, r.line);
  }
  return out;
}

// ------------------------------------------------------------ период целиком
/**
 * Сетка сайта отдаёт только уроки рядом с выбранным. Чтобы получить весь период,
 * запрашиваем сетку по первому ещё не покрытому уроку, пока не покроем все.
 * @returns {Promise<{columns, students, requests}>}
 */
export async function loadRange(api, lessons, { onProgress } = {}) {
  const wanted = [...lessons].filter((l) => l.id).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.n - b.n));
  const ids = new Set(wanted.map((l) => l.id));
  const covered = new Set();
  const students = new Map();
  const columns = new Map();
  let requests = 0;
  for (const l of wanted) {
    if (covered.has(l.id)) continue;
    onProgress?.(covered.size, wanted.length, l.day);
    const g = await api.marksGrid(l);
    requests++;
    covered.add(l.id); // даже если сайт не вернул этот урок — не зацикливаться
    const got = g.columns.filter((c) => ids.has(c.id) && !columns.has(c.id));
    for (const c of got) { columns.set(c.id, c); covered.add(c.id); }
    for (const s of g.students) {
      if (!students.has(s.id)) students.set(s.id, { id: s.id, name: s.name, marks: {} });
      const t = students.get(s.id);
      for (const c of got) if (s.marks[c.id]) t.marks[c.id] = s.marks[c.id];
    }
  }
  // Урок из расписания, которого сайт не показал ни в одной сетке, всё равно нужен как столбец.
  for (const l of wanted) if (!columns.has(l.id)) columns.set(l.id, { id: l.id, day: l.day, n: l.n, bell: '', missing: true });
  const cols = [...columns.values()].sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.n - b.n));
  return { columns: cols, students: [...students.values()], requests };
}

// ------------------------------------------------------------ подбор оценок под итоговую
function rng(seedText) {
  let h = 2166136261;
  for (const ch of String(seedText)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => { h += 0x6d2b79f5; let t = h; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Средняя → итоговая (2,5 → 3; 3,5 → 4; 4,5 → 5). */
export const roundMark = (avg) => Math.floor(avg + 0.5 + 1e-9);

/**
 * Подобрать `slots` оценок вразброс так, чтобы средняя вместе с уже стоящими (existing)
 * округлялась до target. Ровно target не нужен: 3, 4, 3 (= 3,33) — тоже итог 3.
 * seed + roll: одинаковые — одинаковый результат; другой roll — другой вариант.
 * @returns {{marks: number[], average: number|null, final: number|null, reachable: boolean}}
 */
export function autoMarks(existing, slots, target, { min = 3, max = 5, variety = true, seed = '', roll = 0 } = {}) {
  const E = existing.filter((x) => Number.isFinite(x) && x >= 1 && x <= 5);
  const sumE = E.reduce((a, b) => a + b, 0);
  const total = E.length + slots;
  if (!slots) {
    const avg = E.length ? sumE / E.length : null;
    return { marks: [], average: avg, final: avg === null ? null : roundMark(avg), reachable: avg !== null && roundMark(avg) === target };
  }
  const rand = rng(`${seed}|${target}|${roll}`);
  // Допустимая сумма новых оценок: средняя в [target−0,5; target+0,5), с запасом 0,05 от границ округления.
  const lo = Math.max(slots * min, Math.ceil((target - 0.45) * total - sumE - 1e-9));
  const hi = Math.min(slots * max, Math.floor((target + 0.45) * total - sumE + 1e-9));
  const ideal = Math.min(slots * max, Math.max(slots * min, Math.round(target * total - sumE)));
  let marks;
  if (lo > hi || !variety) {
    // Недостижимо (или разброс выключен) — как можно ближе к цели, ровно.
    const base = Math.floor(ideal / slots), extra = ideal - base * slots;
    marks = Array.from({ length: slots }, (_, i) => base + (i < extra ? 1 : 0));
  } else {
    // Случайные оценки вокруг итога: чаще сам итог, реже ±1, иногда ±2.
    const pick = () => {
      const x = rand();
      const d = x < 0.45 ? 0 : x < 0.7 ? 1 : x < 0.92 ? -1 : x < 0.96 ? 2 : -2;
      return Math.min(max, Math.max(min, target + d));
    };
    marks = Array.from({ length: slots }, pick);
    // Подгоняем сумму в допустимый коридор, меняя случайные оценки на ±1.
    let sum = marks.reduce((a, b) => a + b, 0), guard = 0;
    const goal = lo + Math.floor(rand() * (hi - lo + 1)); // случайная точка коридора — средняя не всегда одна и та же
    while (sum !== goal && guard++ < 1000) {
      const i = Math.floor(rand() * slots);
      if (sum < goal && marks[i] < max) { marks[i]++; sum++; } else if (sum > goal && marks[i] > min) { marks[i]--; sum--; }
    }
  }
  for (let i = marks.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [marks[i], marks[j]] = [marks[j], marks[i]]; }
  const average = (sumE + marks.reduce((a, b) => a + b, 0)) / total;
  return { marks, average, final: roundMark(average), reachable: roundMark(average) === target };
}

/**
 * Какие из пустых ячеек занять: период делится на `take` равных частей, в каждой — случайный урок.
 * Так оценки идут по всему периоду, но у каждого ученика на свои даты.
 */
export function pickSlots(emptyCount, take, seed = '', roll = 0) {
  if (take >= emptyCount) return [...Array(emptyCount).keys()];
  const rand = rng(`slots|${seed}|${roll}`);
  const out = [];
  for (let i = 0; i < take; i++) {
    const from = Math.floor((i * emptyCount) / take), to = Math.floor(((i + 1) * emptyCount) / take);
    out.push(from + Math.floor(rand() * Math.max(1, to - from)));
  }
  return out;
}

/** Какие из пустых ячеек занять, если ставим не во все: равномерно по периоду. */
export function spreadSlots(emptyCount, take) {
  if (take >= emptyCount) return [...Array(emptyCount).keys()];
  return Array.from({ length: take }, (_, i) => Math.floor(((i + 0.5) * emptyCount) / take));
}
