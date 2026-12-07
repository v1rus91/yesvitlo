// Anker SOLIX (C300/C800/C1000/C1000 Gen 2/C2000 Gen 2/F1500/F2000/F2600/F3800…).
// Неофіційний хмарний протокол застосунку Anker; розбір — за проєктом thomluther/anker-solix-api.
// Покази портативних станцій хмара віддає лише через MQTT, тож тримаємо одне постійне з'єднання
// на акаунт і раз на ~5 хв просимо станцію слати «живі» дані.
import { createECDH, createCipheriv, createHash } from 'node:crypto';
import mqtt from 'mqtt';
import { http, ProviderError } from './util.js';

const SERVER_PUB = '04c5c00c4f8d1197cc7c3167c52bf7acb054d722f0ef08dcd7e0883236e0d72a3868d9750cb47fa4619248f3d83f0f662671dadc6e2d31c2f41db0161651c7c076';
const HOSTS = { eu: 'https://ankerpower-api-eu.anker.com', com: 'https://ankerpower-api.anker.com' };
const COM_COUNTRIES = new Set('DZ LB SY EG LY TN MA JO PS AR AU BR HK IN MX NG NZ RU ZA KR TW US CA'.split(' '));
const TRIGGER_SEC = 300;
const FRESH_MS = 150e3;
const DEVICES_TTL = 5 * 60e3;

const hostFor = (country) => (COM_COUNTRIES.has(country) ? HOSTS.com : HOSTS.eu);
const country = (config) => (String(config.country || 'UA').trim().toUpperCase().slice(0, 2) || 'UA');

function baseHeaders(config) {
  const off = -new Date().getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0'), mm = String(Math.abs(off) % 60).padStart(2, '0');
  return { 'model-type': 'DESKTOP', 'app-name': 'anker_power', 'os-type': 'android', country: country(config), timezone: `GMT${sign}${hh}:${mm}` };
}

async function login({ config, cache }) {
  const email = String(config.email || '').trim(), password = String(config.password || '');
  if (!email || !password) throw new ProviderError('Вкажіть e-mail і пароль акаунта Anker', { auth: true });
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const shared = ecdh.computeSecret(Buffer.from(SERVER_PUB, 'hex'));
  const c = createCipheriv('aes-256-cbc', shared, shared.subarray(0, 16));
  const enc = Buffer.concat([c.update(password, 'utf8'), c.final()]).toString('base64');
  const { json } = await http(`${hostFor(country(config))}/passport/login`, {
    method: 'POST',
    headers: baseHeaders(config),
    body: {
      ab: country(config), client_secret_info: { public_key: ecdh.getPublicKey('hex') }, enc: 0, email, password: enc,
      time_zone: -new Date().getTimezoneOffset() * 60e3, transaction: String(Date.now()),
    },
  });
  if (json?.code !== 0 || !json.data?.auth_token) {
    throw new ProviderError(`Anker не прийняв логін: ${json?.msg || 'перевірте e-mail і пароль'}`, { auth: true });
  }
  cache.token = json.data.auth_token;
  cache.userId = json.data.user_id;
  cache.expires = (Number(json.data.token_expires_at) || 0) * 1000;
  delete cache.mqtt;
}

async function api(ctx, path, body = {}, retry = true) {
  const { config, cache } = ctx;
  if (!cache.token || (cache.expires && cache.expires - Date.now() < 120e3)) await login(ctx);
  const { status, json } = await http(`${hostFor(country(config))}/${path}`, {
    method: 'POST',
    headers: { ...baseHeaders(config), 'x-auth-token': cache.token, gtoken: createHash('md5').update(String(cache.userId)).digest('hex') },
    body,
  });
  if ((status === 401 || status === 403 || json?.code === 401 || json?.code === 10000 || json?.code === 26084) && retry) {
    cache.token = null;
    return api(ctx, path, body, false);
  }
  if (status === 429) throw new ProviderError('Anker тимчасово обмежив кількість запитів');
  if (json?.code !== 0) throw new ProviderError(`Anker: ${json?.msg || `помилка ${json?.code ?? status}`}`);
  return json.data;
}

