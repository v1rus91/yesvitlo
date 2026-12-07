// EcoFlow. Два способи підключення:
//  • ecoflow     — офіційний Open API (ключі accessKey/secretKey з порталу розробника). Усі моделі.
//  • ecoflow-app — логін і пароль застосунку EcoFlow (неофіційно, через MQTT). Моделі з JSON-протоколом:
//                  DELTA / Mini / Max / Pro, DELTA 2 / 2 Max, RIVER, RIVER 2 / Max / Pro.
//                  Нові DELTA 3 / RIVER 3 / DELTA Pro 3 шлють protobuf — для них потрібні ключі.
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import mqtt from 'mqtt';
import { http, num, ProviderError } from './util.js';

// ───────────── спільне: показники → покази ─────────────

const first = (q, keys) => {
  for (const k of keys) { const n = num(q[k]); if (n !== null) return n; }
  return null;
};
const bySuffix = (q, re) => Object.entries(q).filter(([k]) => re.test(k)).map(([, v]) => num(v)).filter((v) => v !== null);

const FLAG_KEYS = ['plugInInfoAcInFlag', 'plug_in_info_ac_in_flag', 'gridSta', 'heartbeat.gridSta'];
const VOLT_RE = /(^|\.)acInVol$|plugInInfoAcInVol$|plug_in_info_ac_in_vol$|inAcC20Vol$|inAc5p8Vol$/;
const FREQ_RE = /acInFreq$|AcInFeq$|ac_in_feq$/;
const ACW_KEYS = ['inv.inputWatts', 'powGetAcIn', 'pow_get_ac_in', 'hs_yj751_pd_appshow_addr.inAcC20Pwr', 'hs_yj751_pd_appshow_addr.inAc5p8Pwr'];

/** Чи є напруга на вході AC. Сонце й автозарядка мережею не вважаються. true | false | null */
export function gridFromQuotas(q) {
  for (const k of FLAG_KEYS) {
    const v = q[k];
    if (v !== undefined && v !== null) return v === true || Number(v) === 1;
  }
  if (num(q['20_1.invStatue']) !== null) return Number(q['20_1.invStatue']) === 6; // PowerStream: 6 = у мережі
  const volts = bySuffix(q, VOLT_RE).map((v) => (v > 1000 ? v / 1000 : v)); // мВ або В
  if (volts.some((v) => v >= 90)) return true;
  const acW = ACW_KEYS.map((k) => num(q[k])).filter((v) => v !== null);
  if (acW.some((v) => v > 5)) return true;
  if (volts.length && volts.every((v) => v < 50)) return false;
  const freq = bySuffix(q, FREQ_RE);
  if (freq.some((f) => f >= 45 && f <= 65)) return true;
  if (freq.length && freq.every((f) => f < 5)) return false;
  // Немає ні прапорця, ні напруги (напр. DELTA 3 Max Plus): судимо за напрямком батареї
  const state = num(q.cmsChgDsgState ?? q.cms_chg_dsg_state);
  const pv = (num(q.powGetPv) || 0) + (num(q.powGetPv2) || 0);
  if (state === 1) return false;
  if (state === 2 && pv < 5 && acW.length) return true;
  return null;
}

export function ecoflowReading(q) {
  const grid = gridFromQuotas(q);
  const soc = first(q, ['ems.lcdShowSoc', 'bms_emsStatus.lcdShowSoc', 'cmsBattSoc', 'cms_batt_soc', 'pd.soc', 'bmsMaster.soc', 'bms_bmsStatus.soc',
    'bmsBattSoc', 'bms_batt_soc', 'inv.soc', 'hs_yj751_pd_appshow_addr.soc', 'heartbeat.backupBatPer', 'backupIncreInfo.backupBatPer', '20_1.batSoc']);
  const inW = first(q, ['pd.wattsInSum', 'powInSumW', 'pow_in_sum_w', 'hs_yj751_pd_appshow_addr.wattsInSum', 'inv.inputWatts']);
  const outW = first(q, ['pd.wattsOutSum', 'powOutSumW', 'pow_out_sum_w', 'hs_yj751_pd_appshow_addr.wattsOutSum']);
  let remain = first(q, ['ems.dsgRemainTime', 'bms_emsStatus.dsgRemainTime', 'cmsDsgRemTime', 'cms_dsg_rem_time', 'bmsDsgRemTime', 'bms_dsg_rem_time']);
  if (remain === null) { const r = num(q['pd.remainTime']); if (r !== null && r < 0) remain = -r; }
  return {
    online: true, grid, soc: soc === null ? null : Math.min(100, soc), inW, outW,
    remainMin: grid === false && remain > 0 && remain < 60 * 24 * 30 ? Math.round(remain) : null,
  };
}

