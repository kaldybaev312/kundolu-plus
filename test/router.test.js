import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import ExcelJS from 'exceljs';

import { createApp } from '../src/index.js';
import { addDays, todayLocal } from '../src/dates.js';
import { C, FakeJournal, jwt, lesson, KEY, withMarks } from './fake.js';

const T = todayLocal();
const [L1, L2, L3] = [3, 2, 1].map((d) => lesson(addDays(T, -d)));
let fake, server, base;
const H = () => ({ Authorization: 'Bearer ' + jwt(), 'Content-Type': 'application/json' });

before(async () => {
  fake = withMarks(new FakeJournal([L1, L2, L3], { [L1.id]: C('Введение', 'Читать') }));
  const host = express();
  host.get('/', (_q, r) => r.send('чужой сайт'));
  host.use('/kundoluk', createApp({ journalFactory: () => fake })); // встраивание под префиксом
  await new Promise((res) => { server = host.listen(0, res); });
  base = `http://127.0.0.1:${server.address().port}/kundoluk`;
});
after(() => server.close());

const post = (p, body, headers = H()) => fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) });

async function xlsx() {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Лист1');
  const ws = wb.addWorksheet('Темы и ДЗ');
  ws.getCell('B1').value = 'Тема'; ws.getCell('C1').value = 'Домашнее задание';
  [['Введение', 'Читать'], ['Алгоритмы', 'Задача 1'], ['Циклы', 'Задача 2']].forEach(([t, d], i) => {
    ws.getCell(i + 2, 2).value = t; ws.getCell(i + 2, 3).value = d;
  });
  return new Blob([await wb.xlsx.writeBuffer()]);
}
async function form(fields) {
  const fd = new FormData();
  fd.append('file', await xlsx(), 'plan.xlsx');
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  return fd;
}

test('page under prefix: redirect to slash, page, health', async () => {
  const r = await fetch(base, { redirect: 'manual' });
  assert.equal(r.status, 301);
  assert.equal(r.headers.get('location'), '/kundoluk/');
  const page = await (await fetch(base + '/')).text();
  assert.match(page, /Э-Күндөлүк/);
  assert.equal((await (await fetch(base + '/api/health')).json()).ok, true);
});

test('auth required', async () => {
  const r = await post('/api/state', { lessons: [] }, { 'Content-Type': 'application/json' });
  assert.equal(r.status, 401);
  assert.equal((await r.json()).auth, true);
  const e = await fetch(base + '/api/week?date=' + T, { headers: { Authorization: 'Bearer ' + jwt(-1) } });
  assert.equal(e.status, 401);
});

test('full flow: schedule → catalog → excel → state → plan → write', async () => {
  const w = await (await fetch(base + '/api/weeks')).json();
  assert.ok(w.weeks.length > 0 && w.yearStart.endsWith('-09-01'));
  const wk = await (await fetch(base + '/api/week?date=' + T, { headers: H() })).json();
  assert.ok(wk.token);
  const { subjects } = await (await post('/api/catalog', { rows: [...wk.rows, ...wk.rows] })).json();
  assert.equal(subjects.length, 1);
  assert.equal(subjects[0].lessons.length, 3);
  assert.equal(subjects[0].grade, 'ИТ-21');

  const ins = await (await fetch(base + '/api/excel/inspect', { method: 'POST', body: await form({ sheet: 'Лист1' }) })).json();
  assert.deepEqual(ins.layout, { sheet: 'Темы и ДЗ', topic_col: 'B', task_col: 'C', hours_col: '', start_row: 2 });
  assert.equal(ins.summary.topics, 3);
  assert.deepEqual(ins.sheets, ['Лист1', 'Темы и ДЗ']);
  const { rows } = await (await fetch(base + '/api/excel/rows', { method: 'POST', body: await form({ ...ins.layout, keep_blank: 1 }) })).json();
  assert.deepEqual(rows.map((r) => r.topic), ['Введение', 'Алгоритмы', 'Циклы']);

  const st = await (await post('/api/state', { lessons: subjects[0].lessons })).json();
  assert.deepEqual(st.currents[0], C('Введение', 'Читать'));
  assert.deepEqual(st.conflicts, [false, false, false]);
  const plan = await (await post('/api/plan', { rows, lessons: st.lessons, currents: st.currents, conflicts: st.conflicts, window: st.window, first: null })).json();
  assert.equal(plan.auto, 0);
  assert.deepEqual(plan.items.map((i) => i.status), ['Совпадает', 'Заполнить', 'Заполнить']);
  for (const it of plan.items.slice(1)) {
    const r = await (await post('/api/write', { lesson: it.lesson, siblings: [it.lesson], wanted: it.wanted, replace: true })).json();
    assert.equal(r.status, 'Заполнено');
    assert.equal(r.stop, false);
  }
  assert.deepEqual(fake.contents.get(L3.id), C('Циклы', 'Задача 2'));
});

