import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { FakeJournal, lesson, withMarks } from './fake.js';
import { matchPasted, MarkStatus, markItem, parseGrid, parseMarkInput, planMarks, writeMarks } from '../src/marks.js';
import { RowConflict } from '../src/filler.js';

const A = lesson('2026-12-08'), B = lesson('2026-12-10');
const mk = () => withMarks(new FakeJournal([A, B]));
const V = parseMarkInput;

test('parse real site response (attachment from 13.12.2026)', () => {
  const raw = {
    data: [{ objectId: 'st', studentFullName: ' Акимов Нуртилек ', averageMark: 4,
      markDetails: [{ lessonDay: '10.12.2026', mark: 4, customMark: null, absent: false, scheduleItemId: 'b' },
        { lessonDay: '10.12.2026', mark: 0, customMark: null, absent: true, scheduleItemId: 'c' }],
      scheduleItems: [{ scheduleItemId: 'b', lessonDay: '10.12.2026', lesson: 1, bell: '13:00-17:20' },
        { scheduleItemId: 'a', lessonDay: '08.12.2026', lesson: 1 }] }],
  };
  const g = parseGrid(raw);
  assert.deepEqual(g.columns.map((c) => c.day), ['2026-12-08', '2026-12-10']);
  assert.equal(g.students[0].name, 'Акимов Нуртилек');
  assert.deepEqual(g.students[0].marks.b, [{ mark: 4, absent: false, custom: null }]);
  assert.deepEqual(g.students[0].marks.c, [{ mark: 0, absent: true, custom: null }]);
});

test('input parsing and request body matches the official client', () => {
  assert.equal(V(''), null);
  assert.deepEqual(V(' 5 '), { mark: 5, absent: false, custom: null });
  assert.deepEqual(V('Н'), { mark: 0, absent: true, custom: null });
  assert.throws(() => V('6'), RangeError);
  const l = { k: '7eaff620|af0c51bc|e7d653f7|6e56c0ed|', day: '2026-12-08', n: 1, id: 'f71941ba', g: '' };
  assert.deepEqual(markItem(l, 'd2fcc5ad', V('5')), { objectId: null, schoolId: 'af0c51bc', staffId: '7eaff620',
    studentId: 'd2fcc5ad', scheduleItemId: 'f71941ba', gradeId: 'e7d653f7', subjectId: '6e56c0ed', mark: 5,
    markType: 'general', absent: false, customMark: null, note: '', concurrencyToken: 0 });
});

test('plan: fill, match, replace off/on, multiple', async () => {
  const f = mk();
  f.setMark('s2', A.id, 4); f.setMark('s3', A.id, 5);
  f.marks.set(`s4|${A.id}`, [{ mark: 3 }, { mark: 4 }]);
  const g = await f.marksGrid();
  const want = { s1: V('5'), s2: V('5'), s3: V('5'), s4: V('5'), s5: null };
  assert.deepEqual(planMarks(g, A.id, want, false).map((r) => r.status),
    [MarkStatus.FILL, MarkStatus.SKIPPED_REPLACE, MarkStatus.MATCH, MarkStatus.MULTIPLE, MarkStatus.NO_INPUT]);
  assert.equal(planMarks(g, A.id, want, true)[1].status, MarkStatus.REPLACE);
});

test('write: fills only empty cells, one request, other lesson untouched', async () => {
  const f = mk();
  f.setMark('s1', B.id, 4); f.setMark('s2', A.id, 3);
  const r = await writeMarks(f, A, { s1: V('5'), s2: V('5'), s3: V('н') }, false);
  assert.equal(r.stop, false);
  assert.deepEqual(r.rows.map((x) => x.status).slice(0, 3), [MarkStatus.FILLED, MarkStatus.SKIPPED_REPLACE, MarkStatus.FILLED]);
  assert.equal(f.markSaves.length, 1);
  assert.equal(f.markSaves[0].length, 2);
  assert.deepEqual(f.marks.get(`s1|${B.id}`), [{ mark: 4, absent: false, customMark: null }]);
  assert.deepEqual(f.marks.get(`s3|${A.id}`), [{ mark: 0, absent: true, customMark: null }]);
});

