// Express: API без состояния + страница. Сервер ничего не хранит: токен приходит
// в заголовке Authorization, Excel-файл обрабатывается в памяти и сразу забывается.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import multer from 'multer';

import { APP_VERSION, MAX_EXCEL_BYTES } from './config.js';
import { isIsoDate, todayLocal } from './dates.js';
import { ApiError, AuthRequired, NetworkError } from './http.js';
import { Session, tokenExpiry } from './auth.js';
import { JournalApi } from './journal.js';
import { content, lessonCmp, parseKey } from './models.js';
import { buildCatalog, storedRow, weeksPlan } from './schedule.js';
import * as excel from './excel.js';
import { loadState } from './journalState.js';
import { autoOffset, buildPlan } from './mapping.js';
import { processLesson, RowConflict } from './filler.js';
import { Pl3Client, SkudError, skudCells, tokenGuard } from './skud.js';
import { autoMarks, loadRange, pickSlots, matchPasted, parseMarkInput, planMarks, writeMarks } from './marks.js';

export const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

class BadRequest extends Error {}

const expires = (t) => tokenExpiry(t)?.toISOString() ?? null;

function lessonIn(d) {
  if (!d || typeof d !== 'object' || !isIsoDate(d.day)) throw new BadRequest('Неверные данные урока');
  try { parseKey(d.k); } catch { throw new BadRequest('Неверные данные урока'); }
  return { k: String(d.k), day: d.day, n: parseInt(d.n, 10) || 0, id: d.id ? String(d.id) : null, g: d.g ? String(d.g) : '' };
}
const contentIn = (d) => content(d?.topic, d?.task);
const rowsIn = (list) => (Array.isArray(list) ? list : []).map((r) => ({ number: parseInt(r.number, 10), ...contentIn(r) }));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Только API — смонтируйте в своём приложении: app.use('/kundoluk/api', createRouter()).
 * @param {{journalFactory?: (session) => any, sessionOptions?: object, today?: () => string}} [opts]
 *   journalFactory — подменить сайт (тесты, свой прокси); sessionOptions — например {fetch} для прокси.
 */