async function bindDevices(ctx, force = false) {
  const { cache } = ctx;
  if (!force && cache.devices && Date.now() - (cache.devicesAt || 0) < DEVICES_TTL) return cache.devices;
  const data = await api(ctx, 'power_service/v1/app/get_relate_and_bind_devices');
  cache.devices = (data?.data || []).map((d) => ({
    sn: d.device_sn, pn: d.product_code, name: d.alias_name || d.device_name || d.device_sn,
    product: d.device_name || d.product_code, online: !!d.wifi_online, owner: d.owner_user_id || null,
  }));
  cache.devicesAt = Date.now();
  return cache.devices;
}

// ───────────── розбір бінарних повідомлень ─────────────

/** Кадр ff09 → { type: '0405', fields: Map(байт-ім'я → {t, v:Buffer}) } або null. */
export function parseFrame(buf) {
  if (!buf || buf.length < 10 || buf[0] !== 0xff || buf[1] !== 0x09) return null;
  const len = Math.min(buf.readUInt16LE(2), buf.length);
  const type = buf.subarray(7, 9).toString('hex');
  let i = 9;
  if (buf[i] < 0xa0) i += 1; // необов'язковий байт статусу у відповідях
  const fields = new Map();
  while (i + 2 <= len - 1) {
    const name = buf[i], l = buf[i + 1];
    const data = buf.subarray(i + 2, i + 2 + l);
    if (data.length < l) break;
    fields.set(name, l > 1 ? { t: data[0], v: data.subarray(1) } : { t: 1, v: data });
    i += 2 + l;
  }
  return { type, fields };
}

const u8 = (f, off = 0) => (f && f.v.length > off ? f.v[off] : null);
const i16 = (f, off = 0) => (f && f.v.length >= off + 2 ? f.v.readInt16LE(off) : null);
const u16 = (f, off = 0) => (f && f.v.length >= off + 2 ? f.v.readUInt16LE(off) : null);
const val = (f) => (!f ? null : f.v.length >= 4 && f.t === 3 ? f.v.readInt32LE(0) : f.v.length >= 2 ? f.v.readInt16LE(0) : f.v[0]);

// Перше покоління: повідомлення 0405, одне поле — одне значення.
const G1_DEFAULT = { soc: 0xc1, acIn: 0xa5, acOut: 0xa6, out: 0xb0, remain: 0xa4, chg: 0xbc, batt: 0xbf };
const G1 = {
  A1722: { soc: 0xbb, acIn: 0xa5, in: 0xad, acOut: 0xa6, out: 0xae, remain: 0xa4, chg: 0xb8, batt: 0xba, plug: 0xb0 },
  A1723: { soc: 0xbb, acIn: 0xa5, in: 0xad, acOut: 0xa6, out: 0xae, remain: 0xa4, chg: 0xb8, batt: 0xba, plug: 0xb0 },
  A1772: { ...G1_DEFAULT, in: 0xaf },
  A1790: { soc: 0xad, acIn: 0xa5, acOut: 0xa6, out: 0xb2, remain: 0xa4, chg: 0xbd, batt: 0xbf },
  A1790P: { soc: 0xad, acIn: 0xa5, acOut: 0xa6, out: 0xb2, remain: 0xa4, chg: 0xbd, batt: 0xbf },
};
const GEN2 = new Set(['A1763', 'A1765', 'A1783', 'A1785', 'AS220', 'A1782']);

