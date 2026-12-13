import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';

import { C, FakeJournal, lesson, KEY } from './fake.js';
import { Status } from '../src/models.js';
import { autoOffset, buildPlan, changedFields, compare, evaluate } from '../src/mapping.js';
import { loadState } from '../src/journalState.js';
import { runBatch, RowConflict, UnsafeWrite, writeLesson } from '../src/filler.js';
import { NetworkError, HttpClient, ApiError, AuthRequired } from '../src/http.js';
import { JournalApi } from '../src/journal.js';
import { buildCatalog, educationYearStart, weekMondays } from '../src/schedule.js';
import { tokenExpiry } from '../src/auth.js';
import * as excel from '../src/excel.js';

const WINDOW = ['2026-11-01', '2026-12-31'];
const TODAY = '2026-11-30';

// ------------------------------------------------------------ mapping
test('compare statuses', () => {
  assert.equal(compare(C(), C()), Status.NO_DATA);
  assert.equal(compare(C('A', 'B'), C('a ', ' b')), Status.MATCH);
  assert.equal(compare(C(), C('A')), Status.FILL);
  assert.equal(compare(C('Old'), C('New')), Status.REPLACE);
  assert.equal(compare(C('Same', ''), C('Same', 'Hw')), Status.FILL);
  assert.deepEqual(changedFields(C('Topic', 'Task'), C('', 'Task')), []);
});

test('evaluate blocks unsafe lessons', () => {
  const good = lesson('2026-11-16');
  assert.equal(evaluate(null, C('T'), C(), WINDOW), Status.NO_LESSON);
  assert.equal(evaluate(good, C(), C(), WINDOW), Status.NO_DATA);
  assert.equal(evaluate({ ...good, id: null }, C('T'), C(), WINDOW), Status.NO_ID);
  assert.equal(evaluate(good, C('T'), C(), WINDOW, true), Status.CONFLICT);
  assert.equal(evaluate(lesson('2026-10-01'), C('T'), C(), WINDOW), Status.CLOSED);
});

test('auto offset', () => {
  const rows = [{ number: 2, topic: 'Intro', task: '' }, { number: 3, topic: 'Files', task: '' }, { number: 4, topic: 'Net', task: '' }];
  assert.equal(autoOffset(rows, [C('Old'), C('Intro'), C('Files'), C()]), 1);
  assert.equal(autoOffset(rows.slice(0, 2), [C(), C()]), null);
  assert.equal(autoOffset([{ number: 2, topic: 'Test' }, { number: 3, topic: 'x' }], [C('Test'), C('Test')]), null);
});

test('build plan offset and overflow', () => {
  const ls = [lesson('2026-11-16'), lesson('2026-11-17')];
  const rows = ['A', 'B', 'C'].map((t, i) => ({ number: i + 2, topic: t, task: '' }));
  const plan = buildPlan(rows, ls, [C('X'), C()], [false, false], 0, WINDOW);
  assert.deepEqual(plan.map((i) => i.status), [Status.REPLACE, Status.FILL, Status.NO_LESSON]);
  const shifted = buildPlan(rows, ls, [C('X'), C()], [false, false], -1, WINDOW);
  assert.deepEqual(shifted.map((i) => i.row), [3, 4]);
  assert.deepEqual(shifted.map((i) => i.index), [0, 1]);
});

// ------------------------------------------------------------ journal state
test('single lessons use topic list; two pairs read per lesson', async () => {
  const a = lesson('2026-11-16'), b = lesson('2026-11-17'), p1 = lesson('2026-11-19', 1), p3 = lesson('2026-11-19', 3);
  const api = new FakeJournal([a, b, p1, p3], { [a.id]: C('A', 'a'), [p3.id]: C('Third') });
  const st = await loadState(api, [a, b, p1, p3], TODAY);
  assert.deepEqual(st.currents, [C('A', 'a'), C(), C(), C('Third')]);
  assert.deepEqual(st.conflicts, [false, false, false, false]);
});

test('unknown journal date becomes placeholder; other subgroup / last year ignored', async () => {
  const a = lesson('2026-11-16', 1, undefined, '1 подгруппа');
  const api = new FakeJournal([a]);
  api.extraRecords.push({ lessonDay: '2026-10-28', name: 'Earlier', taskName: '', groupName: '1 подгруппа' },
    { lessonDay: '2026-11-20', name: 'Other', taskName: '', groupName: '2' },
    { lessonDay: '2025-11-20', name: 'Old', taskName: '', groupName: '1 подгруппа' });
  const st = await loadState(api, [a], TODAY);
  assert.deepEqual(st.lessons.map((l) => [l.day, l.id === null]), [['2026-10-28', true], ['2026-11-16', false]]);
  assert.deepEqual(st.currents[0], C('Earlier'));
});

