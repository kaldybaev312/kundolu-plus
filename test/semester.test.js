import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeJournal, withSemester, jwt } from './fake.js';
import { semesterOf, suggestMark, writeSemester, SemStatus, normStudents } from '../src/semester.js';
import { JournalApi } from '../src/journal.js';
import { HttpClient } from '../src/http.js';
import { createRelay, PATH_OK } from '../src/relay.js';

const CTX = { gradeId: '11111111-2222-4333-8444-555555555555', subjectId: '66666666-7777-4888-9999-000000000000', semester: 1, educationYear: 2027 };
const mk = () => withSemester(new FakeJournal([]));

test('semester and year by date; suggestion from average', () => {
  assert.deepEqual(semesterOf('2026-12-22'), { semester: 1, educationYear: 2027 });
  assert.deepEqual(semesterOf('2027-03-10'), { semester: 2, educationYear: 2027 });
  assert.deepEqual(semesterOf('2026-09-01'), { semester: 1, educationYear: 2027 });
  assert.equal(suggestMark(4.5, 2), 5);
  assert.equal(suggestMark(4.33, 3), 4);
  assert.equal(suggestMark(3.49, 3), 3);
  assert.equal(suggestMark(null, 0), null);
  assert.equal(suggestMark(1.2, 2), 2);
});

test('parse real site list (attachment 22.12.2026)', () => {
  const l = normStudents({ students: [{ studentId: 'e19e', studentName: 'Примеров Бакыт', semesterMark: 3, semesterMarkId: '8340', customMark: 'certified', semesterAvg: 3, journalMarkCount: 1, hasSemesterMark: true }],
    totalStudents: 12, semesterStartDate: '2026-09-15', semesterEndDate: '2026-12-31', canSetSemesterMark: true });
  assert.deepEqual(l.students[0], { id: 'e19e', name: 'Примеров Бакыт', mark: 3, markId: '8340', custom: 'certified', avg: 3, count: 1, has: true });
  assert.equal(l.start, '2026-09-15');
});

test('write: new marks one request, then fix one (objectId), replace off skips', async () => {
  const f = mk();
  let r = await writeSemester(f, CTX, { s1: 4, s2: 3 }, false);
  assert.equal(r.stop, false);
  assert.deepEqual(r.rows.map((x) => x.status), [SemStatus.FILLED, SemStatus.FILLED, SemStatus.NO_INPUT, SemStatus.NO_INPUT]);
  assert.equal(f.sem.saves.length, 1);
  assert.equal(f.sem.saves[0][0].objectId, undefined);
  assert.equal(f.sem.saves[0][0].semesterAvg, 4);
  r = await writeSemester(f, CTX, { s1: 5 }, false);
  assert.equal(r.rows[0].status, SemStatus.SKIPPED_REPLACE);
  assert.equal(f.sem.saves.length, 1);
  r = await writeSemester(f, CTX, { s1: 5, s2: 3 }, true);
  assert.deepEqual(r.rows.slice(0, 2).map((x) => x.status), [SemStatus.REPLACED, SemStatus.MATCH]);
  assert.equal(f.sem.saves[1].length, 1);
  assert.equal(f.sem.saves[1][0].objectId, 'm-s1');
  assert.equal(f.sem.saves[1][0].customMark, 'certified');
});

test('server misbehaves: ignores, writes to another student, refuses', async () => {
  let f = mk(); f.sem.mode = 'ignore';
  let r = await writeSemester(f, CTX, { s3: 5 }, false);
  assert.equal(r.rows[2].status, SemStatus.NOT_APPLIED);
  f = mk(); f.sem.mode = 'wrongStudent';
  r = await writeSemester(f, CTX, { s3: 5 }, false);
  assert.equal(r.stop, true);
  assert.match(r.message, /Тестов.*чужая/);
  f = mk(); f.sem.mode = 'fail';
  r = await writeSemester(f, CTX, { s3: 5 }, false);
  assert.equal(r.stop, true);
  assert.match(r.message, /Сайт ответил ошибкой/);
  await assert.rejects(writeSemester(mk(), CTX, { s1: 6 }, false), /2–5/);
  r = await writeSemester(mk(), CTX, { zz: 5 }, false);
  assert.equal(r.stop, true);
});

test('JournalApi: unilesson paths and failCount handling', async () => {
  const calls = [];
  const http = new HttpClient(() => 't', { fetch: async (url, init) => { calls.push([url, JSON.parse(init.body)]);
    const r = url.endsWith('newSemesterMarkItems') ? { successCount: 0, failCount: 1, errors: ['закрыто'] } : { items: [], canGiveSemesterMark: true };
    return new Response(JSON.stringify({ resultCode: 0, actionResult: r }), { status: 200 }); } });
  const api = new JournalApi(http);
  assert.deepEqual(await api.semesterList({ semester: 1, educationYear: 2027 }), { items: [], canGive: true, message: null });
  assert.match(calls[0][0], /\/api\/unilesson\/getMyGradeSemesterMarkList$/);
  await assert.rejects(api.saveSemester([{}]), /не принял 1.*закрыто/);
});

test('bridge allows unilesson, still blocks other sections', async () => {
  assert.ok(PATH_OK.test('/unilesson/newSemesterMarkItems'));
  assert.ok(PATH_OK.test('/journal/NewMarkItemsJournal'));
  assert.ok(!PATH_OK.test('/account/changepassword'));
  assert.ok(!PATH_OK.test('/staff/update'));
});

test('HTTP: /api/semester/* through the app', async () => {
  const express = (await import('express')).default;
  const { createApp } = await import('../src/index.js');
  const f = mk();
  const host = express(); host.use('/', createApp({ journalFactory: () => f, today: () => '2026-12-22' }));
  const srv = host.listen(0); await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/semester`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt() }, body: JSON.stringify(b) }).then((r) => r.json());
  const l = await post('/list', {});
  assert.equal(l.semester, 1); assert.equal(l.educationYear, 2027); assert.equal(l.items.length, 1);
  const st = await post('/students', CTX);
  assert.equal(st.students.length, 4);
  const w = await post('/write', { ...CTX, marks: [{ studentId: 's3', mark: 5 }] });
  assert.equal(w.rows[2].status, 'Поставлено');
  const bad = await fetch(base + '/write', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt() }, body: JSON.stringify({ ...CTX, gradeId: 'x', marks: [] }) });
  assert.equal(bad.status, 400);
  srv.close();
});
