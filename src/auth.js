// Вход по логину/паролю/капче, срок токена и автопродление сессии.
//   GET  /account/captcha         -> {captchaId, captchaImage (base64 PNG)}
//   POST /account/login           -> {accessToken} или {twoFactorVerificationPhase: true}
//   POST /account/refreshsession  -> {accessToken}
import { TOKEN_REFRESH_MARGIN_MS } from './config.js';
import { ApiError, AuthRequired, HttpClient } from './http.js';

/** exp из JWT (подпись не проверяется — только для расчёта времени). */
export function tokenExpiry(token) {
  try {
    // Работает и в Node, и в браузере (без Buffer)
    let b64 = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    b64 += '='.repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    const exp = Number(payload.exp);
    return Number.isFinite(exp) ? new Date(Math.trunc(exp) * 1000) : null;
  } catch {
    return null;
  }
}

/** Те же запасные варианты, что у официального клиента. */
export function extractToken(data) {
  if (!data || typeof data !== 'object') return null;
  for (const c of [data, data.actionResult, data.data]) {
    if (c && typeof c === 'object') {
      for (const key of ['accessToken', 'AccessToken']) if (typeof c[key] === 'string' && c[key]) return c[key];
    }
  }
  return null;
}

const stripBearer = (t) => { t = String(t || '').trim(); return /^bearer /i.test(t) ? t.slice(7).trim() : t; };

/** Хранит токен в памяти (на диск ничего не пишет) и держит его свежим. */
export class Session {
  constructor(token = '', opts = {}) {
    this.token = stripBearer(token);
    this.http = new HttpClient(() => this.token, opts);
  }

  isExpired(now = new Date()) {
    const exp = tokenExpiry(this.token);
    return exp !== null && exp <= now;
  }

  isLoggedIn() { return Boolean(this.token) && !this.isExpired(); }

  async captcha() {
    const data = await this.http.requestJson('GET', '/account/captcha', undefined, { auth: false });
    if (!data?.captchaId || !data?.captchaImage) throw new ApiError('Не удалось получить капчу');
    return { captchaId: data.captchaId, image: data.captchaImage };
  }

  /** @returns {{token: string|null, needsCode: boolean}} */
  async login({ username, password, captchaId = null, captchaText = '', code = '' }) {
    const body = { userName: String(username).trim(), password };
    if (code) body.verificationCode = String(code).trim();
    else Object.assign(body, { captchaCode: captchaId || null, captchaText: String(captchaText).trim() });
    const data = await this.http.requestJson('POST', '/account/login', body, { auth: false });
    if (data?.twoFactorVerificationPhase) return { token: null, needsCode: true };
    const token = extractToken(data);
    if (!token) throw new ApiError(data?.resultMessage || 'Сайт не вернул токен. Проверьте логин, пароль и капчу.');
    this.token = token;
    return { token, needsCode: false };
  }

  /** Запасной путь: токен, вставленный вручную. */
  useToken(token) {
    token = stripBearer(token);
    if (tokenExpiry(token) === null) throw new ApiError('Это не похоже на токен Э-Күндөлүк');
    this.token = token;
    if (this.isExpired()) throw new AuthRequired('Срок действия токена истёк');
  }

  /** Вызывать перед каждой пачкой запросов. AuthRequired — пользователю нужно войти. */
  async ensureFresh() {
    if (!this.token || this.isExpired()) throw new AuthRequired();
    const exp = tokenExpiry(this.token);
    if (exp === null || exp.getTime() - Date.now() > TOKEN_REFRESH_MARGIN_MS) return;
    let token = null;
    try { token = extractToken(await this.http.requestJson('POST', '/account/refreshsession', {})); } catch (e) {
      if (!(e instanceof ApiError)) throw e;
    }
    if (token) this.token = token;
    else if (this.isExpired()) throw new AuthRequired('Сессия истекла, войдите снова');
  }
}
