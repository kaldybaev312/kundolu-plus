// Семестровые оценки (раздел сайта «Семестровые оценки», /mon/uas/semestermark…).
//   POST unilesson/getMyGradeSemesterMarkList   {semester, educationYear}
//        → {items: [{gradeId, gradeName, subjectId, subjectName, subjectGroupId, status, markedCount, totalStudents}], canGiveSemesterMark}
//   POST unilesson/getSemesterMarkStudentList   {gradeId, subjectId, semester, educationYear}
//        → {students: [{studentId, studentName, semesterMark, semesterMarkId, customMark, semesterAvg, journalMarkCount, hasSemesterMark}],
//           semesterStartDate, semesterEndDate, canSetSemesterMark, ...}
//   POST unilesson/newSemesterMarkItems         {items: [{objectId?, gradeId, studentFullName, subjectId, studentId, semester,
//                                                          semesterMark, semesterAvg?, customMark?, educationYear}]}
//        → {successCount, failCount, errors}. С objectId — исправление, без — новая.
// educationYear — год окончания учебного года (2026–2027 → 2027).
import { ApiError } from './http.js';
import { UnsafeWrite } from './filler.js';

export const SemStatus = Object.freeze({
  FILL: 'Поставить', REPLACE: 'Заменить', MATCH: 'Совпадает', NO_INPUT: 'Без изменений',
  SKIPPED_REPLACE: 'Замена выключена', FILLED: 'Поставлено', REPLACED: 'Заменено',
  NOT_APPLIED: 'Сервер не применил', ERROR: 'Ошибка — остановлено',
});
export const SEM_TAG = Object.freeze({
  [SemStatus.FILL]: 'fill', [SemStatus.REPLACE]: 'replace', [SemStatus.MATCH]: 'match', [SemStatus.NO_INPUT]: 'closed',
  [SemStatus.SKIPPED_REPLACE]: 'closed', [SemStatus.FILLED]: 'done', [SemStatus.REPLACED]: 'done',
  [SemStatus.NOT_APPLIED]: 'problem', [SemStatus.ERROR]: 'problem',
});

/** Учебный год и семестр по дате: сентябрь–декабрь → 1, январь–июль → 2. */
export function semesterOf(today) {
  const y = +today.slice(0, 4), m = +today.slice(5, 7);
  return m >= 8 ? { semester: 1, educationYear: y + 1 } : { semester: 2, educationYear: y };
}

/** Средняя → предлагаемая семестровая (4,5 → 5; 3,49 → 3). Нет оценок — нет предложения. */
export const suggestMark = (avg, count = 1) => (avg == null || !(count > 0) || !Number.isFinite(+avg) ? null
  : Math.min(5, Math.max(2, Math.floor(+avg + 0.5 + 1e-9))));

const markOk = (v) => Number.isInteger(v) && v >= 2 && v <= 5;

export function normStudents(r) {
  const list = Array.isArray(r?.students) ? r.students : null;
  if (!list) throw new ApiError('Неизвестный формат списка семестровых оценок');
  return {
    students: list.filter((s) => s && s.studentId).map((s) => ({
      id: String(s.studentId), name: String(s.studentName || '').trim(),
      mark: s.semesterMark == null ? null : +s.semesterMark, markId: s.semesterMarkId || null,
      custom: s.customMark ?? null, avg: s.semesterAvg == null ? null : +s.semesterAvg,
      count: +s.journalMarkCount || 0, has: Boolean(s.hasSemesterMark),
    })),
    start: r.semesterStartDate || null, end: r.semesterEndDate || null,
    canSet: r.canSetSemesterMark !== false, total: r.totalStudents ?? list.length,
    gradeName: r.gradeName || '', subjectName: r.subjectName || '',
  };
}

