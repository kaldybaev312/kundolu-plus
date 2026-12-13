// Движок для браузера: тот же API, что у сервера, но запросы к Kundoluk идут через
// переданный fetch — «мост» во вкладке kundoluk.edu.gov.kg (запросы уходят из браузера учителя).
import { Session } from './auth.js';
import { JournalApi } from './journal.js';
import { ApiError, AuthRequired } from './http.js';
import { todayLocal } from './dates.js';
import { BadRequest, handlers, JOURNAL } from './service.js';

export function createEngine({ getToken, fetch }) {
  return {
    handles: (method, path) => Boolean(handlers[`${method} ${path}`]),
    async call(method, path, { body = {}, query = {} } = {}) {
      const key = `${method} ${path}`;
      const s = new Session(getToken(), { fetch });
      try {
        if (JOURNAL.has(key) || key === 'POST /refresh') {
          if (!s.token || s.isExpired()) throw new AuthRequired();
          if (JOURNAL.has(key)) await s.ensureFresh();
        }
        const data = await handlers[key]({ api: new JournalApi(s.http), session: s, body, query, today: todayLocal() });
        return { status: 200, data: s.token ? { ...data, token: s.token } : data };
      } catch (e) {
        if (e instanceof AuthRequired) return { status: 401, data: { error: e.message || 'Требуется вход', auth: true } };
        if (e instanceof BadRequest) return { status: 400, data: { error: e.message } };
        if (e instanceof ApiError) return { status: 502, data: { error: e.message } };
        console.error('[kundoluk bridge]', e);
        return { status: 500, data: { error: e?.message || 'Ошибка' } };
      }
    },
  };
}
