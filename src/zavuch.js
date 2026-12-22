// Сводная ведомость: чтение оценок группы (аккаунт завуча) и подсчёт за месяц / семестр / год.
// Модуль без зависимостей — работает и на сервере, и в браузере.
import { markValue } from './marks.js';

// ---------------------------------------------------------------- разбор ответов сайта
const ruToIso = (s) => { const m = /^(\d{2})\.(\d{2})\.(\d{4})/.exec(String(s || '')); return m ? `${m[3]}-${m[2]}-${m[1]}` : String(s || '').slice(0, 10); };

/** getZavuchGradeList → [{id, name}] */
export function normGrades(r) {
  const data = Array.isArray(r?.data) ? r.data : Array.isArray(r) ? r : [];
  return data.filter((g) => g && g.objectId).map((g) => ({ id: String(g.objectId), name: String(g.gradeName || '').trim() }));
}

/** getUniSchoolJournalSubjectList → {gradeName, subjects:[{id, name}]} */
export function normSubjects(r) {
  const items = Array.isArray(r?.items) ? r.items : [];
  return { gradeName: r?.gradeName || '', subjects: items.filter((s) => s?.subjectId).map((s) => ({ id: String(s.subjectId), name: String(s.displayName || s.subjectName || '').trim() })) };
}

/** getUniSchoolJournalMarkGridSections → {subjectName, staffName, start, end, columns, students:[{id,name,marks:{colId:[v]}}]} — подгруппы сливаются */
export function normGrid(r) {
  const columns = new Map(), students = new Map(), staff = new Set();
  for (const sec of Array.isArray(r?.sections) ? r.sections : []) {
    if (sec.staffName) staff.add(sec.staffName);
    for (const c of sec.scheduleColumns || []) {
      if (!c?.scheduleItemId || columns.has(c.scheduleItemId)) continue;
      columns.set(c.scheduleItemId, { id: c.scheduleItemId, day: ruToIso(c.lessonDay), n: Number(c.lesson) || 0, bell: c.bell || '', group: sec.subjectGroupName || '', other: Boolean(c.isOtherGrade) });
    }
    for (const s of sec.students || []) {
      if (!s?.studentId) continue;
      const t = students.get(s.studentId) || { id: s.studentId, name: String(s.studentName || '').trim(), marks: {} };
      for (const m of s.marks || []) {
        if (!m?.scheduleItemId) continue;
        const entries = Array.isArray(m.entries) && m.entries.length ? m.entries : (m.mark || m.absent || m.customMark ? [m] : []);
        const vals = entries.map(markValue).filter((v) => v.mark || v.absent || v.custom);
        if (vals.length) (t.marks[m.scheduleItemId] ||= []).push(...vals);
      }
      students.set(s.studentId, t);
    }
  }
  const cols = [...columns.values()].sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.n - b.n));
  return { subjectName: r?.subjectName || '', staffName: r?.staffName || [...staff].join(', '), start: r?.semesterStartDate || null, end: r?.semesterEndDate || null, columns: cols, students: [...students.values()] };
}

/** getUniSummaryMarkStatement → {gradeName, students:[{id,name}], subjects:[{id,name,marks:{studentId:{s1,s2,annual,finalExam,stateExam}}}]} */
export function normStatement(r) {
  const students = (r?.students || []).filter((s) => s?.studentId).map((s) => ({ id: s.studentId, name: String(s.studentName || '').trim() }));
  const subjects = (r?.subjects || []).filter((s) => s?.subjectId).map((s) => ({
    id: s.subjectId, name: String(s.subjectNameRu || s.subjectName || '').trim(),
    marks: Object.fromEntries(students.map((st, i) => { const m = s.marks?.[i] || {}; return [st.id, { s1: m.semester1 || '', s2: m.semester2 || '', annual: m.annual || '', finalExam: m.finalExam || '', stateExam: m.stateExam || '' }]; })),
  }));
  return { gradeName: r?.gradeName || '', schoolName: r?.schoolNameRu || '', students, subjects };
}

// ---------------------------------------------------------------- периоды
export const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
/** educationYear = год окончания (2027 для 2026–2027). Семестр: сен–дек = 1, янв–июн = 2 */
export const semesterOfMonth = (ym) => (+ym.slice(5, 7) >= 8 ? 1 : 2);
export function periods(educationYear) {
  const y = educationYear, out = [];
  for (const m of [9, 10, 11, 12]) out.push({ id: `${y - 1}-${String(m).padStart(2, '0')}`, kind: 'month', label: MONTHS[m - 1], semesters: [1] });
  for (const m of [1, 2, 3, 4, 5, 6]) out.push({ id: `${y}-${String(m).padStart(2, '0')}`, kind: 'month', label: MONTHS[m - 1], semesters: [2] });
  out.push({ id: 's1', kind: 'sem', label: '1 семестр', semesters: [1], field: 's1' });
  out.push({ id: 's2', kind: 'sem', label: '2 семестр', semesters: [2], field: 's2' });
  out.push({ id: 'year', kind: 'sem', label: 'учебный год', semesters: [1, 2], field: 'annual' });
  return out;
}
export const studyYearLabel = (y) => `${y - 1}-${y}`;

