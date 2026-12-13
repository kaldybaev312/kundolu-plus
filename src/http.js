// Низкоуровневый доступ к API Э-Күндөлүк (встроенный fetch, Node 18+).
import { API, HTTP_TIMEOUT_MS, SITE } from './config.js';

export class ApiError extends Error {
  constructor(message) { super(message); this.name = 'ApiError'; }
}
/** Сессии нет или она истекла: нужен вход. */
export class AuthRequired extends ApiError {
  constructor(message = 'Требуется вход') { super(message); this.name = 'AuthRequired'; }
}
/** Сервер недоступен. */
export class NetworkError extends ApiError {
  constructor(message) { super(message); this.name = 'NetworkError'; }
}

const BASE_HEADERS = {
  Accept: 'application/json',
  'Content-Type': 'application/json',
  CurrentLanguage: 'ru',
  Origin: SITE,
  Referer: SITE + '/',
};

function errorText(status, text) {
  let data;
  try { data = JSON.parse(text); } catch { return text.trim().slice(0, 300) || `HTTP ${status}`; }
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') {
    for (const key of ['resultMessage', 'message', 'error', 'title']) {
      if (typeof data[key] === 'string' && data[key]) return data[key];
    }
  }
  return `HTTP ${status}`;
}

export class HttpClient {
  /**
   * @param {() => string} tokenProvider возвращает '' если вход не выполнен
   * @param {{fetch?: typeof fetch, cookies?: Record<string,string>}} [opts]
   */
  constructor(tokenProvider, opts = {}) {
    this.tokenProvider = tokenProvider;
    this.fetch = opts.fetch || globalThis.fetch;
    this.cookies = { ...(opts.cookies || {}) }; // на случай, если сайт привязывает капчу к cookie
  }

  headers(auth) {
    const h = { ...BASE_HEADERS };
    if (auth) {
      const token = this.tokenProvider();
      if (!token) throw new AuthRequired();
      h.Authorization = 'Bearer ' + token;
    }
    const cookie = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookie) h.Cookie = cookie;
    return h;
  }

  rememberCookies(response) {
    const list = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
    for (const line of list) {
      const [pair] = String(line).split(';');
      const i = pair.indexOf('=');
      if (i > 0) this.cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    }
  }

  /** JSON ответа 2xx; иначе типизированная ошибка. */
  async requestJson(method, path, body, { auth = true } = {}) {
    const headers = this.headers(auth);
    let response, text;
    try {
      response = await this.fetch(API + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      text = await response.text();
    } catch (e) {
      throw new NetworkError(e?.kdMessage || 'Нет связи с сайтом Э-Күндөлүк. Проверьте интернет.');
    }
    this.rememberCookies(response);
    if (response.status === 401) {
      // Вход отвечает 401 на неверный пароль/капчу — показываем текст сайта, а не «сессия истекла».
      if (!auth) throw new ApiError(errorText(401, text) || 'Неверный логин, пароль или код');
      throw new AuthRequired('Сессия истекла, войдите снова');
    }
    if (!response.ok) throw new ApiError(errorText(response.status, text));
    try { return JSON.parse(text); } catch { throw new ApiError('Сайт вернул не JSON'); }
  }

  /** POST на эндпоинт с конвертом {resultCode, resultMessage, actionResult}. */
  async call(path, body = {}) {
    const data = await this.requestJson('POST', path, body);
    if (!data || typeof data !== 'object' || !('resultCode' in data)) throw new ApiError('Неизвестный формат ответа сайта');
    if (data.resultCode !== 0) throw new ApiError(data.resultMessage || 'Ошибка API');
    return data.actionResult;
  }
}
