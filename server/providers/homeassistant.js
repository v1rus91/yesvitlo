// Home Assistant: універсальний місток до будь-якої станції чи інвертора, які вже є у вашому HA
// (Bluetti, Jackery, Zendure, Deye, Victron, розумні розетки…). Потрібен доступ до HA ззовні
// (Nabu Casa, власний домен, Tailscale Funnel тощо) та довготривалий токен.
import { http, num, ProviderError, assertPublicUrl } from './util.js';

const base = (c) => String(c.url || '').trim().replace(/\/+$/, '');

async function api(config, path) {
  const url = base(config);
  if (!/^https?:\/\//i.test(url)) throw new ProviderError('Вкажіть адресу Home Assistant, що починається з https://', { auth: true });
  await assertPublicUrl(url);
  const { status, json } = await http(`${url}/api${path}`, { redirect: 'error', headers: { authorization: `Bearer ${String(config.token || '').trim()}` } });
  if (status === 401) throw new ProviderError('Home Assistant відхилив токен — створіть новий довготривалий токен', { auth: true });
  if (status === 404) return null;
  if (status >= 400) throw new ProviderError(`Home Assistant: HTTP ${status}`);
  return json;
}

const OFFLINE = new Set(['unavailable', 'unknown', 'none', '']);
const ON = new Set(['on', 'true', 'home', 'charging', 'online', 'connected', 'plugged', 'ac', 'grid']);
const OFF = new Set(['off', 'false', 'not_home', 'discharging', 'offline', 'disconnected', 'unplugged', 'battery']);

/** Стан сутності → чи є мережа. Числа трактуємо як напругу/потужність входу. */
export function gridFromState(state, threshold) {
  const s = String(state ?? '').trim().toLowerCase();
  if (OFFLINE.has(s)) return { online: false, grid: null };
  if (ON.has(s)) return { online: true, grid: true };
  if (OFF.has(s)) return { online: true, grid: false };
  const n = num(s);
  if (n !== null) return { online: true, grid: n > threshold };
  return { online: true, grid: null };
}

export default {
  id: 'homeassistant',
  name: 'Home Assistant',
  brand: 'Bluetti, Jackery, Deye, Zendure, Victron — усе, що є у вашому HA',
  pollSec: 30,
  fields: [
    { key: 'url', label: 'Адреса Home Assistant', type: 'url', placeholder: 'https://my-home.duckdns.org', required: true },
    { key: 'token', label: 'Довготривалий токен доступу', type: 'password', required: true, help: 'HA → профіль → Безпека → Довготривалі токени доступу → Створити токен' },
    { key: 'threshold', label: 'Поріг для числових сенсорів', type: 'number', default: '5', help: 'Якщо сенсор показує число (Вт або В на вході) — світло є, коли значення більше за поріг' },
  ],
  deviceFields: [
    { key: 'socEntity', label: 'Сенсор заряду батареї, % (необов’язково)', type: 'text', placeholder: 'sensor.station_battery' },
    { key: 'outEntity', label: 'Сенсор потужності виходу, Вт (необов’язково)', type: 'text', placeholder: 'sensor.station_output_power' },
  ],
  help: 'Оберіть сутність, яка показує наявність мережі: binary_sensor «AC підключено», сенсор вхідної потужності/напруги або розумну розетку. HA має бути доступний з інтернету.',

  async listDevices({ config }) {
    const states = await api(config, '/states');
    if (!Array.isArray(states)) throw new ProviderError('Не вдалося отримати список сутностей Home Assistant');
    const interesting = /(ac|grid|mains|input|charg|plug|power|volt|мереж|заряд|вхід)/i;
    return states
      .filter((s) => /^(binary_sensor|sensor|switch|input_boolean)\./.test(s.entity_id))
      .map((s) => ({
        id: s.entity_id,
        name: s.attributes?.friendly_name || s.entity_id,
        model: `${s.entity_id} = ${s.state}${s.attributes?.unit_of_measurement ? ' ' + s.attributes.unit_of_measurement : ''}`,
        online: !OFFLINE.has(String(s.state).toLowerCase()),
        _rank: (s.entity_id.startsWith('binary_sensor.') ? 2 : 0) + (interesting.test(s.entity_id + ' ' + (s.attributes?.friendly_name || '')) ? 4 : 0),
      }))
      .sort((a, b) => b._rank - a._rank || a.name.localeCompare(b.name, 'uk'))
      .map(({ _rank, ...d }) => d);
  },

  async read({ config }, devices) {
    const threshold = num(config.threshold) ?? 5;
    const out = new Map();
    for (const d of devices) {
      const st = await api(config, `/states/${encodeURIComponent(d.id)}`);
      if (!st) { out.set(d.id, { online: false, grid: null, error: 'Сутність не знайдено в Home Assistant' }); continue; }
      const r = gridFromState(st.state, threshold);
      const unit = st.attributes?.unit_of_measurement;
      if (unit === 'W' && r.online) r.inW = num(st.state);
      for (const [key, field] of [['socEntity', 'soc'], ['outEntity', 'outW']]) {
        const ent = d.settings?.[key];
        if (!ent) continue;
        const s = await api(config, `/states/${encodeURIComponent(String(ent).trim())}`).catch(() => null);
        r[field] = s ? num(s.state) : null;
      }
      out.set(d.id, r);
    }
    return out;
  },
};