export function planSemester(list, wanted, allowReplace) {
  return list.students.map((s) => {
    const want = wanted[s.id] ?? null;
    let status;
    if (want == null) status = SemStatus.NO_INPUT;
    else if (s.mark === want) status = SemStatus.MATCH;
    else if (s.mark != null) status = allowReplace ? SemStatus.REPLACE : SemStatus.SKIPPED_REPLACE;
    else status = SemStatus.FILL;
    return { studentId: s.id, name: s.name, current: s.mark, wanted: want, status, tag: SEM_TAG[status] };
  });
}

/**
 * Записать семестровые оценки одного предмета группы.
 * ctx: {gradeId, subjectId, semester, educationYear}; wanted: {studentId: 2..5}
 * Перед записью и после неё список перечитывается: у нужных студентов — нужная оценка,
 * у остальных ничего не изменилось. Иначе — stop с объяснением.
 */
export async function writeSemester(api, ctx, wanted, allowReplace) {
  for (const v of Object.values(wanted)) if (v != null && !markOk(v)) throw new ApiError('Семестровая оценка должна быть 2–5');
  const before = await api.semesterStudents(ctx);
  if (!before.canSet) return { rows: [], list: before, stop: true, message: 'Сайт сейчас не разрешает ставить семестровые оценки по этому предмету' };
  const unknown = Object.keys(wanted).filter((id) => wanted[id] != null && !before.students.some((s) => s.id === id));
  if (unknown.length) return { rows: [], list: before, stop: true, message: 'Часть студентов не найдена в списке — обновите' };
  const rows = planSemester(before, wanted, allowReplace);
  const todo = rows.filter((r) => r.status === SemStatus.FILL || r.status === SemStatus.REPLACE);
  if (!todo.length) return { rows, list: before, stop: false, message: '' };
  const byId = new Map(before.students.map((s) => [s.id, s]));
  const items = todo.map((r) => {
    const s = byId.get(r.studentId);
    const it = { gradeId: ctx.gradeId, studentFullName: s.name, subjectId: ctx.subjectId, studentId: s.id,
      semester: ctx.semester, semesterMark: r.wanted, educationYear: ctx.educationYear };
    if (s.markId) it.objectId = s.markId;
    if (s.avg != null) it.semesterAvg = s.avg;
    if (s.custom) it.customMark = s.custom;
    return it;
  });
  let resp = null, sendError = null;
  try { resp = await api.saveSemester(items); } catch (e) { if (e?.name === 'AuthRequired') throw e; sendError = e; }
  let after;
  try { after = await api.semesterStudents(ctx); } catch (e) { throw new UnsafeWrite(`Оценки отправлены, результат не подтверждён: ${e.message}`); }
  const targets = new Set(todo.map((r) => r.studentId));
  const problems = [];
  const a = new Map(after.students.map((s) => [s.id, s]));
  for (const s of before.students) {
    const t = a.get(s.id);
    if (!t) { problems.push(`${s.name}: пропал из списка`); continue; }
    if (!targets.has(s.id) && t.mark !== s.mark) problems.push(`${s.name}: изменилась чужая оценка (${s.mark ?? '—'} → ${t.mark ?? '—'})`);
  }
  const out = rows.map((r) => {
    if (!targets.has(r.studentId)) return r;
    const got = a.get(r.studentId)?.mark ?? null;
    let status;
    if (got === r.wanted) status = r.current == null ? SemStatus.FILLED : SemStatus.REPLACED;
    else if (got === r.current) status = SemStatus.NOT_APPLIED;
    else { status = SemStatus.ERROR; problems.push(`${r.name}: стало ${got ?? '—'} вместо ${r.wanted}`); }
    return { ...r, current: got, status, tag: SEM_TAG[status] };
  });
  const errs = Array.isArray(resp?.errors) ? resp.errors.map((e) => (typeof e === 'string' ? e : e?.message || JSON.stringify(e))) : [];
  const message = [sendError ? `Сайт ответил ошибкой: ${sendError.message}` : '', ...errs, ...problems].filter(Boolean).join('\n');
  return { rows: out, list: after, stop: problems.length > 0 || Boolean(sendError), message };
}