// ------------------------------------------------------------ filler
test('fills empty lesson, other date untouched', async () => {
  const a = lesson('2026-11-16'), b = lesson('2026-11-17');
  const api = new FakeJournal([a, b], { [b.id]: C('Keep', 'me') });
  const r = await writeLesson(api, a, [a], C('Topic', 'Task'), false);
  assert.equal(r.status, Status.FILLED);
  assert.deepEqual(r.current, C('Topic', 'Task'));
  assert.deepEqual(api.contents.get(b.id), C('Keep', 'me'));
});

test('no data / replace disabled / replace enabled', async () => {
  const a = lesson('2026-11-16');
  let api = new FakeJournal([a]);
  assert.equal((await writeLesson(api, a, [a], C(), true)).status, Status.NO_DATA);
  assert.equal(api.saves.length, 0);
  api = new FakeJournal([a], { [a.id]: C('Old', '') });
  assert.equal((await writeLesson(api, a, [a], C('New'), false)).status, Status.SKIPPED_REPLACE);
  const p = await writeLesson(api, a, [a], C('New', 'Homework'), false);
  assert.equal(p.status, Status.PARTIAL);
  assert.deepEqual(p.current, C('Old', 'Homework'));
  api = new FakeJournal([a], { [a.id]: C('Old', 'Hw') });
  assert.deepEqual(await writeLesson(api, a, [a], C('New', 'Hw'), true), { current: C('New', 'Hw'), status: Status.REPLACED });
});

test('write landing on another date stops (V10 failure)', async () => {
  const a = lesson('2026-11-24'), b = lesson('2026-12-01');
  const api = new FakeJournal([a, b]);
  api.redirect[a.id] = b.id;
  await assert.rejects(writeLesson(api, a, [a], C('Topic'), true), UnsafeWrite);
});

test('ignored write is reported', async () => {
  const a = lesson('2026-11-16');
  const api = new FakeJournal([a]);
  api.ignoreWrites = true;
  assert.equal((await writeLesson(api, a, [a], C('Topic'), true)).status, Status.NOT_APPLIED);
});

test('two pairs same day: only target changes; write into sibling stops', async () => {
  const p1 = lesson('2026-11-19', 1), p3 = lesson('2026-11-19', 3);
  let api = new FakeJournal([p1, p3], { [p1.id]: C('First') });
  const r = await writeLesson(api, p3, [p1, p3], C('Third'), true);
  assert.equal(r.status, Status.FILLED);
  assert.equal(api.contents.get(p1.id).topic, 'First');
  api = new FakeJournal([p1, p3]);
  api.redirect[p3.id] = p1.id;
  await assert.rejects(writeLesson(api, p3, [p1, p3], C('Third'), true), UnsafeWrite);
});

test('inconsistent day is conflict without writing', async () => {
  const a = lesson('2026-11-16');
  const api = new FakeJournal([a]);
  api.extraRecords.push({ lessonDay: '2026-11-16', name: 'Ghost', taskName: '', groupName: '' });
  await assert.rejects(writeLesson(api, a, [a], C('Topic'), true), RowConflict);
  assert.equal(api.saves.length, 0);
});

test('batch stops on error, skips closed, honours cancel', async () => {
  const a = lesson('2026-11-16'), b = lesson('2026-11-17'), c = lesson('2026-10-01');
  let api = new FakeJournal([a, b, c]);
  api.failSave = new NetworkError('offline');
  const items = [c, a, b].map((l, i) => ({ lesson: l, wanted: C('T' + i) }));
  const out = await runBatch(api, items, [a, b, c], WINDOW, true);
  assert.deepEqual(out.map((o) => o.status), [Status.CLOSED, Status.ERROR]);
  assert.equal(api.saves.length, 1);
  api = new FakeJournal([a, b]);
  const seen = [];
  const out2 = await runBatch(api, items.slice(1), [a, b], WINDOW, true, { onProgress: (n) => seen.push(n), isCancelled: () => seen.length > 0 });
  assert.equal(out2.length, 1);
  assert.equal(out2[0].status, Status.FILLED);
});

// ------------------------------------------------------------ http / journal / schedule
const fakeFetch = (status, data) => async () => new Response(JSON.stringify(data), { status, headers: { 'set-cookie': 'cap=1; Path=/' } });

test('login 401 is not «session expired»; authorised 401 asks login; cookies kept', async () => {
  const h = new HttpClient(() => '', { fetch: fakeFetch(401, { resultMessage: 'Неверный пароль' }) });
  await assert.rejects(h.requestJson('POST', '/account/login', {}, { auth: false }),
    (e) => e instanceof ApiError && !(e instanceof AuthRequired) && /Неверный пароль/.test(e.message));
  assert.equal(h.cookies.cap, '1');
  const h2 = new HttpClient(() => 't', { fetch: fakeFetch(401, {}) });
  await assert.rejects(h2.requestJson('POST', '/journal/x', {}), AuthRequired);
});

