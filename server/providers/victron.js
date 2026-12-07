// Victron Energy через офіційний VRM API (MultiPlus, Quattro, EasySolar з GX-пристроєм).
import { http, num, ProviderError } from './util.js';

const BASE = 'https://vrmapi.victronenergy.com/v2';
const STALE_MS = 20 * 60e3;

async function api({ config }, path) {
  const { status, json } = await http(BASE + path, { headers: { 'x-authorization': `Token ${String(config.token || '').trim()}` } });
  if (status === 401 || status === 403) throw new ProviderError('VRM відхилив токен — створіть новий у VRM → Preferences → Integrations → Access tokens', { auth: true });
  if (status === 429) throw new ProviderError('VRM: забагато запитів, спробуємо пізніше');
  if (!json?.success) throw new ProviderError(`VRM: ${json?.errors || `HTTP ${status}`}`);
  return json;
}

async function installations(ctx) {
  if (!ctx.cache.userId) ctx.cache.userId = (await api(ctx, '/users/me')).user?.id;
  return (await api(ctx, `/users/${ctx.cache.userId}/installations?extended=1`)).records || [];
}

export function vrmReading(rec, now = Date.now()) {
  if (!rec || now - (rec.last_timestamp || 0) * 1000 > STALE_MS) return { online: false, grid: null };
  const x = Object.fromEntries((rec.extended || []).map((e) => [e.code, num(e.rawValue)]));
  let grid = null;
  if (x.Agl === 2) grid = false;            // тривога «мережу втрачено»
  else if (x.Agl === 0) grid = true;
  else if (x.S === 9) grid = false;         // інвертує з батареї
  else if ([3, 4, 5, 6, 7, 8].includes(x.S)) grid = true; // заряд / транзит — вхід AC є
  return { online: true, grid, soc: x.bs ?? null, inW: x.ac_in ?? null, outW: x.ac_out ?? x.consumption ?? null };
}

export default {
  id: 'victron',
  name: 'Victron Energy',
  brand: 'MultiPlus, Quattro, EasySolar (VRM)',
  pollSec: 60,
  fields: [
    { key: 'token', label: 'Токен доступу VRM', type: 'password', required: true, help: 'vrm.victronenergy.com → Preferences → Integrations → Access tokens → Add' },
  ],
  help: 'Потрібна система з GX-пристроєм (Cerbo, Venus), підключена до порталу VRM.',

  async listDevices(ctx) {
    ctx.cache.userId = null;
    const now = Date.now();
    return (await installations(ctx)).map((r) => ({ id: String(r.idSite), name: r.name, model: 'Установка VRM', online: now - (r.last_timestamp || 0) * 1000 < STALE_MS }));
  },

  async read(ctx, devices) {
    const byId = new Map((await installations(ctx)).map((r) => [String(r.idSite), r]));
    return new Map(devices.map((d) => [d.id, vrmReading(byId.get(d.id))]));
  },
};
