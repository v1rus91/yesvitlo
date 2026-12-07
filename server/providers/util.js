// Спільні дрібниці для провайдерів.

export class ProviderError extends Error {
  /** @param {string} message — текст для користувача (українською)
   *  @param {{auth?: boolean, cause?: unknown}} [opts] auth=true → проблема з доступами, повторювати немає сенсу */
  constructor(message, opts = {}) {
    super(message, { cause: opts.cause });
    this.name = 'ProviderError';
    this.auth = !!opts.auth;
  }
}

/** fetch із тайм-аутом, що повертає розібраний JSON і кидає зрозумілі помилки. */
export async function http(url, { method = 'GET', headers = {}, body, timeout = 15000, raw = false, redirect = 'follow' } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body && typeof body === 'object' ? { 'content-type': 'application/json', ...headers } : headers,
      body: body && typeof body === 'object' ? JSON.stringify(body) : body,
      signal: AbortSignal.timeout(timeout),
      redirect,
    });
  } catch (e) {
    const why = e?.name === 'TimeoutError' ? 'сервер не відповів вчасно' : 'немає з’єднання із сервером';
    throw new ProviderError(`${new URL(url).host}: ${why}`, { cause: e });
  }
  const text = await res.text();
  if (raw) return { status: res.status, text };
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* не JSON */ }
  if (!res.ok && json == null) {
    throw new ProviderError(`${new URL(url).host}: HTTP ${res.status}`, { auth: res.status === 401 || res.status === 403 });
  }
  return { status: res.status, json };
}

export const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Перше числове значення серед перелічених ключів об'єкта. */
export function pick(obj, keys) {
  for (const k of keys) {
    const n = num(obj?.[k]);
    if (n !== null) return n;
  }
  return null;
}

export const round = (v, d = 0) => (v === null || v === undefined ? null : Math.round(v * 10 ** d) / 10 ** d);

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const PRIVATE = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^::1$/, /^f[cd]/i, /^fe80/i, /^::ffff:/i, /^::$/];

/** Захист від SSRF: адреса, яку вводить користувач, не має вести у внутрішню мережу сервера. */
export async function assertPublicUrl(url) {
  if (process.env.YESVITLO_ALLOW_PRIVATE === '1') return;
  let host;
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { throw new ProviderError('Некоректна адреса', { auth: true }); }
  let addrs;
  try { addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }); } catch { throw new ProviderError(`Не вдалося знайти сервер ${host}`); }
  if (addrs.some((a) => PRIVATE.some((re) => re.test(a.address)))) {
    throw new ProviderError('Адреса має бути доступна з інтернету (локальні адреси на кшталт 192.168.x.x не підійдуть)', { auth: true });
  }
}
