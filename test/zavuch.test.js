import { test } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import fs from 'node:fs';
import { normGrades, normGrid, normStatement, normSubjects, buildSummary, periods, mergeGrids } from '../src/zavuch.js';
import { summaryDocx } from '../src/summaryDocx.js';
import { PATH_OK } from '../src/relay.js';

const G = 'aaaaaaaa-1111-4111-8111-111111111111', S1 = 'bbbbbbbb-1111-4111-8111-111111111111', S2 = 'cccccccc-1111-4111-8111-111111111111';
const st = [['p1', 'Тестов Азамат'], ['p2', 'Примеров Бакыт'], ['p3', 'Образцов Данияр']];
const col = (id, day, n = 1) => ({ scheduleItemId: id, lessonDay: day, lesson: n, bell: '09:30-10:50', isOtherGrade: false });
const mk = (id, m, abs = false) => ({ scheduleItemId: id, mark: m, customMark: null, absent: abs, entries: m || abs ? [{ mark: m, customMark: null, absent: abs }] : [] });
// формат ответа как в записи с сайта 22.12.2026 (имена выдуманы)
export const gridResp = (marks) => ({ subjectName: 'Алгебра', staffName: 'Учитель А.', semesterStartDate: '2026-09-15', semesterEndDate: '2026-12-31',
  sections: [{ subjectGroupId: null, subjectGroupName: '', staffName: 'Учитель А.', scheduleColumns: [col('c1', '24.09.2026'), col('c2', '28.09.2026'), col('c3', '01.10.2026', 2)],
    students: st.map(([id, name]) => ({ studentId: id, studentName: name, marks: ['c1', 'c2', 'c3'].map((c) => mk(c, ...(marks[id]?.[c] || [null]))) })) }] });

test('parse site responses', () => {
  assert.deepEqual(normGrades({ data: [{ objectId: G, gradeName: 'ИТ-1-25 ' }] }), [{ id: G, name: 'ИТ-1-25' }]);
  assert.equal(normSubjects({ items: [{ subjectId: S1, subjectName: 'А', displayName: 'Алгебра' }], gradeName: 'ИТ' }).subjects[0].name, 'Алгебра');
  const g = normGrid(gridResp({ p1: { c1: [3], c3: [5] }, p2: { c2: [0, true] } }));
  assert.equal(g.columns[2].day, '2026-10-01');
  assert.deepEqual(g.students[0].marks, { c1: [{ mark: 3, absent: false, custom: null }], c3: [{ mark: 5, absent: false, custom: null }] });
  assert.equal(g.students[1].marks.c2[0].absent, true);
  const s = normStatement({ students: st.map(([id, name], i) => ({ index: i + 1, studentId: id, studentName: name })),
    subjects: [{ subjectId: S1, subjectNameRu: 'Алгебра', marks: [{ semester1: '4', semester2: '', annual: '' }, { semester1: '2' }, {}] }] });
  assert.equal(s.subjects[0].marks.p2.s1, '2');
});

test('monthly summary: rounded average, absences, success and quality', () => {
  const g1 = normGrid(gridResp({ p1: { c1: [3], c2: [4] }, p2: { c1: [2], c2: [0, true] }, p3: { c1: [5], c2: [4], c3: [2] } }));
  const g2 = normGrid(gridResp({ p1: { c1: [5] }, p2: { c2: [3] } }));
  const P = periods(2027), sep = P.find((p) => p.id === '2026-09'), oct = P.find((p) => p.id === '2026-10');
  const subjects = [{ id: S1, name: 'Алгебра' }, { id: S2, name: 'Физика' }, { id: 'zzzzzzzz-1111-4111-8111-111111111111', name: 'Пустой' }];
  const r = buildSummary({ [S1]: g1, [S2]: g2 }, { period: sep, subjects, students: st.map(([id, name]) => ({ id, name })) });
  assert.deepEqual(r.subjects.map((s) => s.name), ['Алгебра', 'Физика']);
  assert.deepEqual(r.rows.map((x) => x.cells.map((c) => c.text)), [['4', '5'], ['2', '3'], ['5', '']]);  // 3,5 → 4
  assert.equal(r.rows[1].abs, 1);
  assert.deepEqual(r.footer.success, [67, 100]);
  assert.deepEqual(r.footer.quality, [67, 50]);
  assert.equal(r.footer.groupSuccess, 67);
  assert.equal(r.counts.failing, 1);
  const o = buildSummary({ [S1]: g1 }, { period: oct, subjects, students: [] });
  assert.deepEqual(o.rows.map((x) => x.cells[0].text), ['', '', '2']);
  const d = buildSummary({ [S1]: g1 }, { period: sep, subjects, students: [], decimals: true });
  assert.equal(d.rows[0].cells[0].text, '3,5');
  assert.equal(mergeGrids([g1, g2]).columns.length, 6);
});

test('semester summary from statement', () => {
  const s = normStatement({ students: st.map(([id, name], i) => ({ index: i + 1, studentId: id, studentName: name })),
    subjects: [{ subjectId: S1, subjectNameRu: 'Алгебра', marks: [{ semester1: '4' }, { semester1: '2' }, { semester1: 'зачет' }] }] });
  const r = buildSummary({}, { period: periods(2027).find((p) => p.id === 's1'), subjects: [{ id: S1, name: 'Алгебра' }], students: s.students, statement: s });
  assert.deepEqual(r.rows.map((x) => x.cells[0].text), ['4', '2', 'зачет']);
  assert.deepEqual(r.footer.success, [50]);
});

test('Word: placeholders split by Word are filled, table has one column per subject, several months', async () => {
  const tpl = fs.readFileSync(new URL('../templates/summary.docx', import.meta.url));
  const g1 = normGrid(gridResp({ p1: { c1: [3], c2: [4] }, p2: { c1: [2] } }));
  const sum = buildSummary({ [S1]: g1 }, { period: periods(2027)[0], subjects: [{ id: S1, name: 'Алгебра & геометрия' }], students: [] });
  const meta = { group: 'ИТ-1-25', profRu: 'Оператор ЭВМ', monthLabel: 'СЕНТЯБРЬ', studyYear: '2026-2027', curatorFullName: 'Куратов К.К.' };
  const buf = await summaryDocx(tpl, [{ meta, ...sum }, { meta: { ...meta, monthLabel: 'ОКТЯБРЬ' }, ...sum }]);
  const xml = await (await JSZip.loadAsync(buf)).file('word/document.xml').async('string');
  const text = xml.replace(/<[^>]+>/g, '');
  assert.match(text, /группы «ИТ-1-25»/);
  assert.match(text, /за СЕНТЯБРЬ 2026-2027 гг\./);
  assert.match(text, /за ОКТЯБРЬ/);
  assert.match(text, /Куратор группы Куратов К\.К\./);
  assert.doesNotMatch(text, /\{[A-Za-z]+\}/);
  assert.match(xml, /Алгебра &amp; геометрия/);
  assert.equal((xml.match(/<w:tbl>/g) || []).length, 2);
  assert.match(xml, /w:br w:type="page"/);
  await assert.rejects(summaryDocx(Buffer.from('nope'), [sum]));
});

test('bridge allows the year query of the grade list only', () => {
  assert.ok(PATH_OK.test('/unilesson/getZavuchGradeList?educationYear=2027'));
  assert.ok(!PATH_OK.test('/unilesson/getZavuchGradeList?x=1'));
});