export function createRouter(opts = {}) {
  const makeJournal = opts.journalFactory || ((s) => new JournalApi(s.http));
  const today = opts.today || (() => todayLocal());
  const sessionOptions = opts.sessionOptions || {};
  const pl3 = opts.pl3 || new Pl3Client();
  const guard = opts.tokenGuard || tokenGuard();
  const r = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_EXCEL_BYTES, files: 1 } });
  r.use(express.json({ limit: '5mb' }));

  function session(req) {
    const h = req.get('authorization') || '';
    const token = /^bearer /i.test(h) ? h.slice(7).trim() : '';
    const s = new Session(token, sessionOptions);
    if (!token || s.isExpired()) throw new AuthRequired();
    return s;
  }
  async function fresh(req) {
    const s = session(req);
    await s.ensureFresh();
    return [s, makeJournal(s)];
  }
  // Обновлённый токен возвращается браузеру в каждом ответе.
  const reply = (res, data, s) => res.json(s ? { ...data, token: s.token } : data);

  // ------------------------------------------------------------ вход
  r.get('/health', (_req, res) => res.json({ ok: true, version: APP_VERSION, today: today() }));

  r.get('/captcha', wrap(async (_req, res) => {
    const s = new Session('', sessionOptions);
    const c = await s.captcha();
    res.json({ ...c, cookies: s.http.cookies });
  }));

  r.post('/login', wrap(async (req, res) => {
    const b = req.body || {};
    const s = new Session('', { ...sessionOptions, cookies: b.cookies && typeof b.cookies === 'object' ? b.cookies : {} });
    if (!String(b.username || '').trim() || !b.password) throw new BadRequest('Введите логин и пароль');
    const result = await s.login({ username: b.username, password: String(b.password), captchaId: b.captchaId,
      captchaText: b.captchaText || '', code: b.code || '' });
    if (result.needsCode) return res.json({ needsCode: true });
    res.json({ token: result.token, expires: expires(result.token) });
  }));

  r.post('/token', wrap(async (req, res) => {
    const s = new Session('', sessionOptions);
    s.useToken(req.body?.token);
    res.json({ token: s.token, expires: expires(s.token) });
  }));

  r.post('/refresh', wrap(async (req, res) => {
    const s = session(req);
    await s.ensureFresh();
    reply(res, { expires: expires(s.token) }, s);
  }));

  // ------------------------------------------------------------ расписание
  r.get('/weeks', (_req, res) => res.json(weeksPlan(today())));

  r.get('/week', wrap(async (req, res) => {
    if (!isIsoDate(req.query.date)) throw new BadRequest('Неверная дата');
    const [s, api] = await fresh(req);
    const rows = await api.weekSchedule(req.query.date);
    reply(res, { rows: rows.map(storedRow) }, s);
  }));

  r.post('/catalog', (req, res) => {
    const rows = req.body?.rows;
    if (!Array.isArray(rows)) throw new BadRequest('Неверные данные расписания');
    res.json({ subjects: buildCatalog(rows) });
  });

  // ------------------------------------------------------------ excel
  async function workbook(req) {
    if (!req.file) throw new BadRequest('Файл не передан');
    return excel.openWorkbook(req.file.buffer, req.file.originalname);
  }

  r.post('/excel/inspect', upload.single('file'), wrap(async (req, res) => {
    const wb = await workbook(req);
    res.json({ sheets: excel.sheetNames(wb), layout: excel.detectLayoutAny(wb, req.body?.sheet || '') });
  }));

  r.post('/excel/rows', upload.single('file'), wrap(async (req, res) => {
    const f = req.body || {};
    const start = Number(f.start_row ?? 2);
    if (!Number.isInteger(start)) throw new BadRequest('«Первая строка» должна быть числом');
    const wb = await workbook(req);
    const layout = { sheet: f.sheet || '', topic_col: String(f.topic_col || 'B').trim().toUpperCase(),
      task_col: String(f.task_col || 'C').trim().toUpperCase(), start_row: start };
    const keepBlank = !['0', 'false', ''].includes(String(f.keep_blank ?? '1'));
    res.json({ rows: excel.readRows(wb, layout, keepBlank) });
  }));

  // ------------------------------------------------------------ журнал
  r.post('/state', wrap(async (req, res) => {
    const lessons = (req.body?.lessons || []).map(lessonIn).sort(lessonCmp);
    const [s, api] = await fresh(req);
    const window = await api.editWindow(today());
    const st = await loadState(api, lessons, today());
    reply(res, { window, ...st }, s);
  }));

  r.post('/plan', (req, res) => {
    const b = req.body || {};
    const rows = rowsIn(b.rows), lessons = (b.lessons || []).map(lessonIn);
    const currents = (b.currents || []).map(contentIn), conflicts = (b.conflicts || []).map(Boolean);
    const window = b.window;
    if (!Array.isArray(window) || window.length !== 2 || !window.every(isIsoDate)
      || lessons.length !== currents.length || lessons.length !== conflicts.length
      || rows.some((x) => !Number.isInteger(x.number))) throw new BadRequest('Неверные данные плана');
    const auto = autoOffset(rows, currents);
    const first = b.first === null || b.first === undefined || b.first === '' ? null : parseInt(b.first, 10);
    const offset = Number.isInteger(first) ? first : auto ?? 0;
    res.json({ auto, offset, items: buildPlan(rows, lessons, currents, conflicts, offset, window) });
  });

  /** Записать ОДИН урок. Браузер идёт по пакету сам — поэтому работают прогресс и «Стоп». */
  r.post('/write', wrap(async (req, res) => {
    const b = req.body || {};
    const lesson = lessonIn(b.lesson);
    if (!lesson.id) throw new BadRequest('У урока нет ID — запись невозможна');
    const siblings = (b.siblings || []).map(lessonIn).filter((l) => l.id && l.day === lesson.day);
    const [s, api] = await fresh(req);
    const window = await api.editWindow(today());
    reply(res, await processLesson(api, lesson, siblings, contentIn(b.wanted), Boolean(b.replace), window), s);
  }));

  // ------------------------------------------------------------ оценки
  r.post('/marks/grid', wrap(async (req, res) => {
    const lesson = lessonIn(req.body?.lesson);
    if (!lesson.id) throw new BadRequest('У урока нет ID');
    const [s, api] = await fresh(req);
    reply(res, await api.marksGrid(lesson), s);
  }));

  function wantedIn(list) {
    const wanted = {};
    for (const m of Array.isArray(list) ? list : []) {
      if (!m?.studentId) continue;
      try { wanted[String(m.studentId)] = parseMarkInput(m.value); } catch (e) { throw new BadRequest(e.message); }
    }
    return wanted;
  }

  /** Предпросмотр без записи: что будет поставлено/заменено. */
  r.post('/marks/plan', (req, res) => {
    const g = req.body?.grid, lesson = lessonIn(req.body?.lesson);
    if (!g || !Array.isArray(g.students)) throw new BadRequest('Нет списка учеников');
    res.json({ rows: planMarks(g, lesson.id, wantedIn(req.body?.marks), Boolean(req.body?.replace)) });
  });

  r.post('/marks/write', wrap(async (req, res) => {
    const lesson = lessonIn(req.body?.lesson);
    if (!lesson.id) throw new BadRequest('У урока нет ID — запись невозможна');
    const wanted = wantedIn(req.body?.marks);
    const [s, api] = await fresh(req);
    try {
      reply(res, await writeMarks(api, lesson, wanted, Boolean(req.body?.replace)), s);
    } catch (e) {
      if (e?.name === 'AuthRequired') throw e;
      const grid = await api.marksGrid(lesson).catch(() => null);
      reply(res, { rows: [], grid, stop: true, conflict: e instanceof RowConflict, message: e.message }, s);
    }
  }));

  /** Все уроки периода одной таблицей (сетки сайта склеиваются). */
  r.post('/marks/range', wrap(async (req, res) => {
    const lessons = (req.body?.lessons || []).map(lessonIn).filter((l) => l.id);
    if (!lessons.length) throw new BadRequest('В выбранном периоде нет уроков');
    if (lessons.length > 400) throw new BadRequest('Слишком длинный период');
    const [s, api] = await fresh(req);
    reply(res, await loadRange(api, lessons), s);
  }));

  /**
   * Подбор оценок под итоговую.
   * students: [{id, existing: [числа], empty: сколько пустых уроков, take: сколько ставить, target}], min, roll
   * → [{id, marks, slots (индексы среди пустых), average, final, reachable}]
   */
  r.post('/marks/auto', (req, res) => {
    const b = req.body || {};
    const min = Math.min(5, Math.max(2, parseInt(b.min, 10) || 3)), max = 5;
    const roll = parseInt(b.roll, 10) || 0;
    const results = (Array.isArray(b.students) ? b.students : []).map((x) => {
      const target = parseInt(x.target, 10);
      if (!(target >= 2 && target <= 5)) return { id: x.id, error: 'итоговая должна быть 2–5' };
      const empty = Math.max(0, Math.min(400, parseInt(x.empty ?? x.slots, 10) || 0));
      const take = Math.max(0, Math.min(empty, parseInt(x.take ?? empty, 10)));
      const slots = pickSlots(empty, Number.isFinite(take) ? take : empty, x.id, roll);
      const existing = (Array.isArray(x.existing) ? x.existing : []).map(Number);
      return { id: x.id, slots, ...autoMarks(existing, slots.length, target,
        { min: Math.min(min, target), max, variety: b.variety !== false, seed: x.id, roll }) };
    });
    res.json({ results });
  });

  r.post('/marks/match', (req, res) => {
    const students = (req.body?.students || []).filter((x) => x?.id).map((x) => ({ id: String(x.id), name: String(x.name || '') }));
    res.json({ rows: matchPasted(req.body?.text || '', students) });
  });

  // ------------------------------------------------------------ СКУД (pl3service)
  r.get('/skud/status', (_req, res) => res.json({ enabled: pl3.enabled }));

  r.get('/skud/groups', wrap(async (req, res) => {
    const [s, api] = await fresh(req);
    await guard(s, api);
    reply(res, { groups: await pl3.groups() }, s);
  }));

  /** {group, from, to, students:[{id,name}], columns:[{id,day,bell}]} → подсказки по ячейкам. */
  r.post('/skud/cells', wrap(async (req, res) => {
    const b = req.body || {};
    if (!/^[0-9a-f]{24}$/i.test(String(b.group || ''))) throw new BadRequest('Выберите группу СКУД');
    if (!isIsoDate(b.from) || !isIsoDate(b.to)) throw new BadRequest('Неверный период');
    const students = (Array.isArray(b.students) ? b.students : []).filter((x) => x?.id).map((x) => ({ id: String(x.id), name: String(x.name || '') }));
    const columns = (Array.isArray(b.columns) ? b.columns : []).filter((c) => c?.id && isIsoDate(c.day)).map((c) => ({ id: String(c.id), day: c.day, bell: String(c.bell || '') }));
    const [s, api] = await fresh(req);
    await guard(s, api);
    reply(res, skudCells(students, columns, await pl3.attendance(b.group, b.from, b.to)), s);
  }));

  // ------------------------------------------------------------ ошибки
  // eslint-disable-next-line no-unused-vars
  r.use((err, _req, res, _next) => {
    if (err instanceof AuthRequired) return res.status(401).json({ error: err.message || 'Требуется вход', auth: true });
    if (err instanceof SkudError) return res.status(err.status).json({ error: err.message });
    if (err instanceof BadRequest || err instanceof excel.ExcelError) return res.status(400).json({ error: err.message });
    if (err instanceof multer.MulterError) {
      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
        .json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Файл слишком большой (максимум 8 МБ)' : err.message });
    }
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Неверный JSON' });
    if (err instanceof NetworkError || err instanceof ApiError) return res.status(502).json({ error: err.message });
    console.error('[kundoluk]', err);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  });
  return r;
}

/**
 * Страница + API одним приложением. Можно запустить отдельно или вложить:
 *   app.use('/kundoluk', createApp())   →   страница на /kundoluk/, API на /kundoluk/api
 */
export function createApp(opts = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use('/api', createRouter(opts));
  app.get('/', (req, res, next) => {
    // Под префиксом нужен завершающий «/», иначе относительные пути API уйдут мимо.
    if (req.baseUrl && !req.originalUrl.split('?')[0].endsWith('/')) return res.redirect(301, req.baseUrl + '/');
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'), (err) => err && next(err));
  });
  return app;
}