// ───────────── 1) офіційний Open API ─────────────

const OPEN_HOSTS = ['https://api-e.ecoflow.com', 'https://api.ecoflow.com', 'https://api-a.ecoflow.com'];

export function signOpen(params, accessKey, secretKey, nonce, timestamp) {
  const q = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  const str = `${q ? q + '&' : ''}accessKey=${accessKey}&nonce=${nonce}&timestamp=${timestamp}`;
  return createHmac('sha256', secretKey).update(str).digest('hex');
}

async function openCall(ctx, path, params = {}) {
  const { config, cache } = ctx;
  const ak = String(config.accessKey || '').trim(), sk = String(config.secretKey || '').trim();
  const hosts = cache.host ? [cache.host] : OPEN_HOSTS;
  let lastMsg = '';
  for (const host of hosts) {
    const nonce = String(randomInt(100000, 999999)), timestamp = String(Date.now());
    const qs = new URLSearchParams(params).toString();
    const { json } = await http(`${host}${path}${qs ? '?' + qs : ''}`, {
      headers: { accessKey: ak, nonce, timestamp, sign: signOpen(params, ak, sk, nonce, timestamp) },
    });
    if (String(json?.code) === '0') { cache.host = host; return json.data; }
    lastMsg = json?.message || `код ${json?.code}`;
    if (String(json?.code) !== '8513') break; // 8513 = ключ невірний АБО з іншого регіону → пробуємо інший сервер
  }
  const authErr = /accessKey|sign|8513|8521|8512/i.test(lastMsg) || !cache.host;
  if (authErr) delete cache.host;
  throw new ProviderError(`EcoFlow: ${/accessKey is invalid/i.test(lastMsg) ? 'ключ доступу не підходить (перевірте Access Key і Secret Key)' : lastMsg}`, { auth: authErr });
}

const openApi = {
  id: 'ecoflow',
  name: 'EcoFlow',
  brand: 'Усі моделі · ключі розробника',
  pollSec: 45,
  fields: [
    { key: 'accessKey', label: 'Access Key', type: 'text', required: true },
    { key: 'secretKey', label: 'Secret Key', type: 'password', required: true },
  ],
  help: 'Найнадійніший спосіб, працює з усіма моделями. Зареєструйтесь на developer-eu.ecoflow.com тим самим e-mail, що й у застосунку EcoFlow, дочекайтесь листа про схвалення (зазвичай до кількох днів) і створіть ключі в розділі Security. Поки чекаєте — можна підключитись через логін і пароль.',

  async listDevices(ctx) {
    delete ctx.cache.host;
    const list = (await openCall(ctx, '/iot-open/sign/device/list')) || [];
    return list.map((d) => ({ id: d.sn, name: d.deviceName || d.productName || d.sn, model: [d.productName, d.sn].filter(Boolean).join(' · '), online: Number(d.online) === 1 }));
  },

  async read(ctx, devices) {
    const online = new Map(((await openCall(ctx, '/iot-open/sign/device/list')) || []).map((d) => [d.sn, Number(d.online) === 1]));
    const out = new Map();
    for (const d of devices) {
      // офлайн-станція віддає застарілі показники — з них відключення не виводимо
      if (!online.get(d.id)) { out.set(d.id, { online: false, grid: null }); continue; }
      const q = (await openCall(ctx, '/iot-open/sign/device/quota/all', { sn: d.id })) || {};
      out.set(d.id, ecoflowReading(q));
    }
    return out;
  },
};

