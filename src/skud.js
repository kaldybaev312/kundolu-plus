// Посещаемость из СКУД (pl3service) — подсказки «Н» в таблице оценок.
// Н никогда не ставится сама: программа только предлагает, учитель одобряет, затем «Записать».
import { createHash, timingSafeEqual } from 'node:crypto';
import { normName } from './marks.js';

export const DEFAULT_PL3_URL = 'https://pl3service.onrender.com';

export class SkudError extends Error {
  constructor(message, status = 502) { super(message); this.name = 'SkudError'; this.status = status; }
}

export class Pl3Client {
  constructor({ url = process.env.PL3_URL || DEFAULT_PL3_URL, key = process.env.PL3_KEY || '', fetch: f } = {}) {
    this.url = String(url).replace(/\/+$/, '');
    this.key = key;
    this.fetch = f || globalThis.fetch;
  }
  get enabled() { return Boolean(this.key); }
  async get(path) {
    if (!this.key) throw new SkudError('СКУД не подключён: на сервере не задан PL3_KEY', 503);
    let r;
    try {
      // pl3service на бесплатном Render может «просыпаться» до минуты
      r = await this.fetch(this.url + path, { headers: { 'X-Api-Key': this.key, Accept: 'application/json' }, signal: AbortSignal.timeout(75_000) });
    } catch {
      throw new SkudError('pl3service не отвечает. Если он «спал», подождите минуту и повторите.');
    }
    const data = await r.json().catch(() => ({}));
    if (r.status === 403) throw new SkudError('pl3service не принял ключ: PL3_KEY здесь и KUNDOLUK_API_KEY там должны совпадать', 502);
    if (!r.ok) throw new SkudError(data.error || `pl3service: ошибка ${r.status}`);
    return data;
  }
  groups() { return this.get('/api/integration/groups'); }
  attendance(group, from, to) {
    const q = new URLSearchParams({ group, from, to });
    return this.get('/api/integration/attendance?' + q);
  }
}

const minutes = (hhmm) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || '')); return m ? +m[1] * 60 + +m[2] : null; };

/** Был ли ученик на паре: день СКУД + звонок урока «13:00-17:20». */
export function lessonPresence(day, bell) {
  if (!day) return null; // выходной, будущее или нет данных
  if (!day.p) {
    const why = day.reason ? ` (${day.reason.label}${day.reason.excused ? ', уважительная' : ''})` : '';
    return { state: 'absent', note: `Не было в лицее${why}`, excused: Boolean(day.reason?.excused) };
  }
  const [a, b] = String(bell || '').split('-');
  const start = minutes(a), end = minutes(b);
  const tin = minutes(day.in), tout = minutes(day.out);
  if (end !== null && tin !== null && tin >= end) return { state: 'missed', note: `Пришёл в ${day.in}, после пары (${bell})` };
  if (start !== null && tout !== null && tout <= start) return { state: 'missed', note: `Ушёл в ${day.out}, до пары (${bell})` };
  return { state: 'present', note: day.in ? `Пришёл в ${day.in}` : 'Был в лицее' };
}

/** Сопоставить учеников журнала с учениками СКУД по ФИО. */
export function matchStudents(journal, skud) {
  const list = skud.map((s) => ({ s, n: normName(s.fio) }));
  const out = new Map(), unmatched = [];
  for (const st of journal) {
    const n = normName(st.name), w = n.split(' ');
    const tries = [
      (x) => x.n === n,
      (x) => x.n.startsWith(n + ' ') || n.startsWith(x.n + ' '),
      (x) => w.length >= 2 && x.n.split(' ').slice(0, 2).join(' ') === w.slice(0, 2).join(' '),
    ];
    let hit = null;
    for (const f of tries) { const h = list.filter(f); if (h.length === 1) { hit = h[0].s; break; } if (h.length > 1) break; }
    if (hit) out.set(st.id, hit); else unmatched.push(st.name);
  }
  const used = new Set([...out.values()].map((s) => s.id));
  return { map: out, unmatched, skudOnly: skud.filter((s) => !used.has(s.id)).map((s) => s.fio) };
}

/** students: [{id, name}], columns: [{id, day, bell}] → {cells: {studentId: {colId: {state, note}}}, unmatched, skudOnly}. */
export function skudCells(students, columns, attendance) {
  const { map, unmatched, skudOnly } = matchStudents(students, attendance.students || []);
  const cells = {};
  for (const st of students) {
    const sk = map.get(st.id);
    if (!sk) continue;
    const row = {};
    for (const c of columns) { const v = lessonPresence(sk.days?.[c.day], c.bell); if (v) row[c.id] = v; }
    cells[st.id] = row;
  }
  return { cells, unmatched, skudOnly, group: attendance.group };
}

/**
 * Проверить, что токен настоящий (сайт Kundoluk его принимает) — данные СКУД не отдаются по поддельному JWT.
 * Если сервер до Kundoluk не достаёт (Render за границей), вместо этого нужен пароль SKUD_PASSWORD
 * (заголовок X-Skud-Pass).
 */
export function tokenGuard({ ttlMs = 10 * 60_000, password = process.env.SKUD_PASSWORD || '' } = {}) {
  const ok = new Map();
  const same = (a, b) => { const x = createHash('sha256').update(String(a)).digest(), y = createHash('sha256').update(String(b)).digest(); return timingSafeEqual(x, y); };
  return async (session, api, req) => {
    const h = createHash('sha256').update(session.token).digest('hex');
    const until = ok.get(h);
    if (until && until > Date.now()) return;
    try {
      await api.editWindow(); // AuthRequired / ApiError, если сайт не принял токен
    } catch (e) {
      if (e?.name !== 'NetworkError') throw e;
      const given = req?.get?.('x-skud-pass') || '';
      if (!password) throw new SkudError('Сервер не достаёт до сайта Kundoluk, чтобы проверить вход. Задайте на Render переменную SKUD_PASSWORD — тогда СКУД будет открываться по паролю.', 503);
      if (!given || !same(given, password)) throw Object.assign(new SkudError('Нужен пароль СКУД', 401), { code: 'skud_password' });
    }
    ok.set(h, Date.now() + ttlMs);
    if (ok.size > 500) for (const [k, v] of ok) if (v < Date.now()) ok.delete(k);
  };
}