test('write: replace when allowed', async () => {
  const f = mk();
  f.setMark('s2', A.id, 3);
  const r = await writeMarks(f, A, { s2: V('5') }, true);
  assert.equal(r.rows[1].status, MarkStatus.REPLACED);
  assert.equal(r.stop, false);
});

test('server creates a duplicate instead of replacing → stop with explanation', async () => {
  const f = mk();
  f.setMark('s2', A.id, 3);
  f.markMode = 'append';
  const r = await writeMarks(f, A, { s2: V('5') }, true);
  assert.equal(r.stop, true);
  assert.equal(r.rows[1].status, MarkStatus.ERROR);
  assert.match(r.message, /Акматов.*3, 5|Акматов.*5, 3/);
});

test('server writes to another student → stop', async () => {
  const f = mk();
  f.markMode = 'wrongStudent';
  const r = await writeMarks(f, A, { s3: V('5') }, false);
  assert.equal(r.stop, true);
  assert.match(r.message, /Акимов.*чужая/);
  assert.equal(r.rows[2].status, MarkStatus.NOT_APPLIED);
});

test('server ignores / fails → reported, grid re-read', async () => {
  let f = mk();
  f.markMode = 'ignore';
  let r = await writeMarks(f, A, { s1: V('5') }, false);
  assert.equal(r.rows[0].status, MarkStatus.NOT_APPLIED);
  f = mk();
  f.markMode = 'fail';
  r = await writeMarks(f, A, { s1: V('5') }, false);
  assert.equal(r.stop, true);
  assert.match(r.message, /Сайт ответил ошибкой/);
});

test('unknown lesson or student → conflict, nothing sent', async () => {
  const f = mk();
  await assert.rejects(writeMarks(f, lesson('2026-12-20'), { s1: V('5') }, false), RowConflict);
  await assert.rejects(writeMarks(f, A, { zz: V('5') }, false), RowConflict);
  assert.equal(f.markSaves.length, 0);
});

test('paste from Excel: full name, short name, surname, numbering, problems', () => {
  const students = [['s1', 'Акимов Нуртилек Орозалиевич'], ['s2', 'Акматов Кудайберди Зайнулабидинович'],
    ['s3', 'Ашимов Ырыскелди Шакыпович'], ['s4', 'Ашимов Бакыт Асанович']].map(([id, name]) => ({ id, name }));
  const text = '1. Акимов Нуртилек Орозалиевич\t5\nАКМАТОВ КУДАЙБЕРДИ;4\nАшимов 3\nАшимов Бакыт н\nПетров Иван 5\nАкимов\nАкимов Нуртилек 2';
  const r = matchPasted(text, students);
  assert.deepEqual(r.map((x) => x.studentId), ['s1', 's2', null, 's4', null, null, null]);
  assert.deepEqual(r[3].value, { mark: 0, absent: true, custom: null });
  assert.match(r[2].problem, /несколько/);
  assert.match(r[4].problem, /не найден/);
  assert.match(r[5].problem, /нет оценки/);
  assert.match(r[6].problem, /повтор/);
});

test('replacements go one by one: duplicate on the first one stops the rest', async () => {
  const f = mk();
  f.setMark('s2', A.id, 3); f.setMark('s3', A.id, 3);
  f.markMode = 'append';
  const r = await writeMarks(f, A, { s1: V('5'), s2: V('5'), s3: V('4') }, true);
  assert.equal(r.stop, true);
  assert.deepEqual(r.rows.slice(0, 3).map((x) => x.status), [MarkStatus.FILLED, MarkStatus.ERROR, MarkStatus.REPLACE]);
  assert.equal(f.markSaves.length, 2); // fills batch + one replacement; s3 never sent
  assert.match(r.message, /Остальные оценки не отправлялись/);
});

import { autoMarks, loadRange, pickSlots, roundMark, spreadSlots } from '../src/marks.js';

