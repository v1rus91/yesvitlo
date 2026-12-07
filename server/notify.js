// Сповіщення: Web Push (PWA) і Telegram.
import * as webpush from 'web-push';
import { http } from './providers/util.js';

export const DEFAULT_NOTIFY = { off: true, on: true, low: true, lowPct: 20, offline: false };
export const notifyPrefs = (house) => {
  let p = {};
  try { p = JSON.parse(house.notify || '{}'); } catch { /* зіпсований JSON — беремо типові */ }
  return { ...DEFAULT_NOTIFY, ...p };
};

export function fmtDur(ms) {
  const m = Math.max(0, Math.round(ms / 60e3));
  if (m < 1) return 'менше хвилини';
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return [d && `${d} д`, h && `${h} год`, mm && !d && `${mm} хв`].filter(Boolean).join(' ');
}

export function fmtTime(ts, tz = 'Europe/Kyiv') {
  try {
    return new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(ts);
  } catch {
    return new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' }).format(ts);
  }
}

export function createNotifier({ db, vault, publicUrl, log = console }) {
  let pub = db.kvGet('vapid_public'), priv = db.kvGet('vapid_private');
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    db.kvSet('vapid_public', (pub = k.publicKey));
    db.kvSet('vapid_private', (priv = k.privateKey));
  }
  webpush.setVapidDetails(publicUrl.startsWith('https://') ? publicUrl : 'https://yesvitlo.invalid', pub, priv);

  async function sendPush(sub, payload) {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: JSON.parse(sub.keys) }, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
      return true;
    } catch (e) {
      // 404/410 — підписку відкликано браузером, прибираємо
      if (e?.statusCode === 404 || e?.statusCode === 410) db.run('DELETE FROM push_subs WHERE id=?', sub.id);
      else log.warn?.(`push: ${e?.statusCode || ''} ${e?.message}`);
      return false;
    }
  }

  async function sendTelegram(user, text) {
    const tg = vault.open(user.telegram);
    if (!tg?.token || !tg?.chatId) return false;
    try {
      const { json } = await http(`https://api.telegram.org/bot${tg.token}/sendMessage`, {
        method: 'POST', body: { chat_id: tg.chatId, text, disable_web_page_preview: true }, timeout: 10000,
      });
      return !!json?.ok;
    } catch (e) {
      log.warn?.(`telegram: ${e.message}`);
      return false;
    }
  }

  return {
    publicKey: pub,
    sendPush,
    sendTelegram,
    /** Розіслати подію будинку власнику та (для on/off) гостям за посиланням. */
    async house(house, { kind, title, body }) {
      const user = db.get('SELECT * FROM users WHERE id=?', house.user_id);
      if (!user) return;
      const payload = { title, body, kind, houseId: house.id, tag: `house-${house.id}-${kind === 'on' || kind === 'off' ? 'power' : kind}`, ts: Date.now() };
      const subs = db.all('SELECT * FROM push_subs WHERE user_id=?', user.id);
      if (kind === 'on' || kind === 'off') {
        const guests = db.all('SELECT * FROM push_subs WHERE share_house_id=?', house.id);
        subs.push(...guests.map((g) => ({ ...g, guest: true })));
      }
      await Promise.all([
        ...subs.map((s) => sendPush(s, s.guest ? { ...payload, share: house.share_token } : payload)),
        sendTelegram(user, `${title}\n${body}`),
      ]);
    },
  };
}
