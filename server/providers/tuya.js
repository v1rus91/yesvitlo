// Розумна розетка Tuya / Smart Life як датчик світла: розетка увімкнена в мережу БЕЗ
// безперебійника. У мережі — світло є; зникла з мережі — світла немає.
// Працює через офіційний Tuya OpenAPI (хмарний проєкт на iot.tuya.com).
import { createHash, createHmac } from 'node:crypto';
import { http, num, ProviderError } from './util.js';

const HOSTS = {
  eu: 'https://openapi.tuyaeu.com', weu: 'https://openapi-weaz.tuyaeu.com', us: 'https://openapi.tuyaus.com',
  cn: 'https://openapi.tuyacn.com', in: 'https://openapi.tuyain.com',
};
const sha = (s) => createHash('sha256').update(s).digest('hex');

export function sign({ id, secret, token = '', method, path, t, body = '' }) {
  const str = id + token + t + [method, sha(body), '', path].join('\n');
  return createHmac('sha256', secret).update(str).digest('hex').toUpperCase();
}

async function call(ctx, path, withToken = true, retry = true) {
  const { config, cache } = ctx;
  const id = String(config.accessId).trim(), secret = String(config.secret).trim();
  if (withToken && (!cache.token || cache.expires - Date.now() < 60e3)) {
    const r = await call(ctx, '/v1.0/token?grant_type=1', false);
    cache.token = r.access_token;
    cache.expires = Date.now() + (Number(r.expire_time) || 3600) * 1000;
  }
  const t = String(Date.now());
  const token = withToken ? cache.token : '';
  const { json } = await http((HOSTS[config.region] || HOSTS.eu) + path, {
    headers: { client_id: id, t, sign_method: 'HMAC-SHA256', sign: sign({ id, secret, token, method: 'GET', path, t }), ...(withToken ? { access_token: token } : {}) },
  });
  if (json?.code === 1010 && withToken && retry) { cache.token = null; return call(ctx, path, true, false); }
  if (!json?.success) {
    const auth = [1004, 1106, 2009, 1011].includes(json?.code) || !withToken;
    throw new ProviderError(`Tuya: ${json?.msg || 'помилка'}${json?.code === 1106 ? ' — пристрій не прив’язано до хмарного проєкту' : ''}`, { auth });
  }
  return json.result;
}

const ids = (config) => String(config.deviceIds || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 20);

export default {
  id: 'tuya',
  name: 'Розетка Tuya / Smart Life',
  brand: 'Будь-яка розумна розетка як датчик світла',
  pollSec: 60,
  fields: [
    { key: 'region', label: 'Дата-центр', type: 'select', default: 'eu', options: [
      { value: 'eu', label: 'Центральна Європа (Україна)' }, { value: 'weu', label: 'Західна Європа' }, { value: 'us', label: 'США' }, { value: 'in', label: 'Індія' }, { value: 'cn', label: 'Китай' },
    ] },
    { key: 'accessId', label: 'Access ID (Client ID)', type: 'text', required: true },
    { key: 'secret', label: 'Access Secret', type: 'password', required: true },
    { key: 'deviceIds', label: 'ID пристроїв (через кому)', type: 'text', required: true, help: 'iot.tuya.com → ваш проєкт → Devices → стовпчик Device ID' },
  ],
  help: 'На iot.tuya.com створіть Cloud-проєкт, прив’яжіть до нього застосунок Smart Life (Devices → Link App Account) і скопіюйте Access ID та Secret. Розетку вмикайте в звичайну розетку, не через станцію. Tuya помічає зникнення пристрою за 1–3 хвилини.',

  async listDevices(ctx) {
    ctx.cache.token = null;
    const list = ids(ctx.config);
    if (!list.length) throw new ProviderError('Вкажіть хоча б один Device ID', { auth: true });
    const out = [];
    for (const id of list) {
      const d = await call(ctx, `/v1.0/devices/${encodeURIComponent(id)}`);
      out.push({ id, name: d.name || id, model: d.product_name || 'Пристрій Tuya', online: !!d.online });
    }
    return out;
  },

  async read(ctx, devices) {
    const out = new Map();
    for (const dev of devices) {
      const d = await call(ctx, `/v1.0/devices/${encodeURIComponent(dev.id)}`);
      const st = Object.fromEntries((d.status || []).map((s) => [s.code, s.value]));
      const power = num(st.cur_power);
      // сама розетка і є датчик: вона «онлайн» лише коли в розетці є напруга
      out.set(dev.id, { online: true, grid: !!d.online, inW: d.online && power !== null ? power / 10 : null });
    }
    return out;
  },
};
