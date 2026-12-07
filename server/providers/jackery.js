// Jackery Explorer (застосунок «Jackery»). Неофіційний протокол, відтворений за
// theak/jackery-homeassistant та jlopez/socketry. Експериментально.
import { createCipheriv, publicEncrypt, constants, randomBytes } from 'node:crypto';
import { http, num, ProviderError } from './util.js';

const BASE = 'https://iot.jackeryapp.com/v1';
const PUBKEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCVmzgJy/4XolxPnkfu32YtJqYG
FLYqf9/rnVgURJED+8J9J3Pccd6+9L97/+7COZE5OkejsgOkqeLNC9C3r5mhpE4z
k/HStss7Q8/5DqkGD1annQ+eoICo3oi0dITZ0Qll56Dowb8lXi6WHViVDdih/oeU
wVJY89uJNtTWrz7t7QIDAQAB
-----END PUBLIC KEY-----`;
const HEADERS = {
  platform: '2', app_version: 'v1.0.7', app_version_code: '107', 'accept-language': 'en',
  sys_version: '14', device_model: 'Pixel 7', network: 'wifi',
};

async function login({ config, cache }) {
  if (!cache.macId) cache.macId = randomBytes(8).toString('hex');
  const key = Buffer.from('1234567890123456');
  const plain = JSON.stringify({ account: String(config.email).trim(), password: String(config.password), loginType: 2, registerAppId: 'com.hbxn.jackery', macId: cache.macId });
  const c = createCipheriv('aes-128-ecb', key, null);
  const aes = Buffer.concat([c.update(plain, 'utf8'), c.final()]).toString('base64');
  const rsa = publicEncrypt({ key: PUBKEY, padding: constants.RSA_PKCS1_PADDING }, key).toString('base64');
  const { json } = await http(`${BASE}/auth/login?aesEncryptData=${encodeURIComponent(aes)}&rsaForAesKey=${encodeURIComponent(rsa)}`, { method: 'POST', headers: HEADERS });
  if (json?.code !== 0 || !json.token) throw new ProviderError(`Jackery не прийняв логін: ${json?.msg || 'перевірте e-mail і пароль'}`, { auth: true });
  cache.token = json.token;
}

async function api(ctx, path, retry = true) {
  if (!ctx.cache.token) await login(ctx);
  const { json } = await http(BASE + path, { headers: { ...HEADERS, token: ctx.cache.token } });
  if (json?.code === 10402 && retry) { ctx.cache.token = null; return api(ctx, path, false); }
  if (json?.code !== 0) throw new ProviderError(`Jackery: ${json?.msg || `помилка ${json?.code}`}`);
  return json.data;
}

export function jackeryReading(data) {
  if (Number(data?.device?.onlineStatus) !== 1) return { online: false, grid: null };
  const p = data.properties || {};
  const acIn = num(p.acip), inW = num(p.ip), outW = num(p.op);
  let grid = null;
  if (acIn > 0) grid = true;
  else if (acIn === 0 && outW > 0 && !(inW > 0)) grid = false; // навантаження є, входу немає — працює з батареї
  return { online: true, grid, soc: num(p.rb), inW, outW };
}

export default {
  id: 'jackery',
  name: 'Jackery',
  brand: 'Explorer (експериментально)',
  pollSec: 60,
  fields: [
    { key: 'email', label: 'E-mail акаунта Jackery', type: 'email', required: true },
    { key: 'password', label: 'Пароль', type: 'password', required: true },
  ],
  help: 'Ті самі e-mail і пароль, що й у застосунку Jackery. Станція має бути підключена до Wi-Fi. Jackery не показує напругу на вході, тому з повною батареєю та без навантаження стан може бути «невідомо».',
  accountLabel: (c) => `Jackery · ${c.email}`,

  async listDevices(ctx) {
    ctx.cache.token = null;
    const list = (await api(ctx, '/device/bind/list')) || [];
    return list.map((d) => ({ id: String(d.devId), name: d.devNickname || d.devName || d.devSn, model: d.devName || d.modelCode || 'Jackery', online: true }));
  },

  async read(ctx, devices) {
    const out = new Map();
    for (const d of devices) out.set(d.id, jackeryReading(await api(ctx, `/device/property?deviceId=${encodeURIComponent(d.id)}`)));
    return out;
  },
};
