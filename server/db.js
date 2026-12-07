// SQLite-сховище. Використовує вбудований node:sqlite — жодних нативних залежностей.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  login TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  tz TEXT NOT NULL DEFAULT 'Europe/Kyiv',
  telegram TEXT,                       -- зашифрований JSON {token, chatId}
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);

-- Підключення до хмари виробника (один логін — багато станцій)
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  config TEXT NOT NULL,                -- зашифрований JSON з доступами
  cache TEXT,                          -- зашифрований JSON (токени сесії тощо)
  last_ok_at INTEGER,
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  next_poll_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS houses (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '🏠',
  state TEXT NOT NULL DEFAULT 'unknown',     -- on | off | unknown
  state_since INTEGER,
  stale INTEGER NOT NULL DEFAULT 0,          -- 1 = зараз немає свіжих даних
  share_token TEXT UNIQUE,
  notify TEXT NOT NULL DEFAULT '{}',         -- JSON налаштувань сповіщень
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stations (
  id INTEGER PRIMARY KEY,
  house_id INTEGER NOT NULL REFERENCES houses(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  model TEXT,
  offline_is_outage INTEGER NOT NULL DEFAULT 0,
  settings TEXT NOT NULL DEFAULT '{}',        -- JSON: додаткові поля пристрою (deviceFields)
  grid TEXT NOT NULL DEFAULT 'unknown',      -- підтверджений стан: on | off | unknown
  grid_since INTEGER,
  pending TEXT,                              -- кандидат на новий стан (антибрязкіт)
  pending_since INTEGER,
  pending_count INTEGER NOT NULL DEFAULT 0,
  online INTEGER NOT NULL DEFAULT 0,
  offline_since INTEGER,
  reading TEXT,                              -- останні покази, JSON
  reading_at INTEGER,
  ping_at INTEGER,                           -- для провайдера «Пінг»
  ping_data TEXT,
  flags TEXT NOT NULL DEFAULT '{}',          -- службові позначки (що вже сповіщено)
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS stations_house ON stations(house_id);
CREATE INDEX IF NOT EXISTS stations_account ON stations(account_id);

-- Зміни стану будинку: on = світло з'явилось, off = зникло
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  house_id INTEGER NOT NULL REFERENCES houses(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_house_ts ON events(house_id, ts);

CREATE TABLE IF NOT EXISTS samples (
  station_id INTEGER NOT NULL REFERENCES stations(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  soc REAL, in_w REAL, out_w REAL, grid TEXT
);
CREATE INDEX IF NOT EXISTS samples_station_ts ON samples(station_id, ts);

CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,     -- власник…
  share_house_id INTEGER REFERENCES houses(id) ON DELETE CASCADE, -- …або гість за посиланням
  endpoint TEXT NOT NULL UNIQUE,
  keys TEXT NOT NULL,
  tz TEXT,
  ua TEXT,
  created_at INTEGER NOT NULL
);
`;

export function openDb(dataDir) {
  let db;
  if (dataDir === ':memory:') db = new DatabaseSync(':memory:');
  else {
    mkdirSync(dataDir, { recursive: true });
    db = new DatabaseSync(join(dataDir, 'yesvitlo.db'));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const cache = new Map();
  const prep = (sql) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = db.prepare(sql)));
    return s;
  };
  return {
    raw: db,
    get: (sql, ...p) => prep(sql).get(...p),
    all: (sql, ...p) => prep(sql).all(...p),
    run: (sql, ...p) => prep(sql).run(...p),
    kvGet(k) { return prep('SELECT v FROM kv WHERE k=?').get(k)?.v; },
    kvSet(k, v) { prep('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v); },
    close: () => db.close(),
  };
}
