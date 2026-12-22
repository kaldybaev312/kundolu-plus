// Логика HTTP API без Express — одна и та же на сервере (router.js) и в браузере (browser.js).
// В браузере запросы к Kundoluk идут через вкладку Kundoluk («мост»), если сервер до сайта не достаёт.
import { isIsoDate } from './dates.js';
import { tokenExpiry } from './auth.js';
import { content, lessonCmp, parseKey } from './models.js';
import { buildCatalog, storedRow, weeksPlan } from './schedule.js';
import { loadState } from './journalState.js';
import { autoOffset, buildPlan } from './mapping.js';
import { processLesson, RowConflict } from './filler.js';
import { semesterOf, writeSemester } from './semester.js';
import { autoMarks, loadRange, matchPasted, parseMarkInput, pickSlots, planMarks, writeMarks } from './marks.js';

export class BadRequest extends Error {
  constructor(m) { super(m); this.name = 'BadRequest'; }
}

const UUIDISH = /^[0-9a-f-]{32,36}$/i;
const yearIn = (b) => { const y = parseInt(b.educationYear, 10); if (!(y > 2000 && y < 2100)) throw new BadRequest('Неверный учебный год'); return y; };
const idIn = (v, what) => { const s = String(v || ''); if (!UUIDISH.test(s)) throw new BadRequest('Неверный ID: ' + what); return s; };
function semCtx(b) {
  const ctx = { gradeId: String(b.gradeId || ''), subjectId: String(b.subjectId || ''), semester: parseInt(b.semester, 10), educationYear: parseInt(b.educationYear, 10) };
  if (!UUIDISH.test(ctx.gradeId) || !UUIDISH.test(ctx.subjectId) || ![1, 2].includes(ctx.semester) || !(ctx.educationYear > 2000)) throw new BadRequest('Неверные данные семестра');
  return ctx;
}

export const expires = (t) => tokenExpiry(t)?.toISOString() ?? null;

export function lessonIn(d) {
  if (!d || typeof d !== 'object' || !isIsoDate(d.day)) throw new BadRequest('Неверные данные урока');
  try { parseKey(d.k); } catch { throw new BadRequest('Неверные данные урока'); }
  return { k: String(d.k), day: d.day, n: parseInt(d.n, 10) || 0, id: d.id ? String(d.id) : null, g: d.g ? String(d.g) : '' };
}
const contentIn = (d) => content(d?.topic, d?.task);
const rowsIn = (list) => (Array.isArray(list) ? list : []).map((r) => ({ number: parseInt(r.number, 10), ...contentIn(r) }));

function wantedIn(list) {
  const wanted = {};
  for (const m of Array.isArray(list) ? list : []) {
    if (!m?.studentId) continue;
    try { wanted[String(m.studentId)] = parseMarkInput(m.value); } catch (e) { throw new BadRequest(e.message); }
  }
  return wanted;
}

/** Эндпоинты, которым нужен журнал Kundoluk (свежая сессия + api). */
export const JOURNAL = new Set(['POST /zavuch/grades', 'POST /zavuch/subjects', 'POST /zavuch/grid', 'POST /zavuch/statement', 'POST /semester/list', 'POST /semester/students', 'POST /semester/write', 'GET /week', 'POST /state', 'POST /write', 'POST /marks/grid', 'POST /marks/write', 'POST /marks/range']);

