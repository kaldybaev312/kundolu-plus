// Express: API без состояния + страница. Сервер ничего не хранит: токен приходит
// в заголовке Authorization, Excel-файл обрабатывается в памяти и сразу забывается.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import multer from 'multer';

import { APP_VERSION, MAX_EXCEL_BYTES, SITE } from './config.js';
import { isIsoDate, todayLocal } from './dates.js';
import { ApiError, AuthRequired, NetworkError } from './http.js';
import { Session, tokenExpiry } from './auth.js';
import { JournalApi } from './journal.js';
import * as excel from './excel.js';
import * as ktp from './ktp.js';
import { Pl3Client, SkudError, skudCells, tokenGuard } from './skud.js';
import { BadRequest, expires, handlers, JOURNAL } from './service.js';
import { createRelay } from './relay.js';
import { summaryDocx } from './summaryDocx.js';
import fs from 'node:fs';

/** Проверка (с кэшем на 10 минут), отвечает ли сайт Kundoluk этому серверу. 'ok' | 'blocked'. */
export function reachability(f = globalThis.fetch, ttlMs = 10 * 60_000) {
  if (process.env.KUNDOLUK_MODE === 'bridge') return async () => 'blocked';
  if (process.env.KUNDOLUK_MODE === 'server') return async () => 'ok';
  let cached = null, at = 0, pending = null;
  return async () => {
    if (cached && Date.now() - at < ttlMs) return cached;
    pending ||= f(SITE + '/', { method: 'GET', signal: AbortSignal.timeout(6000) })
      .then(() => 'ok', () => 'blocked')
      .then((v) => { cached = v; at = Date.now(); pending = null; return v; });
    return pending;
  };
}