/** Розібраний кадр → покази {grid, soc, inW, outW, remainMin} або null, якщо кадр не про це. */
export function decode(pn, frame) {
  if (!frame) return null;
  const f = frame.fields;
  if (frame.type === '0421' || frame.type === '0900' || (GEN2.has(pn) && frame.type !== '0405')) {
    if (frame.type !== '0421' && frame.type !== '0900') return null;
    const a5 = f.get(0xa5), a6 = f.get(0xa6), a7 = f.get(0xa7);
    if (!a6 && !a7) return null;
    const plug = u8(a7, 3), acIn = i16(a6, 2), dcIn = i16(a6, 4) || 0, rem = u16(a6, 6);
    return {
      grid: plug === 1 ? true : plug === 0 ? false : acIn > 0 ? true : null, // plug=2 — AC-вхід вимкнено в налаштуваннях
      soc: u8(a5, 2) ?? u8(a6, 8),
      inW: acIn === null ? null : acIn + dcIn,
      outW: i16(a6, 0),
      remainMin: rem && rem !== 0xffff ? Math.round(rem * 6) : null,
    };
  }
  if (frame.type !== '0405') return null;
  const m = G1[pn] || G1_DEFAULT;
  const acIn = val(f.get(m.acIn)), out = val(f.get(m.out)) ?? val(f.get(m.acOut));
  const chg = u8(f.get(m.chg)), batt = m.batt ? u8(f.get(m.batt)) : null, plug = m.plug ? u8(f.get(m.plug)) : null;
  const rem = u16(f.get(m.remain));
  const soc = u8(f.get(m.soc));
  if (soc === null && acIn === null && out === null) return null;
  const discharging = batt !== null ? batt === 1 : rem !== null ? rem !== 0xffff && rem > 0 : null;
  let grid = null;
  if (plug !== null) grid = plug === 1;
  else if (chg === 2 || chg === 3 || acIn > 0) grid = true;         // заряджається від розетки
  else if (discharging === true) grid = false;                       // живить навантаження з батареї
  else if (discharging === false && out > 0) grid = true;            // транзит: є навантаження, батарея не розряджається
  return {
    grid, soc,
    inW: val(f.get(m.in)) ?? acIn,
    outW: out,
    remainMin: discharging && rem && rem !== 0xffff ? Math.round(rem * 6) : null,
  };
}

/** Команда «слати живі дані протягом timeout секунд» (тип 0057). */
export function triggerFrame(timeoutSec = TRIGGER_SEC, nowSec = Math.floor(Date.now() / 1000)) {
  const b = Buffer.alloc(31);
  Buffer.from('ff091f0003000f0057a10122a2020101a30503', 'hex').copy(b, 0);
  b.writeUInt32LE(timeoutSec, 19);
  Buffer.from('fe0503', 'hex').copy(b, 23);
  b.writeUInt32LE(nowSec, 26);
  let x = 0;
  for (let i = 0; i < 30; i++) x ^= b[i];
  b[30] = x;
  return b;
}

// ───────────── MQTT ─────────────

async function ensureMqtt(ctx) {
  const { cache, runtime, log } = ctx;
  if (runtime.client && !runtime.client.disconnecting && runtime.userId === cache.userId) return runtime.client;
  runtime.client?.end(true);
  if (!cache.mqtt) {
    const d = await api(ctx, 'app/devicemanage/get_user_mqtt_info');
    if (!d?.endpoint_addr) throw new ProviderError('Anker не видав параметри підключення до потоку даних');
    cache.mqtt = { host: d.endpoint_addr, thing: d.thing_name, app: d.app_name || 'anker_power', certId: d.certificate_id, cert: d.certificate_pem, key: d.private_key, ca: d.aws_root_ca1_pem };
  }
  const m = cache.mqtt;
  runtime.state = runtime.state || new Map();
  runtime.subs = new Set();
  runtime.triggered = new Map();
  runtime.userId = cache.userId;
  runtime.seq = 1;
  const client = mqtt.connect(`mqtts://${m.host}:8883`, {
    clientId: `${m.thing}_${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}`,
    ca: m.ca, cert: m.cert, key: m.key, protocolVersion: 4, clean: true, keepalive: 60, reconnectPeriod: 15000, connectTimeout: 15000,
  });
  runtime.client = client;
  client.on('connect', () => {
    // після перепідключення підписки й «живий режим» треба поновити
    const subs = [...runtime.subs];
    runtime.subs.clear();
    runtime.triggered.clear();
    for (const t of subs) { client.subscribe(t); runtime.subs.add(t); }
  });
  client.on('message', (topic, payload) => {
    try {
      const parts = topic.split('/'); // dt/<app>/<pn>/<sn>/...
      const pn = parts[2], sn = parts[3];
      const data = JSON.parse(JSON.parse(payload.toString('utf8')).payload).data;
      const reading = decode(pn, parseFrame(Buffer.from(data, 'base64')));
      if (reading) runtime.state.set(sn, { reading: { ...runtime.state.get(sn)?.reading, ...dropNulls(reading) }, at: Date.now() });
    } catch { /* не наш формат — пропускаємо */ }
  });
  client.on('error', (e) => {
    runtime.lastError = e?.message || String(e);
    log?.warn?.(`anker mqtt: ${runtime.lastError}`);
    // відкликаний сертифікат — отримаємо новий при наступному опитуванні
    if (/certificate|handshake|not authorized|alert/i.test(runtime.lastError)) { delete cache.mqtt; client.end(true); runtime.client = null; }
  });
  return client;
}

