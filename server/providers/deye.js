// Deye (гібридні інвертори) через офіційний Deye Cloud Open API.
// Ключі appId/appSecret видає портал developer.deyecloud.com (безкоштовно, одразу).
import { createHash } from 'node:crypto';
import { http, num, ProviderError } from './util.js';

const HOSTS = {
  eu: 'https://eu1-developer.deyecloud.com/v1.0',
  us: 'https://us1-developer.deyecloud.com/v1.0',
  india: 'https://india-developer.deyecloud.com/v1.0',
};
const STALE_MS = 20 * 60e3;

async function login({ config, cache }) {
  const base = HOSTS[config.region] || HOSTS.eu;
  const { json } = await http(`${base}/account/token?appId=${encodeURIComponent(config.appId)}`, {
    method: 'POST',
    body: { appSecret: config.appSecret, email: config.email, password: createHash('sha256').update(String(config.password)).digest('hex') },
  });
  if (!json?.success || !json.accessToken) throw new ProviderError(`Deye Cloud не прийняв доступи: ${json?.msg || 'перевірте appId, appSecret, e-mail і пароль'}`, { auth: true });
  cache.token = String(json.accessToken).split(' ').pop();
  cache.expires = Date.now() + (Number(json.expiresIn) || 86400) * 1000;
}

async function api(ctx, path, body, retry = true) {
  const { config, cache } = ctx;
  if (!cache.token || cache.expires - Date.now() < 3600e3) await login(ctx);
  const { status, json } = await http(`${HOSTS[config.region] || HOSTS.eu}${path}`, { method: 'POST', headers: { authorization: `Bearer ${cache.token}` }, body });
  const code = String(json?.code ?? '');
  if ((status === 401 || code === '2101017' || code === '2101019') && retry) { cache.token = null; return api(ctx, path, body, false); }
  if (status === 429 || ['1001001', '2101002', '2101010', '2101045'].includes(code)) throw new ProviderError('Deye Cloud: перевищено ліміт запитів, спробуємо пізніше');
  if (!json?.success) throw new ProviderError(`Deye Cloud: ${json?.msg || `помилка ${code || status}`}`);
  return json;
}

export function deyeReading(dev, now = Date.now()) {
  const kv = Object.fromEntries((dev.dataList || []).map((d) => [d.key, num(d.value)]));
  const stale = dev.collectionTime ? now - dev.collectionTime * 1000 > STALE_MS : false;
  if (Number(dev.deviceState) === 3 || stale) return { online: false, grid: null };
  const volts = Object.entries(kv).filter(([k, v]) => /^GridVoltage/i.test(k) && v !== null).map(([, v]) => v);
  const freq = kv.GridFrequency;
  let grid = null;
  if (volts.length) grid = volts.some((v) => v > 150);
  else if (freq != null) grid = freq > 40;
  const gridW = kv.TotalGridPower;
  return {
    online: true, grid,
    soc: kv.SOC ?? null,
    inW: gridW == null ? null : Math.abs(gridW),
    outW: kv.TotalConsumptionPower ?? kv.UPSLoadPower ?? null,
  };
}

export default {
  id: 'deye',
  name: 'Deye',
  brand: 'Гібридні інвертори Deye (Deye Cloud)',
  pollSec: 120,
  fields: [
    { key: 'region', label: 'Регіон', type: 'select', default: 'eu', options: [{ value: 'eu', label: 'Європа / Україна' }, { value: 'us', label: 'Америка' }, { value: 'india', label: 'Індія' }] },
    { key: 'appId', label: 'AppId', type: 'text', required: true },
    { key: 'appSecret', label: 'AppSecret', type: 'password', required: true },
    { key: 'email', label: 'E-mail акаунта Deye Cloud', type: 'email', required: true },
    { key: 'password', label: 'Пароль Deye Cloud', type: 'password', required: true },
  ],
  help: 'AppId та AppSecret створюються за хвилину: developer.deyecloud.com → увійти своїм акаунтом Deye Cloud → Application → Create Application.',
  accountLabel: (c) => `Deye · ${c.email}`,

  async listDevices(ctx) {
    ctx.cache.token = null;
    const json = await api(ctx, '/station/listWithDevice', { page: 1, size: 50 });
    const out = [];
    for (const st of json.stationList || []) {
      for (const d of st.deviceListItems || []) {
        if (d.deviceType && d.deviceType !== 'INVERTER') continue;
        out.push({ id: d.deviceSn, name: st.name || d.deviceSn, model: `Інвертор ${d.deviceSn}`, online: Number(d.connectStatus) !== 0 });
      }
    }
    return out;
  },

  async read(ctx, devices) {
    const out = new Map();
    for (let i = 0; i < devices.length; i += 10) {
      const json = await api(ctx, '/device/latest', { deviceList: devices.slice(i, i + 10).map((d) => d.id) });
      for (const dev of json.deviceDataList || []) out.set(dev.deviceSn, deyeReading(dev));
    }
    return out;
  },
};