// ───────────── 2) логін і пароль застосунку (MQTT) ─────────────

const APP_HOSTS = ['https://api-e.ecoflow.com', 'https://api.ecoflow.com'];
const FRESH_MS = 120e3;

async function appLogin({ config, cache }) {
  const email = String(config.email || '').trim();
  let lastMsg = 'перевірте e-mail і пароль';
  for (const host of cache.appHost ? [cache.appHost] : APP_HOSTS) {
    const { json } = await http(`${host}/auth/login`, {
      method: 'POST', headers: { lang: 'en_US' },
      body: { email, password: Buffer.from(String(config.password || ''), 'utf8').toString('base64'), scene: 'IOT_APP', userType: 'ECOFLOW' },
    });
    if (String(json?.code) === '0' && json.data?.token) {
      const { json: cert } = await http(`${host}/iot-auth/app/certification`, { headers: { lang: 'en_US', authorization: `Bearer ${json.data.token}` } });
      if (String(cert?.code) !== '0' || !cert.data?.certificateAccount) throw new ProviderError(`EcoFlow не видав доступ до потоку даних: ${cert?.message || ''}`);
      cache.appHost = host;
      cache.userId = String(json.data.user?.userId);
      cache.mqtt = { url: cert.data.url, port: cert.data.port, user: cert.data.certificateAccount, pass: cert.data.certificatePassword };
      if (!cache.clientUuid) cache.clientUuid = randomUUID().toUpperCase(); // сталий: EcoFlow лімітує кількість різних клієнтів на добу
      return;
    }
    lastMsg = json?.message || lastMsg;
  }
  delete cache.appHost;
  throw new ProviderError(`EcoFlow не прийняв логін: ${/incorrect password|doesn't exist/i.test(lastMsg) ? 'невірний e-mail або пароль' : lastMsg}`, { auth: true });
}

async function ensureAppMqtt(ctx) {
  const { cache, runtime, log } = ctx;
  if (runtime.client && !runtime.client.disconnecting) return runtime.client;
  if (!cache.mqtt) await appLogin(ctx);
  runtime.state = runtime.state || new Map();
  runtime.subs = new Set();
  const m = cache.mqtt;
  const client = mqtt.connect(`mqtts://${m.url}:${m.port || 8883}`, {
    clientId: `ANDROID_${cache.clientUuid}_${cache.userId}`, username: m.user, password: m.pass,
    protocolVersion: 4, clean: true, keepalive: 30, reconnectPeriod: 20000, connectTimeout: 15000,
  });
  runtime.client = client;
  client.on('connect', () => {
    const subs = [...runtime.subs];
    runtime.subs.clear();
    for (const t of subs) { client.subscribe(t, { qos: 1 }); runtime.subs.add(t); }
  });
  client.on('message', (topic, payload) => {
    try {
      const sn = /^\/app\/device\/property\/(.+)$/.exec(topic)?.[1] || /^\/app\/[^/]+\/([^/]+)\/thing\/property\/get_reply$/.exec(topic)?.[1];
      if (!sn) return;
      const msg = JSON.parse(payload.toString('utf8')); // protobuf-моделі сюди не розбираються — їх пропускаємо
      const st = runtime.state.get(sn) || { q: {}, at: 0, online: null };
      if (msg.operateType === 'latestQuotas' && msg.data) {
        st.online = Number(msg.data.online) === 1;
        st.replyAt = Date.now();
        if (msg.data.quotaMap) { st.q = { ...msg.data.quotaMap }; st.at = Date.now(); }
      } else if (msg.params && typeof msg.params === 'object') {
        Object.assign(st.q, msg.params);
        st.at = Date.now();
        st.online = true;
      }
      runtime.state.set(sn, st);
    } catch { /* бінарне повідомлення */ }
  });
  client.on('error', (e) => {
    const text = e?.message || String(e);
    log?.warn?.(`ecoflow mqtt: ${text}`);
    if (/not authorized|bad user|password/i.test(text)) { delete cache.mqtt; client.end(true); runtime.client = null; }
  });
  return client;
}