export const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)));
export const TEMPLATES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const SUMMARY_TEMPLATE = fs.readFileSync(path.join(TEMPLATES_DIR, 'summary.docx'));
export const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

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
  const reach = opts.reach || reachability(sessionOptions.fetch);
  const relay = opts.relay || createRelay();
  const r = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_EXCEL_BYTES, files: 1 } });
  // ---- ретранслятор моста. Вкладка Kundoluk шлёт «простые» запросы (text/plain, без предзапроса CORS).
  const KD_ORIGIN = 'https://kundoluk.edu.gov.kg';
  r.use('/relay', (req, res, next) => {
    if (req.get('origin') === KD_ORIGIN) { res.set('Access-Control-Allow-Origin', KD_ORIGIN); res.set('Vary', 'Origin'); }
    res.set('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') { res.set('Access-Control-Allow-Methods', 'POST'); res.set('Access-Control-Allow-Headers', 'Content-Type'); return res.sendStatus(204); }
    next();
  }, express.text({ type: () => true, limit: '5mb' }), (req, _res, next) => {
    try { req.body = typeof req.body === 'string' && req.body ? JSON.parse(req.body) : req.body || {}; } catch { req.body = {}; }
    next();
  });
  const relayErr = (res, e) => res.status(e.status || 500).json({ error: e.message });
  r.post('/relay/poll', async (req, res) => { try { res.json(await relay.poll(req.body.ch, { fresh: Boolean(req.body.fresh) })); } catch (e) { relayErr(res, e); } });
  r.post('/relay/close', (req, res) => res.json({ ok: relay.close(String(req.body?.ch || '')) }));
  r.post('/relay/result', (req, res) => { try { const b = req.body; res.json({ ok: relay.result(b.ch, b.id, b.status, b.text) }); } catch (e) { relayErr(res, e); } });
  r.post('/relay/call', async (req, res) => { try { res.json(await relay.call(req.body.ch, req.body)); } catch (e) { relayErr(res, e); } });
  r.post('/relay/status', (req, res) => res.json({ bridge: relay.alive(String(req.body?.ch || '')) }));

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
  // Достаёт ли сервер до сайта Kundoluk. Нет (сайт не пускает зарубежные серверы) — страница работает через «мост».
  r.get('/health', wrap(async (_req, res) => {
    res.json({ ok: true, version: APP_VERSION, today: today(), kundoluk: await reach() });
  }));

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

  // Журнал и расчёты — общая логика с браузерным «мостом» (service.js)
  for (const [key, fn] of Object.entries(handlers)) {
    const [method, path] = key.split(' ');
    r[method.toLowerCase()](path, wrap(async (req, res) => {
      let s, api;
      if (JOURNAL.has(key)) [s, api] = await fresh(req);
      else if (key === 'POST /refresh') s = session(req);
      const data = await fn({ api, session: s, body: req.body || {}, query: req.query, today: today() });
      reply(res, data, s);
    }));
  }

  // ------------------------------------------------------------ КТП / Excel / Word
  async function book(req) {
    if (!req.file) throw new BadRequest('Файл не передан');
    const name = req.file.originalname || '';
    if (!/\.(xlsx|xlsm|docx|doc)$/i.test(name)) throw new excel.ExcelError('Нужен файл Excel (.xlsx) или Word (.docx)');
    return ktp.openBook(req.file.buffer, name);
  }
  const layoutIn = (f) => {
    const start = Number(f.start_row ?? 2);
    if (!Number.isInteger(start)) throw new BadRequest('«Первая строка» должна быть числом');
    const col = (v, d) => String(v ?? d).trim().toUpperCase();
    return { sheet: f.sheet || '', topic_col: col(f.topic_col, 'B'), task_col: col(f.task_col, ''), hours_col: col(f.hours_col, ''), start_row: start };
  };

  /** Листы/таблицы, найденные столбцы, заголовок файла (для определения предмета), сводка. */
  // Сводная ведомость в Word: данные уже посчитаны в браузере, сервер только заполняет шаблон
  r.post('/summary/docx', wrap(async (req, res) => {
    const sheets = Array.isArray(req.body?.sheets) ? req.body.sheets : [];
    if (!sheets.length || sheets.length > 24) throw new BadRequest('Нет данных для ведомости');
    for (const sh of sheets) if (!Array.isArray(sh?.subjects) || !Array.isArray(sh?.rows)) throw new BadRequest('Неверные данные ведомости');
    let tpl = SUMMARY_TEMPLATE;
    if (req.body.template) { tpl = Buffer.from(String(req.body.template), 'base64'); if (tpl.length < 100) throw new BadRequest('Шаблон пустой'); }
    let buf;
    try { buf = await summaryDocx(tpl, sheets); } catch (e) { throw new BadRequest(e.message); }
    const name = String(req.body.filename || 'Сводная ведомость').replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 120) + '.docx';
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.set('Content-Disposition', `attachment; filename="summary.docx"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(buf);
  }));

  r.post('/excel/inspect', upload.single('file'), wrap(async (req, res) => {
    const b = await book(req);
    const layout = ktp.detectBook(b, req.body?.sheet || '');
    let summary = null;
    if (layout) {
      const rows = ktp.rowsFromGrid(b.grid(layout.sheet), layout, { keepBlank: false });
      summary = { topics: rows.length, first: rows[0]?.topic || '', last: rows.at(-1)?.topic || '' };
    }
    res.json({ kind: b.kind, sheets: b.names, layout, title: b.title, summary });
  }));

  r.post('/excel/rows', upload.single('file'), wrap(async (req, res) => {
    const f = req.body || {};
    const layout = layoutIn(f);
    if (!layout.topic_col) throw new BadRequest('Укажите столбец темы');
    const b = await book(req);
    const keepBlank = !['0', 'false', ''].includes(String(f.keep_blank ?? '1'));
    const hoursPerLesson = Math.max(0, Math.min(8, Number(f.per_lesson) || 0));
    const grid = b.grid(layout.sheet && b.names.includes(layout.sheet) ? layout.sheet : b.names[0]);
    if (layout.sheet && !b.names.includes(layout.sheet)) throw new excel.ExcelError(`Лист «${layout.sheet}» не найден`);
    res.json({ rows: ktp.rowsFromGrid(grid, layout, { keepBlank, hoursPerLesson }) });
  }));

  // ------------------------------------------------------------ СКУД (pl3service)
  r.get('/skud/status', (_req, res) => res.json({ enabled: pl3.enabled }));

  r.get('/skud/groups', wrap(async (req, res) => {
    const [s, api] = await fresh(req);
    await guard(s, api, req);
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
    await guard(s, api, req);
    reply(res, skudCells(students, columns, await pl3.attendance(b.group, b.from, b.to)), s);
  }));

  // ------------------------------------------------------------ ошибки
  // eslint-disable-next-line no-unused-vars
  r.use((err, _req, res, _next) => {
    if (err instanceof AuthRequired) return res.status(401).json({ error: err.message || 'Требуется вход', auth: true });
    if (err instanceof SkudError) return res.status(err.status).json({ error: err.message, code: err.code });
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
  // Модули для браузерного «моста» (те же проверки записи, что и на сервере)
  app.use('/src', express.static(SRC_DIR, { index: false, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
  app.get('/', (req, res, next) => {
    // Под префиксом нужен завершающий «/», иначе относительные пути API уйдут мимо.
    if (req.baseUrl && !req.originalUrl.split('?')[0].endsWith('/')) return res.redirect(301, req.baseUrl + '/');
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'), (err) => err && next(err));
  });
  return app;
}
