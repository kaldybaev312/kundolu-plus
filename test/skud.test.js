import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { lessonPresence, matchStudents, skudCells, Pl3Client } from '../src/skud.js';
import { createApp } from '../src/index.js';
import { AuthRequired } from '../src/http.js';
import { jwt } from './fake.js';

test('lessonPresence: absent, came after, left before, present, excused', () => {
  assert.equal(lessonPresence(undefined, '08:00-09:20'), null);
  assert.deepEqual(lessonPresence({ p: false }, ''), { state: 'absent', note: 'Не было в лицее', excused: false });
  assert.equal(lessonPresence({ p: false, reason: { label: 'Болезнь', excused: true } }, '').note, 'Не было в лицее (Болезнь, уважительная)');
  assert.equal(lessonPresence({ p: true, in: '17:30' }, '13:00-17:20').state, 'missed');
  assert.equal(lessonPresence({ p: true, in: '08:00', out: '11:40' }, '13:00-17:20').state, 'missed');
  assert.equal(lessonPresence({ p: true, in: '13:10', out: '16:00' }, '13:00-17:20').state, 'present'); // опоздал — но был
  assert.equal(lessonPresence({ p: true }, '').state, 'present');
});

test('matchStudents by FIO: full, shorter, two words; ambiguous not matched', () => {
  const journal = [{ id: 'k1', name: 'Акимов Нуртилек Орозалиевич' }, { id: 'k2', name: 'Ашимов Ырыскелди' }, { id: 'k3', name: 'Петров Иван' }, { id: 'k4', name: 'Сейитов Али Бекович' }];
  const skud = [{ id: 'a', fio: 'АКИМОВ НУРТИЛЕК' }, { id: 'b', fio: 'Ашимов Ырыскелди Шакыпович' }, { id: 'c', fio: 'Сейитов Али Асанович' }, { id: 'd', fio: 'Сейитов Али Маратович' }, { id: 'e', fio: 'Новый Студент' }];
  const r = matchStudents(journal, skud);
  assert.equal(r.map.get('k1').id, 'a');
  assert.equal(r.map.get('k2').id, 'b');
  assert.deepEqual(r.unmatched, ['Петров Иван', 'Сейитов Али Бекович']);
  assert.ok(r.skudOnly.includes('Новый Студент'));
});

test('skudCells builds per-lesson hints', () => {
  const att = { group: { name: 'WEB-26' }, students: [{ id: 'a', fio: 'Акимов Нуртилек', days: { '2026-12-08': { p: false }, '2026-12-10': { p: true, in: '08:10' } } }] };
  const r = skudCells([{ id: 'k1', name: 'Акимов Нуртилек Орозалиевич' }], [{ id: 'c1', day: '2026-12-08', bell: '' }, { id: 'c2', day: '2026-12-10', bell: '' }, { id: 'c3', day: '2026-12-12', bell: '' }], att);
  assert.equal(r.cells.k1.c1.state, 'absent');
  assert.equal(r.cells.k1.c2.state, 'present');
  assert.equal(r.cells.k1.c3, undefined);
});

// ------------------------------------------------------------ через HTTP: прокси к pl3service
let pl3srv, app, base, validated = 0, rejectToken = false;
before(async () => {
  const pl3 = express();
  pl3.get('/api/integration/groups', (q, r) => (q.get('x-api-key') === 'k' ? r.json([{ id: 'a'.repeat(24), name: 'WEB-26' }]) : r.status(403).json({})));
  pl3.get('/api/integration/attendance', (q, r) => r.json({ group: { name: 'WEB-26' }, students: [{ id: 's', fio: 'Акимов Нуртилек', days: { '2026-12-08': { p: false } } }] }));
  pl3srv = pl3.listen(0);
  await new Promise((r) => pl3srv.once('listening', r));
  const pl3url = `http://127.0.0.1:${pl3srv.address().port}`;
  const journal = { editWindow: async () => { validated++; if (rejectToken) throw new AuthRequired(); return ['2026-12-01', '2026-12-14']; } };
  const host = express();
  host.use('/a', createApp({ journalFactory: () => journal, pl3: new Pl3Client({ url: pl3url, key: 'k' }) }));
  host.use('/off', createApp({ journalFactory: () => journal, pl3: new Pl3Client({ url: pl3url, key: '' }) }));
  host.use('/bad', createApp({ journalFactory: () => journal, pl3: new Pl3Client({ url: pl3url, key: 'wrong' }) }));
  app = host.listen(0);
  await new Promise((r) => app.once('listening', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => { pl3srv.close(); app.close(); });
const H = () => ({ Authorization: 'Bearer ' + jwt(), 'Content-Type': 'application/json' });

test('proxy: status, groups, cells; token checked with Kundoluk once', async () => {
  assert.deepEqual(await (await fetch(base + '/a/api/skud/status')).json(), { enabled: true });
  assert.deepEqual(await (await fetch(base + '/off/api/skud/status')).json(), { enabled: false });
  const g = await (await fetch(base + '/a/api/skud/groups', { headers: H() })).json();
  assert.equal(g.groups[0].name, 'WEB-26');
  const body = { group: 'a'.repeat(24), from: '2026-12-01', to: '2026-12-13', students: [{ id: 'k1', name: 'Акимов Нуртилек' }], columns: [{ id: 'c1', day: '2026-12-08' }] };
  const c = await (await fetch(base + '/a/api/skud/cells', { method: 'POST', headers: H(), body: JSON.stringify(body) })).json();
  assert.equal(c.cells.k1.c1.state, 'absent');
  assert.equal(validated, 1); // второй запрос с тем же токеном — без повторной проверки
});

test('proxy refuses: no login, fake token, no key, wrong key', async () => {
  assert.equal((await fetch(base + '/a/api/skud/groups')).status, 401);
  rejectToken = true;
  const fake = { Authorization: 'Bearer ' + jwt(3) + 'x' };
  assert.equal((await fetch(base + '/a/api/skud/groups', { headers: fake })).status, 401);
  rejectToken = false;
  const off = await fetch(base + '/off/api/skud/groups', { headers: H() });
  assert.equal(off.status, 503);
  const bad = await fetch(base + '/bad/api/skud/groups', { headers: { Authorization: 'Bearer ' + jwt(1) } });
  assert.equal(bad.status, 502);
  assert.match((await bad.json()).error, /PL3_KEY/);
});

test('tokenGuard: server cannot reach Kundoluk → SKUD_PASSWORD instead', async () => {
  const { tokenGuard, SkudError } = await import('../src/skud.js');
  const { NetworkError } = await import('../src/http.js');
  const api = { editWindow: async () => { throw new NetworkError('нет связи'); } };
  const s = { token: jwt() };
  const req = (p) => ({ get: (h) => (h === 'x-skud-pass' ? p : '') });
  await assert.rejects(tokenGuard({ password: '' })(s, api, req('')), (e) => e instanceof SkudError && e.status === 503);
  await assert.rejects(tokenGuard({ password: 'pw' })(s, api, req('bad')), (e) => e.code === 'skud_password' && e.status === 401);
  await tokenGuard({ password: 'pw' })(s, api, req('pw'));
});
