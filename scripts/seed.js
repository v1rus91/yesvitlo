// Лише для розробки: створює користувача demo / demo123 з двома будинками та місяцем історії.
//   YESVITLO_DATA=./data-dev node scripts/seed.js
import { createApp } from '../server/app.js';
import { hashPassword } from '../server/secrets.js';
import demo from '../server/providers/demo.js';

const app = createApp({ dataDir: process.env.YESVITLO_DATA || './data-dev' });
const { db, vault } = app;
const now = Date.now();
const H = 3600e3;
if (db.get("SELECT 1 AS x FROM users WHERE login='demo'")) { console.log('Користувач demo вже існує'); process.exit(0); }

const uid = Number(db.run('INSERT INTO users(login, pass_hash, created_at) VALUES(?,?,?)', 'demo', hashPassword('demo123'), now).lastInsertRowid);
const acc = Number(db.run('INSERT INTO accounts(user_id, provider, label, config, created_at) VALUES(?,?,?,?,?)', uid, 'demo', 'Демо-станція', vault.seal({ speed: '1' }), now).lastInsertRowid);
const cur = (await demo.read({ config: { speed: '1' }, now }, [{ id: 'demo-1' }])).get('demo-1');

let seed = 42;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 2 ** 32; return seed / 2 ** 32; };

function house(name, icon, deviceId, stationName, days, outagesPerDay) {
  const hid = Number(db.run("INSERT INTO houses(user_id, name, icon, notify, created_at) VALUES(?,?,?,'{}',?)", uid, name, icon, now).lastInsertRowid);
  const events = [];
  let t = now - days * 24 * H;
  let state = 'on';
  events.push({ state, ts: t });
  while (t < now - 3 * H) {
    t += state === 'on' ? (24 / outagesPerDay - 3) * H * (0.5 + rnd()) : (1.5 + rnd() * 3.5) * H;
    if (t >= now - 3 * H) break;
    state = state === 'on' ? 'off' : 'on';
    events.push({ state, ts: Math.round(t) });
  }
  const final = cur.grid ? 'on' : 'off';
  if (state !== final) { state = final; events.push({ state, ts: now - Math.round((0.4 + rnd()) * H) }); }
  for (const e of events) db.run('INSERT INTO events(house_id, state, ts) VALUES(?,?,?)', hid, e.state, e.ts);
  db.run('UPDATE houses SET state=?, state_since=? WHERE id=?', state, events.at(-1).ts, hid);
  const sid = Number(db.run('INSERT INTO stations(house_id, account_id, device_id, name, model, grid, grid_since, created_at) VALUES(?,?,?,?,?,?,?,?)',
    hid, acc, deviceId, stationName, 'DEMO 1000', state, events.at(-1).ts, now).lastInsertRowid);
  // заряд за останню добу
  let soc = 100;
  for (let ts = now - 24 * H; ts < now; ts += 5 * 60e3) {
    const st = [...events].reverse().find((e) => e.ts <= ts)?.state || 'on';
    soc = st === 'off' ? Math.max(5, soc - 1.6) : Math.min(100, soc + 3.5);
    db.run('INSERT INTO samples(station_id, ts, soc, in_w, out_w, grid) VALUES(?,?,?,?,?,?)', sid, ts, Math.round(soc), st === 'on' ? (soc < 100 ? 650 : 190) : 0, 190, st);
  }
}
house('Дім', '🏠', 'demo-1', 'EcoFlow DELTA 2', 30, 2.2);
house('Батьки', '👵', 'demo-2', 'Anker SOLIX C1000', 12, 1.4);
console.log('Готово: логін demo, пароль demo123');
process.exit(0);
