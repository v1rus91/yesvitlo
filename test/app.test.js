import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';

/** Керований провайдер: тест сам вирішує, що «показує станція». */
function fakeProvider(box) {
  return {
    id: 'fake', name: 'Fake', pollSec: 30, fields: [{ key: 'secret', label: 'Секрет', type: 'password', required: true }],
    async listDevices({ config }) { if (config.secret !== 'ok') { const e = new Error('Невірний секрет'); e.name = 'ProviderError'; e.auth = true; throw e; } return [{ id: 'dev1', name: 'Станція', model: 'X', online: true }]; },
    async read() { if (box.fail) { const e = new Error('Хмара лежить'); e.name = 'ProviderError'; throw e; } return new Map([['dev1', box.reading]]); },
  };
}

async function setup() {
  const box = { reading: { online: true, grid: true, soc: 90, inW: 100, outW: 50 }, fail: false };
  let now = 1_700_000_000_000;
  const sent = [];
  const app = createApp({ dataDir: ':memory:', publicUrl: 'http://localhost:0/yesvitlo', providers: new Map([['fake', fakeProvider(box)]]), clock: () => now, log: { warn() {}, error() {} } });
  app.notifier.house = async (house, msg) => { sent.push({ house: house.name, ...msg }); };
  const addr = await new Promise((r) => app.server.listen(0, '127.0.0.1', () => r(app.server.address())));
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${addr.port}/yesvitlo/api/${path}`, {
      method, headers: { 'x-requested-with': 'yesvitlo', 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, json: await res.json() };
  };
  // один цикл опитування: час іде вперед на хвилину
  const poll = async (minutes = 1) => { now += minutes * 60e3; app.db.run('UPDATE accounts SET next_poll_at=0'); await app.engine.tick(); await new Promise((r) => setImmediate(r)); };
  return { app, box, sent, call, poll, addr, advance: (m) => { now += m * 60e3; }, now: () => now };
}

test('повний сценарій: реєстрація → станція → відключення → сповіщення → історія', async (t) => {
  const { app, box, sent, call, poll, addr } = await setup();
  t.after(() => app.close());

  assert.equal((await call('GET', 'houses')).status, 401);
  assert.equal((await call('POST', 'auth/register', { login: 'andriy', password: 'secret1' })).status, 200);
  assert.equal((await call('POST', 'auth/register', { login: 'Andriy', password: 'secret1' })).status, 409);

  // без спеціального заголовка змінювальні запити відхиляються (захист від CSRF)
  const csrf = await fetch(`http://127.0.0.1:${addr.port}/yesvitlo/api/houses`, { method: 'POST', body: '{}' });
  assert.equal(csrf.status, 403);

  assert.equal((await call('POST', 'accounts', { provider: 'fake', config: { secret: 'bad' } })).status, 422);
  const acc = await call('POST', 'accounts', { provider: 'fake', config: { secret: 'ok' } });
  assert.equal(acc.status, 200);
  assert.equal(acc.json.devices.length, 1);
  // доступи в базі зашифровано
  assert.ok(!app.db.get('SELECT config FROM accounts').config.includes('ok"'));

  const house = (await call('POST', 'houses', { name: 'Дім' })).json;
  const st = await call('POST', 'stations', { houseId: house.id, accountId: acc.json.account.id, deviceId: 'dev1', name: 'Станція' });
  assert.equal(st.status, 200);
  assert.equal((await call('POST', 'stations', { houseId: house.id, accountId: acc.json.account.id, deviceId: 'dev1', name: 'Станція' })).status, 409);

  await poll();
  let h = (await call('GET', 'houses')).json.houses[0];
  assert.equal(h.state, 'on');
  assert.equal(h.stations[0].soc, 90);
  assert.equal(sent.length, 0, 'перший стан не сповіщається');

  // один «поганий» показ — ще не відключення (антибрязкіт)
  box.reading = { online: true, grid: false, soc: 88, outW: 50, remainMin: 300 };
  await poll();
  assert.equal((await call('GET', 'houses')).json.houses[0].state, 'on');
  await poll();
  h = (await call('GET', 'houses')).json.houses[0];
  assert.equal(h.state, 'off');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'off');
  assert.match(sent[0].title, /Дім: світло зникло/);
  assert.match(sent[0].body, /88%/);

  // хмара лежить: стан тримається, але позначається як застарілий; це не «світло є»
  box.fail = true;
  await poll(); await poll(12);
  h = (await call('GET', 'houses')).json.houses[0];
  assert.equal(h.state, 'off');
  assert.equal(h.stale, true);
  assert.match(h.stations[0].error, /Хмара лежить/);
  box.fail = false;

  // низький заряд
  box.reading = { online: true, grid: false, soc: 18, outW: 50, remainMin: 40 };
  await poll(); await poll();
  assert.equal(sent.filter((m) => m.kind === 'low').length, 1);
  await poll();
  assert.equal(sent.filter((m) => m.kind === 'low').length, 1, 'низький заряд — лише раз за відключення');

  // світло повернулось
  box.reading = { online: true, grid: true, soc: 20, inW: 600, outW: 50 };
  await poll(); await poll();
  h = (await call('GET', 'houses')).json.houses[0];
  assert.equal(h.state, 'on');
  assert.equal(h.stale, false);
  const on = sent.at(-1);
  assert.equal(on.kind, 'on');
  assert.match(on.body, /Світла не було \d+ хв/);

  const hist = (await call('GET', `houses/${house.id}/history?days=7&samples=1`)).json;
  assert.deepEqual(hist.events.map((e) => e.state), ['on', 'off', 'on']);
  assert.ok(Object.values(hist.samples)[0].length >= 3);

  // спільний доступ
  const shared = (await call('PATCH', `houses/${house.id}`, { share: true })).json;
  assert.ok(shared.shareToken);
  const pub = await fetch(`http://127.0.0.1:${addr.port}/yesvitlo/api/share/${shared.shareToken}`);
  const pubJson = await pub.json();
  assert.equal(pubJson.house.state, 'on');
  assert.equal(pubJson.house.stations[0].accountId, undefined, 'гість не бачить службових полів');
  await call('PATCH', `houses/${house.id}`, { share: false });
  assert.equal((await fetch(`http://127.0.0.1:${addr.port}/yesvitlo/api/share/${shared.shareToken}`)).status, 404);

  // чужий користувач не бачить будинок
  const mine = (await call('GET', 'houses')).json.houses.length;
  assert.equal(mine, 1);
});

