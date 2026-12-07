// «Пінг»: будь-який пристрій у домі (роутер, ESP, Raspberry, Home Assistant, розумна розетка
// зі сценарієм) раз на хвилину відкриває персональне посилання. Пінги йдуть — світло є,
// пінги зникли — світла немає. Працює взагалі з будь-якою технікою.
//
// Додатково у посиланні можна передати покази: ?grid=0|1&soc=87&in=350&out=120
import { randomBytes } from 'node:crypto';
import { num } from './util.js';

export default {
  id: 'heartbeat',
  name: 'Пінг (будь-який пристрій)',
  brand: 'Роутер, ESP, скрипт, розумна розетка',
  pollSec: 20,
  fields: [
    {
      key: 'timeoutMin', label: 'Вважати, що світла немає, якщо пінгів не було', type: 'select', default: '3',
      options: [
        { value: '2', label: '2 хвилини' },
        { value: '3', label: '3 хвилини' },
        { value: '5', label: '5 хвилин' },
        { value: '10', label: '10 хвилин' },
      ],
    },
  ],
  help: 'Після додавання ви отримаєте посилання. Налаштуйте будь-який пристрій, що живиться від розетки БЕЗ безперебійника, відкривати його раз на хвилину (наприклад, `curl` у cron на роутері).',

  async listDevices({ cache }) {
    // У кожного підключення — власний секретний токен.
    if (!cache.token) cache.token = randomBytes(12).toString('base64url');
    return [{ id: cache.token, name: 'Пінг-датчик', model: 'HTTP-пінг', online: true }];
  },

  async read({ config, now = Date.now() }, devices) {
    const timeout = (Number(config.timeoutMin) || 3) * 60e3;
    const out = new Map();
    for (const d of devices) {
      if (!d.pingAt) { out.set(d.id, { online: false, grid: null }); continue; }
      const fresh = now - d.pingAt < timeout;
      const p = d.pingData || {};
      const explicit = p.grid === undefined ? null : ['1', 'true', 'on'].includes(String(p.grid).toLowerCase());
      out.set(d.id, {
        online: true,
        // Якщо пристрій сам повідомляє grid=0/1 (він на безперебійнику) — віримо йому, поки пінги свіжі.
        grid: explicit === null ? fresh : fresh ? explicit : null,
        ...(explicit !== null && !fresh ? { online: false } : {}),
        soc: fresh ? num(p.soc) : null,
        inW: fresh ? num(p.in) : null,
        outW: fresh ? num(p.out) : null,
      });
    }
    return out;
  },
};
