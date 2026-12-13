// Ретранслятор «мост ↔ страница» через сервер программы — когда браузер не даёт вкладкам
// напрямую общаться (Safari, «частный доступ», защита сайта). Вкладка Kundoluk (закладка «⚡»)
// забирает задания длинным опросом и возвращает ответы; страница программы ждёт ответ.
// Канал = sha256 токена Kundoluk: подключиться к чужому мосту без токена нельзя.
// Хранится только в памяти (один экземпляр сервера, как на Render).

export const PATH_OK = /^\/(journal\/[A-Za-z]+|account\/refreshsession)$/;
const CH = /^[0-9a-f]{64}$/;

export function createRelay({ pollMs = 25_000, callMs = 60_000, aliveMs = 35_000, pickupMs = 8_000 } = {}) {
  const chans = new Map(); // ch → {jobs: [], polls: [], waits: Map(id → {resolve, timer}), seen}
  let seq = 0;
  const get = (ch) => {
    if (!CH.test(String(ch || ''))) throw Object.assign(new Error('Неверный канал моста'), { status: 400 });
    let c = chans.get(ch);
    if (!c) {
      if (chans.size > 2000) for (const [k, v] of chans) if (Date.now() - v.seen > 10 * 60_000 && !v.waits.size) chans.delete(k);
      c = { jobs: [], polls: [], waits: new Map(), seen: 0 };
      chans.set(ch, c);
    }
    return c;
  };
  const flush = (c) => {
    while (c.polls.length && c.jobs.length) {
      const p = c.polls.shift();
      clearTimeout(p.timer);
      p.resolve(c.jobs.splice(0, 10));
    }
  };
  return {
    alive: (ch) => { const c = chans.get(ch); return Boolean(c && Date.now() - c.seen < aliveMs); },
    /** Мост: дождаться заданий. */
    poll(ch) {
      const c = get(ch);
      c.seen = Date.now();
      if (c.jobs.length) return Promise.resolve(c.jobs.splice(0, 10));
      return new Promise((resolve) => {
        const p = { resolve, timer: setTimeout(() => { c.polls = c.polls.filter((x) => x !== p); c.seen = Date.now(); resolve([]); }, pollMs) };
        c.polls.push(p);
      });
    },
    /** Мост: ответ на задание. */
    result(ch, id, status, text) {
      const c = get(ch);
      c.seen = Date.now();
      const w = c.waits.get(id);
      if (!w) return false;
      clearTimeout(w.timer);
      c.waits.delete(id);
      w.resolve({ status: Number(status) || 0, text: String(text ?? '') });
      return true;
    },
    /** Страница: выполнить запрос через мост. */
    call(ch, { path, method = 'POST', body = null }) {
      const c = get(ch);
      if (!PATH_OK.test(String(path))) return Promise.resolve({ status: 403, text: '{"resultMessage":"Мост: путь запрещён"}' });
      if (Date.now() - c.seen > aliveMs) return Promise.resolve({ status: 0, bridge: false });
      const id = 'j' + ++seq;
      return new Promise((resolve) => {
        c.waits.set(id, { resolve, timer: setTimeout(() => { c.waits.delete(id); c.jobs = c.jobs.filter((j) => j.id !== id); resolve({ status: 0, bridge: false, timeout: true }); }, callMs) });
        c.jobs.push({ id, path, method: method === 'GET' ? 'GET' : 'POST', body: body == null ? null : String(body) });
        flush(c);
        // Живой мост всегда ждёт заданий; не забрал за pickupMs — вкладку Kundoluk закрыли или обновили.
        setTimeout(() => {
          if (!c.jobs.some((j) => j.id === id)) return;
          c.jobs = c.jobs.filter((j) => j.id !== id);
          const w = c.waits.get(id);
          if (w) { clearTimeout(w.timer); c.waits.delete(id); c.seen = 0; resolve({ status: 0, bridge: false, timeout: true }); }
        }, pickupMs);
      });
    },
  };
}