test('envelope errors and edit window validation', async () => {
  const mk = (actionResult, resultCode = 0) => new JournalApi(new HttpClient(() => 't', { fetch: fakeFetch(200, { resultCode, resultMessage: 'нет', actionResult }) }));
  await assert.rejects(mk(null, 5).editWindow(TODAY), /нет/);
  assert.deepEqual(await mk({ backwardTopicTaskDays: 15, forwardTopicTaskDays: 1 }).editWindow(TODAY), ['2026-11-15', '2026-12-01']);
  for (const bad of [{}, { backwardTopicTaskDays: -1, forwardTopicTaskDays: 1 }, { backwardTopicTaskDays: '15', forwardTopicTaskDays: 1 }]) {
    await assert.rejects(mk(bad).editWindow(TODAY), ApiError);
  }
  const rows = await mk({ data: [null, 'x', { scheduleDetails: null }, { scheduleDetails: { mon: [{ a: 1 }], tue: null } }] }).weekSchedule('2026-11-17');
  assert.deepEqual(rows, [{ a: 1 }]);
});

test('schedule helpers and catalog', () => {
  assert.equal(educationYearStart('2026-11-30'), '2026-09-01');
  assert.equal(educationYearStart('2027-08-14'), '2026-09-01');
  assert.equal(educationYearStart('2027-08-15'), '2027-09-01');
  assert.deepEqual(weekMondays('2026-09-01', '2026-09-16'), ['2026-08-31', '2026-09-07', '2026-09-14']);
  const id = '65BCDDFF-72BB-47C7-987D-B5110135D4DE';
  const row = { staffId: 's', schoolId: 'sc', gradeId: 'g', subjectId: 'su', gradeName: 'ИТ', subjectName: 'Инф',
    lessonDay: '2026-11-30T00:00:00', lesson: '2', scheduleItemId: id };
  const cat = buildCatalog([row, row, { ...row, scheduleItemId: 'bad' }, { ...row, lessonDay: 'x' }]);
  assert.equal(cat.length, 1);
  assert.deepEqual(cat[0].lessons, [{ k: 's|sc|g|su|', day: '2026-11-30', n: 2, id: id.toLowerCase(), g: '' }]);
  assert.equal(tokenExpiry('a.' + Buffer.from('{"exp":100}').toString('base64url') + '.c').getTime(), 100000);
  assert.equal(tokenExpiry('junk'), null);
});

// ------------------------------------------------------------ excel
async function book(build) {
  const wb = new ExcelJS.Workbook();
  build(wb);
  return excel.openWorkbook(Buffer.from(await wb.xlsx.writeBuffer()), 'plan.xlsx');
}

test('excel: detect on second sheet, merged cells, blanks, formulas, dates', async () => {
  const wb = await book((w) => {
    w.addWorksheet('Титул').getCell('A1').value = 'Колледж';
    const ws = w.addWorksheet('Темы и ДЗ');
    ws.getCell('C4').value = 'Тема урока'; ws.getCell('D4').value = 'Домашнее задание';
    ws.getCell('C5').value = 'Введение'; ws.getCell('D5').value = { formula: '"Чит"&"ать"', result: 'Читать' };
    ws.getCell('C7').value = 'Длинная  тема'; ws.mergeCells('D7:D8'); ws.getCell('D7').value = 'Общее ДЗ';
    ws.getCell('C8').value = { richText: [{ text: 'Часть ' }, { text: 'два' }] };
    ws.getCell('C9').value = new Date(Date.UTC(2026, 10, 3));
    ws.getCell('C12').value = null;
  });
  assert.equal(excel.detectLayout(wb, 'Титул'), null);
  const layout = excel.detectLayoutAny(wb, 'Титул');
  assert.deepEqual(layout, { sheet: 'Темы и ДЗ', topic_col: 'C', task_col: 'D', start_row: 5 });
  const rows = excel.readRows(wb, layout, true);
  assert.deepEqual(rows, [
    { number: 5, topic: 'Введение', task: 'Читать' },
    { number: 6, topic: '', task: '' },
    { number: 7, topic: 'Длинная тема', task: 'Общее ДЗ' },
    { number: 8, topic: 'Часть два', task: 'Общее ДЗ' },
    { number: 9, topic: '03.11.2026', task: '' },
  ]);
  assert.equal(excel.readRows(wb, layout, false).length, 4);
  assert.throws(() => excel.columnIndex('1A'), excel.ExcelError);
  await assert.rejects(excel.openWorkbook(Buffer.from('x'), 'a.xls'), /xlsx/);
  await assert.rejects(excel.openWorkbook(Buffer.from('not a zip'), 'a.xlsx'), excel.ExcelError);
});

test('rollback clear: empty value clears only with clear flag, verified', async () => {
  const a = lesson('2026-11-16'), b = lesson('2026-11-17');
  const api = new FakeJournal([a, b], { [a.id]: C('Тема', 'ДЗ'), [b.id]: C('Другая', '') });
  assert.equal((await writeLesson(api, a, [a], C('', ''), true)).status, Status.NO_DATA);   // обычная запись не очищает
  const r = await writeLesson(api, a, [a], C('', ''), true, { clear: true });
  assert.equal(r.status, Status.REPLACED);
  assert.deepEqual(api.contents.get(a.id), C('', ''));
  assert.deepEqual(api.contents.get(b.id), C('Другая', ''));
});