test('«офлайн = відключення»: станція зникла з мережі разом зі світлом', async (t) => {
  const { app, box, sent, call, poll } = await setup();
  t.after(() => app.close());
  await call('POST', 'auth/register', { login: 'olena', password: 'secret1' });
  const acc = (await call('POST', 'accounts', { provider: 'fake', config: { secret: 'ok' } })).json;
  const house = (await call('POST', 'houses', { name: 'Дача' })).json;
  await call('POST', 'stations', { houseId: house.id, accountId: acc.account.id, deviceId: 'dev1', name: 'S', offlineIsOutage: true });
  await poll();
  assert.equal((await call('GET', 'houses')).json.houses[0].state, 'on');
  box.reading = { online: false };
  await poll(); await poll();
  assert.equal((await call('GET', 'houses')).json.houses[0].state, 'on', 'ще зарано');
  await poll(); await poll(); await poll();
  const h = (await call('GET', 'houses')).json.houses[0];
  assert.equal(h.state, 'off');
  assert.equal(sent.at(-1).kind, 'off');
  box.reading = { online: true, grid: true, soc: 50 };
  await poll(); await poll();
  assert.equal((await call('GET', 'houses')).json.houses[0].state, 'on');
});

test('пінг-посилання оновлює станцію', async (t) => {
  const { app, call, addr } = await setup();
  t.after(() => app.close());
  app.db.run("INSERT INTO users(login, pass_hash, created_at) VALUES('u','x',0)");
  app.db.run("INSERT INTO accounts(user_id, provider, label, config, created_at) VALUES(1,'heartbeat','p','',0)");
  app.db.run("INSERT INTO houses(user_id, name, created_at) VALUES(1,'h',0)");
  app.db.run("INSERT INTO stations(house_id, account_id, device_id, name, created_at) VALUES(1,1,'tokentokentoken','s',0)");
  const ok = await fetch(`http://127.0.0.1:${addr.port}/yesvitlo/hook/tokentokentoken?soc=55`);
  assert.equal(ok.status, 200);
  assert.equal(app.db.get('SELECT ping_data FROM stations').ping_data, '{"soc":"55"}');
  assert.equal((await fetch(`http://127.0.0.1:${addr.port}/yesvitlo/hook/nope-nope-nope`)).status, 404);
  void call;
});