test('write: wrong date stops, closed is not written, no id is 400', async () => {
  fake.redirect[L2.id] = L3.id;
  const lsn = { ...L2 };
  let r = await (await post('/api/write', { lesson: lsn, wanted: C('X'), replace: true })).json();
  assert.equal(r.status, 'Ошибка — остановлено');
  assert.equal(r.stop, true);
  delete fake.redirect[L2.id];
  const n = fake.saves.length;
  r = await (await post('/api/write', { lesson: { k: KEY, day: '2020-01-01', n: 1, id: 'x' }, wanted: C('A') })).json();
  assert.equal(r.status, 'Закрыто для редактирования');
  assert.equal(fake.saves.length, n);
  const bad = await post('/api/write', { lesson: { k: KEY, day: '2020-01-01', id: null }, wanted: C('A') });
  assert.equal(bad.status, 400);
});

test('bad excel and bad json are 400', async () => {
  const fd = new FormData();
  fd.append('file', new Blob(['nope']), 'a.xls');
  const r = await fetch(base + '/api/excel/inspect', { method: 'POST', body: fd });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /xlsx/);
  const j = await fetch(base + '/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(j.status, 400);
});

test('marks: grid → match paste → write → verified', async () => {
  fake.setMark('s2', L3.id, 3);
  const g = await (await post('/api/marks/grid', { lesson: L3 })).json();
  assert.equal(g.students.length, 5);
  assert.ok(g.columns.some((c) => c.id === L3.id));
  const m = await (await post('/api/marks/match', { text: 'Акимов Нуртилек\t5\nАкматов Кудайберди\t4', students: g.students })).json();
  assert.deepEqual(m.rows.map((x) => x.studentId), ['s1', 's2']);
  const marks = [{ studentId: 's1', value: '5' }, { studentId: 's2', value: '4' }, { studentId: 's5', value: 'Н' }];
  const plan = await (await post('/api/marks/plan', { grid: g, lesson: L3, marks, replace: false })).json();
  assert.deepEqual(plan.rows.map((x) => x.status), ['Поставить', 'Замена выключена', 'Без изменений', 'Без изменений', 'Поставить']);
  const w = await (await post('/api/marks/write', { lesson: L3, marks, replace: false })).json();
  assert.equal(w.stop, false);
  assert.deepEqual(w.rows.map((x) => x.status), ['Поставлено', 'Замена выключена', 'Без изменений', 'Без изменений', 'Поставлено']);
  assert.ok(w.token);
  const bad = await post('/api/marks/write', { lesson: L3, marks: [{ studentId: 's1', value: '7' }] });
  assert.equal(bad.status, 400);
  const unknown = await (await post('/api/marks/write', { lesson: { ...L3, id: 'nope' }, marks })).json();
  assert.equal(unknown.stop, true);
  assert.equal(unknown.conflict, true);
});