const dropNulls = (o) => Object.fromEntries(Object.entries(o).filter(([k, v]) => v !== null && v !== undefined || k === 'grid'));

function publishTrigger(ctx, dev) {
  const { cache, runtime } = ctx;
  const m = cache.mqtt;
  const msg = {
    head: {
      version: '1.0.0.1', client_id: `android-${m.app}-${cache.userId}-${m.certId}`, sess_id: '1234-5678', msg_seq: runtime.seq++, seed: 1,
      timestamp: Math.floor(Date.now() / 1000), cmd_status: 2, cmd: 17, sign_code: 1, device_pn: dev.pn, device_sn: dev.sn,
    },
    payload: JSON.stringify({ device_sn: dev.sn, account_id: dev.owner || cache.userId, data: triggerFrame().toString('base64') }),
  };
  runtime.client.publish(`cmd/${m.app}/${dev.pn}/${dev.sn}/req`, JSON.stringify(msg));
  runtime.triggered.set(dev.sn, Date.now());
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  id: 'anker',
  name: 'Anker SOLIX',
  brand: 'C300, C800, C1000, C2000, F2000, F2600, F3800',
  pollSec: 45,
  fields: [
    { key: 'email', label: 'E-mail акаунта Anker', type: 'email', required: true, placeholder: 'you@example.com' },
    { key: 'password', label: 'Пароль', type: 'password', required: true },
    { key: 'country', label: 'Країна акаунта (код)', type: 'text', default: 'UA', help: 'Двобуквений код країни, обраної під час реєстрації в застосунку Anker: UA, PL, DE, US…' },
  ],
  help: 'Ті самі e-mail і пароль, що й у застосунку Anker. Станція має бути підключена до Wi-Fi. Вхід через Google/Apple не підтримується — задайте пароль у застосунку (Профіль → Безпека).',
  accountLabel: (c) => `Anker · ${c.email}`,

  async listDevices(ctx) {
    ctx.cache.token = null; // перевіряємо саме введені доступи
    const devices = await bindDevices(ctx, true);
    return devices.map((d) => ({ id: d.sn, name: d.name, model: `${d.product} · ${d.pn}`, online: d.online }));
  },

  async read(ctx, devices) {
    const known = new Map((await bindDevices(ctx)).map((d) => [d.sn, d]));
    const client = await ensureMqtt(ctx);
    const { runtime, cache } = ctx;
    let waited = false;
    for (const d of devices) {
      const dev = known.get(d.id);
      if (!dev) continue;
      const topic = `dt/${cache.mqtt.app}/${dev.pn}/${dev.sn}/#`;
      if (!runtime.subs.has(topic)) { runtime.subs.add(topic); if (client.connected) client.subscribe(topic); }
      if (client.connected && Date.now() - (runtime.triggered.get(dev.sn) || 0) > (TRIGGER_SEC - 30) * 1000) {
        publishTrigger(ctx, dev);
        waited = true;
      }
    }
    // щойно попросили дані — дамо станції кілька секунд відповісти
    if (waited || !client.connected) {
      for (let i = 0; i < 16; i++) {
        await sleep(500);
        if (client.connected && devices.every((d) => !known.get(d.id)?.online || Date.now() - (runtime.state.get(d.id)?.at || 0) < FRESH_MS)) break;
      }
    }
    const out = new Map();
    for (const d of devices) {
      const dev = known.get(d.id);
      if (!dev) { out.set(d.id, { online: false, grid: null }); continue; }
      const st = runtime.state.get(d.id);
      const fresh = st && Date.now() - st.at < FRESH_MS;
      if (fresh) out.set(d.id, { online: true, ...st.reading });
      else {
        out.set(d.id, { online: dev.online ? true : false, grid: null });
        if (dev.online) runtime.triggered.delete(dev.sn); // у мережі, але мовчить — попросимо ще раз
      }
    }
    return out;
  },

  dispose(runtime) {
    runtime?.client?.end(true);
    if (runtime) runtime.client = null;
  },
};
