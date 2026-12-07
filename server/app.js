// HTTP-застосунок: JSON API + роздача PWA. Без фреймворків.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { loadMasterKey, makeVault, hashPassword, verifyPassword, newToken, sha256 } from './secrets.js';
import { createNotifier, notifyPrefs, DEFAULT_NOTIFY } from './notify.js';
import { createEngine } from './engine.js';
import { providers as defaultProviders, describeProviders } from './providers/index.js';

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2',
};
const SESSION_DAYS = 180;
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg, status = 400) => new HttpError(status, msg);
const parse = (s, d = {}) => { try { return JSON.parse(s) ?? d; } catch { return d; } };
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function createApp({
  dataDir = process.env.YESVITLO_DATA || './data',
  publicUrl = process.env.YESVITLO_URL || 'http://localhost:8787',
  signup = process.env.YESVITLO_SIGNUP || 'open',
  providers = defaultProviders,
  clock = () => Date.now(),
  log = console,
} = {}) {
  publicUrl = publicUrl.replace(/\/+$/, '');
  const basePath = new URL(publicUrl).pathname.replace(/\/+$/, '');
  const secure = publicUrl.startsWith('https://');
  const db = openDb(dataDir);
  const vault = makeVault(loadMasterKey(dataDir));
  const notifier = createNotifier({ db, vault, publicUrl, log });
  const engine = createEngine({ db, vault, providers, notifier, log, clock });

  // ───────────── допоміжне ─────────────
  const attempts = new Map(); // ip → [часові позначки] — обмеження спроб входу
  function throttle(ip, max = 10, windowMs = 10 * 60e3) {
    const now = Date.now();
    const list = (attempts.get(ip) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) throw bad('Забагато спроб. Спробуйте за кілька хвилин.', 429);
    list.push(now);
    attempts.set(ip, list);
    if (attempts.size > 5000) attempts.clear();
  }

  const cookieOpts = `Path=${basePath || '/'}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  function startSession(res, userId) {
    const token = newToken(32);
    db.run('INSERT INTO sessions(token_hash, user_id, created_at, seen_at) VALUES(?,?,?,?)', sha256(token), userId, clock(), clock());
    res.setHeader('set-cookie', `ysv=${token}; Max-Age=${SESSION_DAYS * 86400}; ${cookieOpts}`);
  }
  function sessionUser(req) {
    const m = /(?:^|;\s*)ysv=([\w-]+)/.exec(req.headers.cookie || '');
    if (!m) return null;
    const h = sha256(m[1]);
    const row = db.get('SELECT u.*, s.seen_at AS seen_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?', h);
    if (!row) return null;
    if (clock() - row.seen_at > SESSION_DAYS * 86400e3) { db.run('DELETE FROM sessions WHERE token_hash=?', h); return null; }
    if (clock() - row.seen_at > 3600e3) db.run('UPDATE sessions SET seen_at=? WHERE token_hash=?', clock(), h);
    row.sessionHash = h;
    return row;
  }

  async function readBody(req, limit = 64 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw bad('Завеликий запит', 413);
      chunks.push(c);
    }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('Некоректний JSON'); }
  }

  const providerOf = (id) => {
    const p = providers.get(id);
    if (!p) throw bad('Невідомий тип станції');
    return p;
  };

  /** Залишити в конфігу лише поля, які провайдер оголосив. */
  function cleanConfig(fields = [], input = {}) {
    const out = {};
    for (const f of fields) {
      let v = input?.[f.key];
      if (v === undefined || v === null || v === '') v = f.default ?? '';
      v = String(v).trim().slice(0, 2000);
      if (f.type === 'select' && !f.options.some((o) => o.value === v)) v = f.default ?? f.options[0].value;
      if (f.required && !v) throw bad(`Заповніть поле «${f.label}»`);
      out[f.key] = v;
    }
    return out;
  }

  const hookUrl = (token) => `${publicUrl}/hook/${token}`;

  function stationView(s, { owner = true } = {}) {
    const r = parse(s.reading, null);
    const fresh = r && s.online;
    const v = {
      id: s.id, name: s.name, model: s.model, grid: s.grid, gridSince: s.grid_since,
      online: !!s.online, readingAt: s.reading_at,
      soc: r?.soc ?? null, inW: fresh ? r.inW : null, outW: fresh ? r.outW : null, remainMin: fresh ? r.remainMin : null,
    };
    if (owner) {
      Object.assign(v, {
        accountId: s.account_id, provider: s.provider, offlineIsOutage: !!s.offline_is_outage,
        error: s.last_error || null, settings: parse(s.settings),
        hookUrl: s.provider === 'heartbeat' ? hookUrl(s.device_id) : undefined,
        pingAt: s.provider === 'heartbeat' ? s.ping_at : undefined,
      });
    }
    return v;
  }

  function houseView(h, { owner = true } = {}) {
    const stations = db.all(
      'SELECT s.*, a.provider AS provider, a.last_error AS last_error FROM stations s JOIN accounts a ON a.id=s.account_id WHERE s.house_id=? ORDER BY s.id', h.id,
    );
    const v = {
      id: h.id, name: h.name, icon: h.icon, state: h.state, stateSince: h.state_since, stale: !!h.stale,
      stations: stations.map((s) => stationView(s, { owner })),
    };
    if (owner) Object.assign(v, { notify: notifyPrefs(h), shareToken: h.share_token || null });
    return v;
  }

  function history(houseId, from) {
    const prior = db.get('SELECT state, ts FROM events WHERE house_id=? AND ts<? ORDER BY ts DESC LIMIT 1', houseId, from);
    const events = db.all('SELECT state, ts FROM events WHERE house_id=? AND ts>=? ORDER BY ts', houseId, from);
    const first = db.get('SELECT MIN(ts) AS ts FROM events WHERE house_id=?', houseId)?.ts ?? null;
    return { from, now: clock(), prior: prior || null, events, trackedSince: first };
  }

  function samples(houseId, from) {
    const out = {};
    for (const s of db.all('SELECT id FROM stations WHERE house_id=?', houseId)) {
      out[s.id] = db.all('SELECT ts, soc, in_w AS inW, out_w AS outW FROM samples WHERE station_id=? AND ts>=? ORDER BY ts', s.id, from)
        .map((r) => [r.ts, r.soc, r.inW, r.outW]);
    }
    return out;
  }

  const ownHouse = (user, id) => {
    const h = db.get('SELECT * FROM houses WHERE id=? AND user_id=?', Number(id), user.id);
    if (!h) throw bad('Будинок не знайдено', 404);
    return h;
  };
  const ownAccount = (user, id) => {
    const a = db.get('SELECT * FROM accounts WHERE id=? AND user_id=?', Number(id), user.id);
    if (!a) throw bad('Підключення не знайдено', 404);
    return a;
  };
  const ownStation = (user, id) => {
    const s = db.get('SELECT s.* FROM stations s JOIN houses h ON h.id=s.house_id WHERE s.id=? AND h.user_id=?', Number(id), user.id);
    if (!s) throw bad('Станцію не знайдено', 404);
    return s;
  };
  const accountView = (a) => ({
    id: a.id, provider: a.provider, providerName: providers.get(a.provider)?.name || a.provider, label: a.label,
    lastOkAt: a.last_ok_at, error: a.last_error || null,
    stations: db.get('SELECT COUNT(*) AS n FROM stations WHERE account_id=?', a.id).n,
  });

  function savePushSub(body, { userId = null, shareHouseId = null }, req) {
    const sub = body?.subscription;
    const endpoint = str(sub?.endpoint, 1000);
    if (!/^https:\/\//.test(endpoint) || !sub?.keys?.p256dh || !sub?.keys?.auth) throw bad('Некоректна підписка');
    const keys = JSON.stringify({ p256dh: str(sub.keys.p256dh, 300), auth: str(sub.keys.auth, 100) });
    db.run('DELETE FROM push_subs WHERE endpoint=?', endpoint);
    db.run('INSERT INTO push_subs(user_id, share_house_id, endpoint, keys, tz, ua, created_at) VALUES(?,?,?,?,?,?,?)',
      userId, shareHouseId, endpoint, keys, str(body.tz, 60) || null, str(req.headers['user-agent'], 200), clock());
  }

  // ───────────── маршрути API ─────────────
  // [метод, шаблон, обробник, {public}] — :name у шаблоні стає параметром
  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, ...opts });
  };

  route('GET', '/api/config', () => ({ signup: signup === 'open' || !db.get('SELECT 1 AS x FROM users LIMIT 1'), vapidKey: notifier.publicKey }), { public: true });

  route('POST', '/api/auth/register', async ({ body, res, ip }) => {
    throttle(ip);
    const any = db.get('SELECT 1 AS x FROM users LIMIT 1');
    if (signup !== 'open' && any) throw bad('Реєстрацію закрито', 403);
    const login = str(body.login, 40), password = String(body.password || '');
    if (!/^[\p{L}\p{N}._@-]{3,40}$/u.test(login)) throw bad('Логін: 3–40 символів — літери, цифри, крапка, дефіс');
    if (password.length < 6 || password.length > 200) throw bad('Пароль має містити щонайменше 6 символів');
    if (db.get('SELECT 1 AS x FROM users WHERE login=?', login)) throw bad('Такий логін уже зайнято', 409);
    const { lastInsertRowid } = db.run('INSERT INTO users(login, pass_hash, tz, created_at) VALUES(?,?,?,?)', login, hashPassword(password), str(body.tz, 60) || 'Europe/Kyiv', clock());
    startSession(res, Number(lastInsertRowid));
    return { ok: true };
  }, { public: true });

  route('POST', '/api/auth/login', async ({ body, res, ip }) => {
    throttle(ip);
    const user = db.get('SELECT * FROM users WHERE login=?', str(body.login, 40));
    if (!user || !verifyPassword(String(body.password || ''), user.pass_hash)) throw bad('Невірний логін або пароль', 401);
    startSession(res, user.id);
    return { ok: true };
  }, { public: true });

  route('POST', '/api/auth/logout', ({ user, res }) => {
    db.run('DELETE FROM sessions WHERE token_hash=?', user.sessionHash);
    res.setHeader('set-cookie', `ysv=; Max-Age=0; ${cookieOpts}`);
    return { ok: true };
  });

  route('GET', '/api/me', ({ user }) => ({
    login: user.login, tz: user.tz, telegram: !!user.telegram,
    pushDevices: db.get('SELECT COUNT(*) AS n FROM push_subs WHERE user_id=?', user.id).n,
  }));

  route('PATCH', '/api/me', async ({ user, body }) => {
    if (body.tz) {
      const tz = str(body.tz, 60);
      try { new Intl.DateTimeFormat('uk', { timeZone: tz }); db.run('UPDATE users SET tz=? WHERE id=?', tz, user.id); } catch { /* невідома зона — ігноруємо */ }
    }
    if (body.password !== undefined) {
      if (!verifyPassword(String(body.currentPassword || ''), user.pass_hash)) throw bad('Поточний пароль невірний', 403);
      if (String(body.password).length < 6) throw bad('Пароль має містити щонайменше 6 символів');
      db.run('UPDATE users SET pass_hash=? WHERE id=?', hashPassword(String(body.password)), user.id);
      db.run('DELETE FROM sessions WHERE user_id=? AND token_hash<>?', user.id, user.sessionHash);
    }
    if (body.telegram !== undefined) {
      if (body.telegram === null) db.run('UPDATE users SET telegram=NULL WHERE id=?', user.id);
      else {
        const token = str(body.telegram.token, 100), chatId = str(String(body.telegram.chatId ?? ''), 40);
        if (!/^\d+:[\w-]{30,}$/.test(token)) throw bad('Токен бота має вигляд 123456:ABC… — його видає @BotFather');
        if (!/^-?\d+$|^@\w+$/.test(chatId)) throw bad('Chat ID — це число (дізнатись можна в @userinfobot)');
        const sealed = vault.seal({ token, chatId });
        const ok = await notifier.sendTelegram({ telegram: sealed }, '✅ єСвітло підключено. Сюди надходитимуть сповіщення про світло.');
        if (!ok) throw bad('Telegram не прийняв повідомлення. Перевірте токен і Chat ID та напишіть боту /start.');
        db.run('UPDATE users SET telegram=? WHERE id=?', sealed, user.id);
      }
    }
    return { ok: true };
  });

  route('DELETE', '/api/me', ({ user, body, res }) => {
    if (!verifyPassword(String(body.password || ''), user.pass_hash)) throw bad('Пароль невірний', 403);
    for (const a of db.all('SELECT id FROM accounts WHERE user_id=?', user.id)) engine.dropAccount(a.id);
    db.run('DELETE FROM users WHERE id=?', user.id);
    res.setHeader('set-cookie', `ysv=; Max-Age=0; ${cookieOpts}`);
    return { ok: true };
  });

  route('GET', '/api/providers', () => describeProviders(providers));

  // ── підключення ──
  route('GET', '/api/accounts', ({ user }) => db.all('SELECT * FROM accounts WHERE user_id=? ORDER BY id', user.id).map(accountView));

  route('POST', '/api/accounts', async ({ user, body }) => {
    const provider = providerOf(str(body.provider, 40));
    if (db.get('SELECT COUNT(*) AS n FROM accounts WHERE user_id=?', user.id).n >= 30) throw bad('Забагато підключень');
    const config = cleanConfig(provider.fields, body.config);
    const draft = { id: null, provider: provider.id, config: vault.seal(config), cache: null };
    const ctx = engine.ctxFor(draft);
    ctx.runtime = {};
    let devices;
    try {
      devices = await provider.listDevices(ctx);
    } catch (e) {
      try { provider.dispose?.(ctx.runtime); } catch { /* нічого */ }
      if (e?.name === 'ProviderError') throw bad(e.message, 422);
      log.error?.(e);
      throw bad('Не вдалося підключитись: ' + (e?.message || 'невідома помилка'), 502);
    }
    try { provider.dispose?.(ctx.runtime); } catch { /* нічого */ }
    const label = str(body.label, 80) || provider.accountLabel?.(config) || provider.name;
    const { lastInsertRowid } = db.run('INSERT INTO accounts(user_id, provider, label, config, cache, last_ok_at, created_at) VALUES(?,?,?,?,?,?,?)',
      user.id, provider.id, label, draft.config, vault.seal(ctx.cache), clock(), clock());
    return { account: accountView(db.get('SELECT * FROM accounts WHERE id=?', Number(lastInsertRowid))), devices };
  });

  route('GET', '/api/accounts/:id/devices', async ({ user, params }) => {
    const account = ownAccount(user, params.id);
    try {
      const devices = await engine.call(account, 'listDevices');
      const used = new Set(db.all('SELECT device_id FROM stations WHERE account_id=?', account.id).map((r) => r.device_id));
      return devices.map((d) => ({ ...d, used: used.has(String(d.id)) }));
    } catch (e) {
      if (e?.name === 'ProviderError') throw bad(e.message, 422);
      throw e;
    }
  });

  route('DELETE', '/api/accounts/:id', ({ user, params }) => {
    const account = ownAccount(user, params.id);
    const houses = db.all('SELECT DISTINCT house_id AS id FROM stations WHERE account_id=?', account.id);
    engine.dropAccount(account.id);
    db.run('DELETE FROM accounts WHERE id=?', account.id);
    for (const h of houses) engine.recomputeHouse(h.id);
    return { ok: true };
  });

  // ── будинки ──
  route('GET', '/api/houses', ({ user }) => ({
    now: clock(),
    houses: db.all('SELECT * FROM houses WHERE user_id=? ORDER BY sort, id', user.id).map((h) => houseView(h)),
  }));

  route('POST', '/api/houses', ({ user, body }) => {
    const name = str(body.name, 60);
    if (!name) throw bad('Дайте будинку назву');
    if (db.get('SELECT COUNT(*) AS n FROM houses WHERE user_id=?', user.id).n >= 50) throw bad('Забагато будинків');
    const { lastInsertRowid } = db.run('INSERT INTO houses(user_id, name, icon, notify, created_at) VALUES(?,?,?,?,?)',
      user.id, name, str(body.icon, 8) || '🏠', JSON.stringify(DEFAULT_NOTIFY), clock());
    return houseView(db.get('SELECT * FROM houses WHERE id=?', Number(lastInsertRowid)));
  });

  route('PATCH', '/api/houses/:id', ({ user, params, body }) => {
    const h = ownHouse(user, params.id);
    if (body.name !== undefined) { const n = str(body.name, 60); if (!n) throw bad('Назва не може бути порожньою'); db.run('UPDATE houses SET name=? WHERE id=?', n, h.id); }
    if (body.icon !== undefined) db.run('UPDATE houses SET icon=? WHERE id=?', str(body.icon, 8) || '🏠', h.id);
    if (body.notify && typeof body.notify === 'object') {
      const p = notifyPrefs(h);
      for (const k of ['off', 'on', 'low', 'offline']) if (typeof body.notify[k] === 'boolean') p[k] = body.notify[k];
      const pct = Number(body.notify.lowPct);
      if (Number.isFinite(pct)) p.lowPct = Math.max(5, Math.min(90, Math.round(pct)));
      db.run('UPDATE houses SET notify=? WHERE id=?', JSON.stringify(p), h.id);
    }
    if (body.share !== undefined) db.run('UPDATE houses SET share_token=? WHERE id=?', body.share ? (h.share_token || newToken(12)) : null, h.id);
    if (body.share === false) db.run('DELETE FROM push_subs WHERE share_house_id=?', h.id);
    return houseView(db.get('SELECT * FROM houses WHERE id=?', h.id));
  });

  route('DELETE', '/api/houses/:id', ({ user, params }) => {
    const h = ownHouse(user, params.id);
    db.run('DELETE FROM houses WHERE id=?', h.id);
    return { ok: true };
  });

  route('GET', '/api/houses/:id/history', ({ user, params, query }) => {
    const h = ownHouse(user, params.id);
    const days = Math.max(1, Math.min(366, Number(query.get('days')) || 30));
    const from = clock() - days * 86400e3;
    return { ...history(h.id, from), samples: query.get('samples') ? samples(h.id, clock() - Math.min(days, 7) * 86400e3) : undefined };
  });

  // ── станції ──
  route('POST', '/api/stations', ({ user, body }) => {
    const h = ownHouse(user, body.houseId);
    const account = ownAccount(user, body.accountId);
    const provider = providerOf(account.provider);
    const deviceId = str(String(body.deviceId ?? ''), 200);
    if (!deviceId) throw bad('Оберіть пристрій');
    if (db.get('SELECT 1 AS x FROM stations WHERE account_id=? AND device_id=?', account.id, deviceId)) throw bad('Цю станцію вже додано', 409);
    if (db.get('SELECT COUNT(*) AS n FROM stations s JOIN houses h ON h.id=s.house_id WHERE h.user_id=?', user.id).n >= 100) throw bad('Забагато станцій');
    const settings = cleanConfig(provider.deviceFields || [], body.settings);
    const { lastInsertRowid } = db.run(
      'INSERT INTO stations(house_id, account_id, device_id, name, model, offline_is_outage, settings, created_at) VALUES(?,?,?,?,?,?,?,?)',
      h.id, account.id, deviceId, str(body.name, 80) || provider.name, str(body.model, 120) || null, body.offlineIsOutage ? 1 : 0, JSON.stringify(settings), clock(),
    );
    engine.pollSoon(account.id);
    return { id: Number(lastInsertRowid) };
  });

  route('PATCH', '/api/stations/:id', ({ user, params, body }) => {
    const s = ownStation(user, params.id);
    if (body.name !== undefined) { const n = str(body.name, 80); if (n) db.run('UPDATE stations SET name=? WHERE id=?', n, s.id); }
    if (typeof body.offlineIsOutage === 'boolean') db.run('UPDATE stations SET offline_is_outage=? WHERE id=?', body.offlineIsOutage ? 1 : 0, s.id);
    if (body.houseId !== undefined) {
      const h = ownHouse(user, body.houseId);
      db.run('UPDATE stations SET house_id=? WHERE id=?', h.id, s.id);
      engine.recomputeHouse(s.house_id);
      engine.recomputeHouse(h.id);
    }
    return { ok: true };
  });

  route('DELETE', '/api/stations/:id', ({ user, params }) => {
    const s = ownStation(user, params.id);
    db.run('DELETE FROM stations WHERE id=?', s.id);
    // підключення без станцій більше не потрібне
    if (!db.get('SELECT 1 AS x FROM stations WHERE account_id=?', s.account_id)) {
      engine.dropAccount(s.account_id);
      db.run('DELETE FROM accounts WHERE id=?', s.account_id);
    }
    engine.recomputeHouse(s.house_id);
    return { ok: true };
  });

  // ── сповіщення ──
  route('POST', '/api/push/subscribe', ({ user, body, req }) => { savePushSub(body, { userId: user.id }, req); return { ok: true }; });
  route('POST', '/api/push/unsubscribe', ({ user, body }) => {
    db.run('DELETE FROM push_subs WHERE endpoint=? AND user_id=?', str(body.endpoint, 1000), user.id);
    return { ok: true };
  });
  route('POST', '/api/push/test', async ({ user, body }) => {
    const subs = body.endpoint
      ? db.all('SELECT * FROM push_subs WHERE user_id=? AND endpoint=?', user.id, str(body.endpoint, 1000))
      : db.all('SELECT * FROM push_subs WHERE user_id=?', user.id);
    if (!subs.length) throw bad('На цьому пристрої сповіщення ще не ввімкнено');
    const results = await Promise.all(subs.map((s) => notifier.sendPush(s, { title: '💡 єСвітло', body: 'Сповіщення працюють. Саме так ви дізнаєтесь про світло.', kind: 'test', tag: 'test' })));
    if (!results.some(Boolean)) throw bad('Не вдалося надіслати сповіщення. Спробуйте вимкнути й увімкнути їх знову.', 502);
    return { ok: true, sent: results.filter(Boolean).length };
  });

  // ── спільний доступ за посиланням (лише перегляд) ──
  const sharedHouse = (token) => {
    const h = /^[\w-]{10,}$/.test(token) ? db.get('SELECT * FROM houses WHERE share_token=?', token) : null;
    if (!h) throw bad('Посилання більше не діє', 404);
    return h;
  };
  route('GET', '/api/share/:token', ({ params }) => {
    const h = sharedHouse(params.token);
    return { now: clock(), house: houseView(h, { owner: false }), history: history(h.id, clock() - 30 * 86400e3), vapidKey: notifier.publicKey };
  }, { public: true });
  route('POST', '/api/share/:token/subscribe', ({ params, body, req }) => {
    const h = sharedHouse(params.token);
    if (db.get('SELECT COUNT(*) AS n FROM push_subs WHERE share_house_id=?', h.id).n >= 50) throw bad('Забагато підписників');
    savePushSub(body, { shareHouseId: h.id }, req);
    return { ok: true };
  }, { public: true });
  route('POST', '/api/share/:token/unsubscribe', ({ params, body }) => {
    const h = sharedHouse(params.token);
    db.run('DELETE FROM push_subs WHERE endpoint=? AND share_house_id=?', str(body.endpoint, 1000), h.id);
    return { ok: true };
  }, { public: true });

  // ───────────── обробка запиту ─────────────
  function send(res, status, body, headers = {}) {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', ...headers,
    });
    res.end(data);
  }

  /** Пінг від пристрою: GET/POST /hook/<токен>?grid=1&soc=80&in=300&out=120 */
  function handleHook(req, res, token, query) {
    const s = /^[\w-]{10,}$/.test(token)
      ? db.get("SELECT s.id, s.account_id FROM stations s JOIN accounts a ON a.id=s.account_id WHERE a.provider='heartbeat' AND s.device_id=?", token)
      : null;
    if (!s) return send(res, 404, 'unknown token\n', { 'content-type': 'text/plain' });
    const data = {};
    for (const k of ['grid', 'soc', 'in', 'out']) if (query.has(k)) data[k] = query.get(k).slice(0, 20);
    db.run('UPDATE stations SET ping_at=?, ping_data=? WHERE id=?', clock(), Object.keys(data).length ? JSON.stringify(data) : null, s.id);
    engine.pollSoon(s.account_id);
    return send(res, 200, 'ok\n', { 'content-type': 'text/plain' });
  }

  async function serveStatic(req, res, path) {
    let rel = path === '/' ? '/index.html' : path;
    if (/^\/s\/[\w-]+$/.test(rel)) rel = '/index.html'; // сторінка спільного доступу — той самий застосунок
    const file = normalize(join(WEB_DIR, rel));
    if (!file.startsWith(WEB_DIR)) return send(res, 404, { error: 'Не знайдено' });
    let st;
    try { st = await stat(file); } catch { return send(res, 404, { error: 'Не знайдено' }); }
    if (!st.isFile()) return send(res, 404, { error: 'Не знайдено' });
    const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    const headers = {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache', etag,
      'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
      ...(extname(file) === '.html' ? { 'content-security-policy': CSP, 'x-frame-options': 'DENY' } : {}),
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : await readFile(file));
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    let path = url.pathname;
    // Працюємо і за проксі, що зрізає префікс, і без нього
    if (basePath && (path === basePath || path.startsWith(basePath + '/'))) path = path.slice(basePath.length) || '/';
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

    const hook = /^\/hook\/([^/]+)$/.exec(path);
    if (hook) return handleHook(req, res, hook[1], url.searchParams);

    if (!path.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Метод не підтримується' });
      return serveStatic(req, res, path);
    }

    try {
      const match = routes.map((r) => ({ r, m: r.method === req.method && r.re.exec(path) })).find((x) => x.m);
      if (!match) throw bad('Не знайдено', 404);
      const { r, m } = match;
      // Захист від CSRF: власний заголовок браузер не надішле з чужого сайту без CORS-дозволу
      if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'yesvitlo') throw bad('Заборонено', 403);
      const user = sessionUser(req);
      if (!r.public && !user) throw bad('Потрібно увійти', 401);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = req.method === 'GET' ? {} : await readBody(req);
      const result = await r.handler({ req, res, user, params, body, query: url.searchParams, ip });
      send(res, 200, result ?? { ok: true });
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      log.error?.(e);
      send(res, 500, { error: 'Внутрішня помилка сервера' });
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => { log.error?.(e); if (!res.headersSent) send(res, 500, { error: 'Внутрішня помилка сервера' }); else res.end(); });
  });

  return {
    db, engine, notifier, server, vault, handle,
    listen(port = Number(process.env.PORT) || 8787, host = process.env.HOST || '127.0.0.1') {
      return new Promise((resolve) => server.listen(port, host, () => { engine.start(); resolve(server.address()); }));
    },
    async close() {
      engine.stop();
      await new Promise((r) => server.close(r));
      db.close();
    },
  };
}