const serials = (config) => String(config.serials || '').toUpperCase().split(/[\s,;]+/).map((s) => s.trim()).filter((s) => /^[A-Z0-9]{8,24}$/.test(s)).slice(0, 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function appRead(ctx, ids, waitMs = 6000) {
  const client = await ensureAppMqtt(ctx);
  const { cache, runtime } = ctx;
  for (let i = 0; i < 20 && !client.connected; i++) await sleep(300);
  if (!client.connected) throw new ProviderError('EcoFlow: не вдалося підключитись до потоку даних');
  const asked = Date.now();
  for (const sn of ids) {
    for (const t of [`/app/device/property/${sn}`, `/app/${cache.userId}/${sn}/thing/property/get_reply`]) {
      if (!runtime.subs.has(t)) { runtime.subs.add(t); client.subscribe(t, { qos: 1 }); }
    }
    client.publish(`/app/${cache.userId}/${sn}/thing/property/get`, JSON.stringify({
      from: 'Android', id: String(randomInt(100000000, 999999999)), version: '1.1', moduleType: 0, operateType: 'latestQuotas', params: {},
    }), { qos: 1 });
  }
  for (let t = 0; t < waitMs; t += 300) {
    if (ids.every((sn) => (runtime.state.get(sn)?.replyAt || 0) >= asked)) break;
    await sleep(300);
  }
  return runtime.state;
}

const appApi = {
  id: 'ecoflow-app',
  name: 'EcoFlow · логін і пароль',
  brand: 'DELTA, DELTA 2, RIVER, RIVER 2 · без ключів',
  pollSec: 40,
  fields: [
    { key: 'email', label: 'E-mail акаунта EcoFlow', type: 'email', required: true },
    { key: 'password', label: 'Пароль', type: 'password', required: true },
    { key: 'serials', label: 'Серійні номери станцій (через кому)', type: 'text', required: true, placeholder: 'R331ZEB4ZEA0000', help: 'У застосунку EcoFlow: станція → ⚙ Налаштування → Про пристрій → SN. Також є на наліпці знизу станції.' },
  ],
  help: 'Ті самі e-mail і пароль, що й у застосунку EcoFlow. Підходить для DELTA / Mini / Max / Pro, DELTA 2 / 2 Max та RIVER / RIVER 2. Для DELTA 3, RIVER 3 і DELTA Pro 3 скористайтесь варіантом «EcoFlow» із ключами розробника.',
  accountLabel: (c) => `EcoFlow · ${c.email}`,

  async listDevices(ctx) {
    const ids = serials(ctx.config);
    if (!ids.length) throw new ProviderError('Вкажіть серійний номер станції (латинські літери й цифри)', { auth: true });
    delete ctx.cache.mqtt;
    await appLogin(ctx);
    const state = await appRead(ctx, ids, 8000);
    return ids.map((sn) => {
      const st = state.get(sn);
      const hasData = st && Object.keys(st.q).length > 0;
      return {
        id: sn, name: `EcoFlow ${sn.slice(-4)}`, online: !!st?.online,
        model: !st?.replyAt && !hasData ? `${sn} · станція не відповіла — перевірте номер` : st.online && !hasData ? `${sn} · модель потребує ключів розробника` : sn,
      };
    });
  },

  async read(ctx, devices) {
    const state = await appRead(ctx, devices.map((d) => d.id));
    const out = new Map();
    for (const d of devices) {
      const st = state.get(d.id);
      const fresh = st && Date.now() - Math.max(st.at, st.replyAt || 0) < FRESH_MS;
      if (!fresh || st.online === false) out.set(d.id, { online: false, grid: null });
      else if (!Object.keys(st.q).length) out.set(d.id, { online: true, grid: null });
      else out.set(d.id, ecoflowReading(st.q));
    }
    return out;
  },

  dispose(runtime) {
    runtime?.client?.end(true);
    if (runtime) runtime.client = null;
  },
};

export { openApi, appApi };
