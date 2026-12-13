import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createRelay } from '../src/relay.js';
import { createApp } from '../src/index.js';

const CH = 'a'.repeat(64);

test('relay: call waits for bridge, bridge polls and answers', async () => {
  const r = createRelay({ pollMs: 200, callMs: 500 });
  assert.deepEqual(await r.call(CH, { path: '/journal/X' }), { status: 0, bridge: false }); // моста ещё нет
  const poll1 = r.poll(CH);                     // мост подключился
  assert.equal(r.alive(CH), true);
  const call = r.call(CH, { path: '/journal/GetLessonEditWindows', body: '{}' });
  const { jobs } = await poll1;
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].path, '/journal/GetLessonEditWindows');
  assert.equal(r.result(CH, jobs[0].id, 200, '{"resultCode":0}'), true);
  assert.deepEqual(await call, { status: 200, text: '{"resultCode":0}' });
  assert.equal((await r.call(CH, { path: '/account/login' })).status, 403);   // только журнал
  assert.throws(() => r.poll('bad'), /канал/);
  const t = await r.call(CH, { path: '/journal/Y' });                          // мост не ответил
  assert.equal(t.timeout, true);
});

test('relay: bridge gone (tab closed) → fast error, not a minute of waiting', async () => {
  const r = createRelay({ pollMs: 100, callMs: 5000, pickupMs: 150 });
  await r.poll(CH);                       // мост был, потом вкладку закрыли
  const t0 = Date.now();
  const res = await r.call(CH, { path: '/journal/A' });
  assert.equal(res.bridge, false);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(r.alive(CH), false);
});

test('relay: close switches the bridge off; a new «⚡» reopens', async () => {
  const r = createRelay({ pollMs: 5000, callMs: 5000 });
  const waiting = r.poll(CH, { fresh: true });
  assert.equal(r.close(CH), true);
  assert.deepEqual(await waiting, { jobs: [], closed: true });          // ждущий опрос узнал сразу
  assert.deepEqual(await r.poll(CH), { jobs: [], closed: true });      // и следующие тоже
  assert.equal(r.alive(CH), false);
  assert.equal((await r.call(CH, { path: '/journal/A' })).bridge, false);
  const again = r.poll(CH, { fresh: true });                            // закладку нажали заново
  assert.equal(r.alive(CH), true);
  r.close(CH); await again;
});

test('relay over HTTP: CORS for Kundoluk origin, text/plain bodies', async () => {
  const host = express();
  host.use('/', createApp({ relay: createRelay({ pollMs: 300, callMs: 2000 }) }));
  const srv = host.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/relay`;
  const kd = { Origin: 'https://kundoluk.edu.gov.kg' };
  const pollP = fetch(base + '/poll', { method: 'POST', headers: kd, body: JSON.stringify({ ch: CH }) });
  await new Promise((r) => setTimeout(r, 50));
  const callP = fetch(base + '/call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ch: CH, path: '/journal/A', body: '{}' }) });
  const pr = await pollP;
  assert.equal(pr.headers.get('access-control-allow-origin'), 'https://kundoluk.edu.gov.kg');
  const { jobs } = await pr.json();
  await fetch(base + '/result', { method: 'POST', headers: kd, body: JSON.stringify({ ch: CH, id: jobs[0].id, status: 200, text: 'ok' }) });
  assert.deepEqual(await (await callP).json(), { status: 200, text: 'ok' });
  const st = await (await fetch(base + '/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ch: CH }) })).json();
  assert.equal(st.bridge, true);
  srv.close();
});