/** ctx: {api, session, body, query, today} */
export const handlers = {
  'POST /refresh': async ({ session }) => { await session.ensureFresh(); return { expires: expires(session.token) }; },

  'POST /zavuch/grades': async ({ api, body, today }) => {
    const educationYear = body.educationYear ? yearIn(body) : semesterOf(today).educationYear;
    return { educationYear, grades: await api.zavuchGrades(educationYear) };
  },
  'POST /zavuch/subjects': async ({ api, body }) => api.groupSubjects(idIn(body.gradeId, 'группы'), yearIn(body)),
  'POST /zavuch/grid': async ({ api, body }) => {
    const semester = parseInt(body.semester, 10);
    if (![1, 2].includes(semester)) throw new BadRequest('Неверный семестр');
    return api.groupGrid(idIn(body.gradeId, 'группы'), idIn(body.subjectId, 'предмета'), semester, yearIn(body));
  },
  'POST /zavuch/statement': async ({ api, body }) => api.groupStatement(idIn(body.gradeId, 'группы'), yearIn(body)),

  'GET /weeks': ({ today }) => weeksPlan(today),

  'GET /week': async ({ api, query }) => {
    if (!isIsoDate(query.date)) throw new BadRequest('Неверная дата');
    return { rows: (await api.weekSchedule(query.date)).map(storedRow) };
  },

  'POST /catalog': ({ body }) => {
    if (!Array.isArray(body.rows)) throw new BadRequest('Неверные данные расписания');
    return { subjects: buildCatalog(body.rows) };
  },

  'POST /state': async ({ api, body, today }) => {
    const lessons = (body.lessons || []).map(lessonIn).sort(lessonCmp);
    const window = await api.editWindow(today);
    return { window, ...(await loadState(api, lessons, today)) };
  },

  'POST /plan': ({ body: b }) => {
    const rows = rowsIn(b.rows), lessons = (b.lessons || []).map(lessonIn);
    const currents = (b.currents || []).map(contentIn), conflicts = (b.conflicts || []).map(Boolean);
    const window = b.window;
    if (!Array.isArray(window) || window.length !== 2 || !window.every(isIsoDate)
      || lessons.length !== currents.length || lessons.length !== conflicts.length
      || rows.some((x) => !Number.isInteger(x.number))) throw new BadRequest('Неверные данные плана');
    const auto = autoOffset(rows, currents);
    const first = b.first === null || b.first === undefined || b.first === '' ? null : parseInt(b.first, 10);
    const offset = Number.isInteger(first) ? first : auto ?? 0;
    return { auto, offset, items: buildPlan(rows, lessons, currents, conflicts, offset, window) };
  },

  /** Записать ОДИН урок. Пакет ведёт страница — поэтому работают прогресс и «Стоп». */
  'POST /write': async ({ api, body: b, today }) => {
    const lesson = lessonIn(b.lesson);
    if (!lesson.id) throw new BadRequest('У урока нет ID — запись невозможна');
    const siblings = (b.siblings || []).map(lessonIn).filter((l) => l.id && l.day === lesson.day);
    const window = await api.editWindow(today);
    return processLesson(api, lesson, siblings, contentIn(b.wanted), Boolean(b.replace) || Boolean(b.clear), window, { clear: Boolean(b.clear) });
  },

  'POST /marks/grid': async ({ api, body }) => {
    const lesson = lessonIn(body.lesson);
    if (!lesson.id) throw new BadRequest('У урока нет ID');
    return api.marksGrid(lesson);
  },

  'POST /marks/plan': ({ body }) => {
    const g = body.grid, lesson = lessonIn(body.lesson);
    if (!g || !Array.isArray(g.students)) throw new BadRequest('Нет списка учеников');
    return { rows: planMarks(g, lesson.id, wantedIn(body.marks), Boolean(body.replace)) };
  },

  'POST /marks/write': async ({ api, body }) => {
    const lesson = lessonIn(body.lesson);
    if (!lesson.id) throw new BadRequest('У урока нет ID — запись невозможна');
    const wanted = wantedIn(body.marks);
    try {
      return await writeMarks(api, lesson, wanted, Boolean(body.replace));
    } catch (e) {
      if (e?.name === 'AuthRequired') throw e;
      const grid = await api.marksGrid(lesson).catch(() => null);
      return { rows: [], grid, stop: true, conflict: e instanceof RowConflict, message: e.message };
    }
  },

  /** Все уроки периода одной таблицей (сетки сайта склеиваются). */
  'POST /marks/range': async ({ api, body }) => {
    const lessons = (body.lessons || []).map(lessonIn).filter((l) => l.id);
    if (!lessons.length) throw new BadRequest('В выбранном периоде нет уроков');
    if (lessons.length > 400) throw new BadRequest('Слишком длинный период');
    return loadRange(api, lessons);
  },

  /** Подбор оценок под итоговую: [{id, existing, empty, take, target}], min, roll. */
  'POST /marks/auto': ({ body: b }) => {
    const min = Math.min(5, Math.max(2, parseInt(b.min, 10) || 3)), max = 5;
    const roll = parseInt(b.roll, 10) || 0;
    const results = (Array.isArray(b.students) ? b.students : []).map((x) => {
      const target = parseInt(x.target, 10);
      if (!(target >= 2 && target <= 5)) return { id: x.id, error: 'итоговая должна быть 2–5' };
      const empty = Math.max(0, Math.min(400, parseInt(x.empty ?? x.slots, 10) || 0));
      const take = Math.max(0, Math.min(empty, parseInt(x.take ?? empty, 10)));
      const slots = pickSlots(empty, Number.isFinite(take) ? take : empty, x.id, roll);
      const existing = (Array.isArray(x.existing) ? x.existing : []).map(Number);
      return { id: x.id, slots, ...autoMarks(existing, slots.length, target,
        { min: Math.min(min, target), max, variety: b.variety !== false, seed: x.id, roll }) };
    });
    return { results };
  },

  // ---- семестровые оценки
  'POST /semester/list': async ({ api, body, today }) => {
    const def = semesterOf(today);
    const ctx = { semester: parseInt(body.semester, 10) || def.semester, educationYear: parseInt(body.educationYear, 10) || def.educationYear };
    if (![1, 2].includes(ctx.semester)) throw new BadRequest('Семестр должен быть 1 или 2');
    return { ...ctx, ...(await api.semesterList(ctx)) };
  },
  'POST /semester/students': async ({ api, body }) => api.semesterStudents(semCtx(body)),
  'POST /semester/write': async ({ api, body }) => {
    const wanted = {};
    for (const m of Array.isArray(body.marks) ? body.marks : []) {
      if (!m?.studentId) continue;
      const v = m.mark === '' || m.mark == null ? null : parseInt(m.mark, 10);
      if (v != null && !(v >= 2 && v <= 5)) throw new BadRequest('Семестровая оценка должна быть 2–5');
      wanted[String(m.studentId)] = v;
    }
    return writeSemester(api, semCtx(body), wanted, Boolean(body.replace));
  },

  'POST /marks/match': ({ body }) => {
    const students = (body.students || []).filter((x) => x?.id).map((x) => ({ id: String(x.id), name: String(x.name || '') }));
    return { rows: matchPasted(body.text || '', students) };
  },
};