test('autoMarks: scattered marks, rounded average hits target, stable per roll', () => {
  for (const [ex, slots, t] of [[[5, 3], 6, 4], [[], 3, 3], [[4], 5, 4], [[3, 3], 4, 3], [[], 8, 5], [[], 6, 4]]) {
    const r = autoMarks(ex, slots, t, { seed: 'st' });
    assert.equal(r.marks.length, slots);
    assert.equal(r.final, t, `${ex}/${slots}/${t} → ${r.marks}`);
    assert.ok(r.reachable);
    assert.ok(r.marks.every((m) => m >= Math.min(3, t) && m <= 5));
    assert.deepEqual(autoMarks(ex, slots, t, { seed: 'st' }).marks, r.marks);
  }
  // Итог 3 при мин. 3 — уже не одни тройки (раньше было 3,3,3 у всех)
  const variants = new Set();
  for (let roll = 0; roll < 10; roll++) variants.add(autoMarks([], 3, 3, { seed: 'x', roll }).marks.join(''));
  assert.ok(variants.size > 2, [...variants].join(' '));
  assert.ok([...variants].some((v) => v.includes('4')));
  // разные ученики — разные оценки
  const people = new Set(['a', 'b', 'c', 'd', 'e'].map((seed) => autoMarks([], 6, 4, { seed }).marks.join('')));
  assert.ok(people.size >= 4);
  assert.deepEqual(autoMarks([], 4, 5).marks, [5, 5, 5, 5]);
  assert.equal(roundMark(3.5), 4);
  assert.equal(roundMark(3.49), 3);
});

test('autoMarks reports unreachable target', () => {
  const r = autoMarks([2, 2, 2, 2], 1, 5);
  assert.deepEqual(r.marks, [5]);
  assert.equal(r.reachable, false);
  assert.equal(r.final, 3);
  assert.equal(autoMarks([5, 5, 5], 3, 3, { min: 3 }).reachable, false);
});

test('pickSlots: spread over the period, different dates per student', () => {
  assert.deepEqual(pickSlots(3, 5, 'a'), [0, 1, 2]);
  const a = pickSlots(12, 3, 'a'), b = pickSlots(12, 3, 'b');
  for (const s of [a, b]) { assert.ok(s[0] < 4 && s[1] >= 4 && s[1] < 8 && s[2] >= 8 && s[2] < 12); }
  const all = new Set(['a', 'b', 'c', 'd', 'e', 'f'].map((x) => pickSlots(12, 3, x).join(',')));
  assert.ok(all.size >= 4);
  assert.notDeepEqual(pickSlots(12, 3, 'a', 0), pickSlots(12, 3, 'a', 5));
});

test('spreadSlots spreads evenly', () => {
  assert.deepEqual(spreadSlots(3, 5), [0, 1, 2]);
  assert.deepEqual(spreadSlots(10, 3), [1, 5, 8]);
});

test('loadRange merges several site grids into one period', async () => {
  const ls = ['2026-11-02', '2026-11-04', '2026-11-09', '2026-11-11', '2026-11-16', '2026-11-18'].map((d) => lesson(d));
  const f = withMarks(new FakeJournal(ls));
  ls.forEach((l, i) => f.setMark('s1', l.id, (i % 3) + 3));
  const all = f.marksGrid;
  // Сайт отдаёт только урок и следующий за ним, как в настоящей сетке «рядом с выбранным».
  f.marksGrid = async (l) => { const g = await all(); const i = ls.findIndex((x) => x.id === l.id); const keep = new Set(ls.slice(i, i + 2).map((x) => x.id)); g.columns = g.columns.filter((c) => keep.has(c.id)); return g; };
  const r = await loadRange(f, ls);
  assert.equal(r.requests, 3);
  assert.deepEqual(r.columns.map((c) => c.day), ls.map((l) => l.day));
  assert.deepEqual(ls.map((l) => r.students[0].marks[l.id][0].mark), [3, 4, 5, 3, 4, 5]);
});