// ---------------------------------------------------------------- подсчёт
const round = (x) => Math.floor(x + 0.5 + 1e-9);
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const num = (s) => { const n = parseInt(String(s ?? '').trim(), 10); return n >= 1 && n <= 5 ? n : null; };
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);

/**
 * Сводная за период.
 * grids: {subjectId: normGrid(...)} (для семестра 1 и/или 2 — уже слитые по нужным семестрам)
 * opts: {period, subjects:[{id,name}], students:[{id,name}], statement?, decimals?, hideEmpty?}
 * → {subjects:[{id,name}], rows:[{id,name,cells:[{text, mark, marks:[..], abs}], avg, abs}], footer:{success:[], quality:[], avg}}
 */
export function buildSummary(grids, { period, subjects, students, statement, decimals = false, hideEmpty = true }) {
  const inPeriod = period.kind === 'month' ? (d) => d.slice(0, 7) === period.id : () => true;
  const st = new Map(students.map((s) => [s.id, s]));
  // студенты, которых нет в списке ведомости, но есть в журнале — добавляем в конец
  for (const g of Object.values(grids)) for (const s of g.students) if (!st.has(s.id)) st.set(s.id, { id: s.id, name: s.name });
  let subj = subjects.map((s) => ({ id: s.id, name: s.name }));
  const cell = {}; // subjectId → studentId → cell
  for (const sb of subj) {
    const g = grids[sb.id], stm = statement?.subjects.find((x) => x.id === sb.id), m = (cell[sb.id] = {});
    const cols = g ? g.columns.filter((c) => inPeriod(c.day)) : [];
    for (const s of st.values()) {
      const gs = g?.students.find((x) => x.id === s.id);
      const vals = gs ? cols.flatMap((c) => (gs.marks[c.id] || []).map((v) => ({ ...v, day: c.day }))) : [];
      const nums = vals.filter((v) => !v.absent && v.mark >= 1 && v.mark <= 5).map((v) => v.mark);
      const abs = vals.filter((v) => v.absent).length;
      const custom = vals.filter((v) => !v.absent && v.custom).map((v) => String(v.custom));
      let mark = null, text = '';
      if (period.kind === 'month') {
        const a = avg(nums);
        if (a != null) { mark = round(a); text = decimals ? String(Math.round(a * 10) / 10).replace('.', ',') : String(mark); }
        else if (custom.length) text = custom.at(-1);
      } else {
        const v = stm?.marks[s.id]?.[period.field] || '';
        mark = num(v); text = v;
      }
      m[s.id] = { text, mark, marks: vals.map((v) => (v.absent ? 'Н' : v.custom ? String(v.custom) : String(v.mark))), abs };
    }
  }
  if (hideEmpty) subj = subj.filter((sb) => Object.values(cell[sb.id]).some((c) => c.text));
  const rows = [...st.values()].map((s) => {
    const cells = subj.map((sb) => cell[sb.id][s.id]);
    const ms = cells.map((c) => c.mark).filter((x) => x != null);
    const a = avg(ms);
    return { id: s.id, name: s.name, cells, avg: a == null ? '' : String(Math.round(a * 10) / 10).replace('.', ','), abs: cells.reduce((x, c) => x + c.abs, 0) };
  });
  const success = subj.map((_, i) => { const ms = rows.map((r) => r.cells[i].mark).filter((x) => x != null); return pct(ms.filter((x) => x >= 3).length, ms.length); });
  const quality = subj.map((_, i) => { const ms = rows.map((r) => r.cells[i].mark).filter((x) => x != null); return pct(ms.filter((x) => x >= 4).length, ms.length); });
  // по группе: успевающий — без «2» и хотя бы с одной оценкой; качество — только «4» и «5»
  const rated = rows.filter((r) => r.cells.some((c) => c.mark != null));
  const okAll = rated.filter((r) => r.cells.every((c) => c.mark == null || c.mark >= 3));
  const goodAll = rated.filter((r) => r.cells.every((c) => c.mark == null || c.mark >= 4));
  const allMarks = rows.flatMap((r) => r.cells.map((c) => c.mark)).filter((x) => x != null);
  const ga = avg(allMarks);
  return {
    subjects: subj, rows,
    footer: { success, quality, groupSuccess: pct(okAll.length, rated.length), groupQuality: pct(goodAll.length, rated.length), avg: ga == null ? '' : String(Math.round(ga * 10) / 10).replace('.', ','), abs: rows.reduce((x, r) => x + r.abs, 0) },
    counts: { students: rows.length, rated: rated.length, excellent: rated.filter((r) => r.cells.every((c) => c.mark == null || c.mark === 5)).length, failing: rated.length - okAll.length },
  };
}

/** Слить сетки нескольких семестров одного предмета */
export function mergeGrids(list) {
  const g = list.filter(Boolean);
  if (g.length <= 1) return g[0] || null;
  const out = { ...g[0], columns: [], students: [] }, st = new Map();
  for (const x of g) {
    out.columns.push(...x.columns);
    for (const s of x.students) { const t = st.get(s.id) || { id: s.id, name: s.name, marks: {} }; Object.assign(t.marks, s.marks); st.set(s.id, t); }
  }
  out.students = [...st.values()];
  return out;
}
