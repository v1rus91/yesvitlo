// Рушій: опитує станції, вирішує «світло є / світла немає», пише історію та шле сповіщення.
import { fmtDur, fmtTime, notifyPrefs } from './notify.js';

const CONFIRM_POLLS = 2;          // стільки опитувань поспіль мають показати новий стан
const CONFIRM_UNKNOWN_MS = 10 * 60e3; // скільки чекати без даних, перш ніж сказати «невідомо»
const OFFLINE_OUTAGE_MS = 3 * 60e3;   // «офлайн = відключення»: пауза перед висновком
const OFFLINE_NOTIFY_MS = 15 * 60e3;
const SAMPLE_EVERY_MS = 5 * 60e3;
const SAMPLE_KEEP_MS = 30 * 86400e3;

const parse = (s, d = {}) => { try { return JSON.parse(s) ?? d; } catch { return d; } };

export function createEngine({ db, vault, providers, notifier, log = console, clock = () => Date.now() }) {
  const runtimes = new Map(); // accountId → довгоживучий стан провайдера (MQTT-з'єднання тощо)
  const busy = new Set();
  let timer = null;

  const runtimeOf = (id) => {
    if (!runtimes.has(id)) runtimes.set(id, {});
    return runtimes.get(id);
  };

  /** Контекст виклику провайдера; cache зберігається у БД після виклику. */
  function ctxFor(account) {
    return {
      config: vault.open(account.config) || {},
      cache: vault.open(account.cache) || {},
      runtime: runtimeOf(account.id),
      now: clock(),
      log,
    };
  }
  const saveCache = (account, ctx) => {
    const sealed = vault.seal(ctx.cache);
    db.run('UPDATE accounts SET cache=? WHERE id=?', sealed, account.id);
  };

  /** Сирий стан за показами: on | off | unknown. */
  function rawState(station, reading, now) {
    if (!reading || reading.online === false) {
      if (station.offline_is_outage && station.offline_since && now - station.offline_since >= OFFLINE_OUTAGE_MS) return 'off';
      return 'unknown';
    }
    if (reading.grid === true) return 'on';
    if (reading.grid === false) return 'off';
    return 'unknown';
  }

  /** Застосувати покази станції. apiError=true — хмара не відповіла (це не «станція офлайн»). */
  function applyReading(station, reading, { apiError = false } = {}) {
    const now = clock();
    const online = !apiError && !!reading && reading.online !== false;
    const flags = parse(station.flags);

    // офлайн-відлік (лише коли хмара відповіла і сказала, що станція не на зв'язку)
    let offlineSince = station.offline_since;
    if (online) offlineSince = null;
    else if (!apiError && !offlineSince) offlineSince = now;
    station.offline_since = offlineSince;

    const raw = apiError ? 'unknown' : rawState(station, reading, now);

    // антибрязкіт: стан змінюється лише після кількох однакових показів поспіль
    let { grid, grid_since: gridSince, pending, pending_since: pendingSince, pending_count: pendingCount } = station;
    let changed = false;
    if (raw === grid) {
      pending = null; pendingSince = null; pendingCount = 0;
    } else {
      if (pending === raw) pendingCount += 1;
      else { pending = raw; pendingSince = now; pendingCount = 1; }
      const confirmed = raw === 'unknown'
        ? now - pendingSince >= CONFIRM_UNKNOWN_MS
        : pendingCount >= CONFIRM_POLLS || grid === 'unknown';
      if (confirmed) {
        grid = raw;
        // для «офлайн = відключення» момент зникнення — коли станція зникла зі зв'язку
        gridSince = raw === 'off' && !online && offlineSince ? offlineSince : pendingSince;
        pending = null; pendingSince = null; pendingCount = 0;
        changed = true;
      }
    }

    const stored = online ? {
      soc: reading.soc ?? null, inW: reading.inW ?? null, outW: reading.outW ?? null,
      remainMin: reading.remainMin ?? null, grid: reading.grid ?? null,
    } : null;

    db.run(
      `UPDATE stations SET grid=?, grid_since=?, pending=?, pending_since=?, pending_count=?, online=?, offline_since=?,
         reading=COALESCE(?, reading), reading_at=COALESCE(?, reading_at) WHERE id=?`,
      grid, gridSince, pending, pendingSince, pendingCount, online ? 1 : 0, offlineSince,
      stored ? JSON.stringify(stored) : null, stored ? now : null, station.id,
    );
    Object.assign(station, { grid, grid_since: gridSince, pending, pending_since: pendingSince, pending_count: pendingCount, online: online ? 1 : 0 });

    if (stored) {
      const last = db.get('SELECT ts FROM samples WHERE station_id=? ORDER BY ts DESC LIMIT 1', station.id);
      if (changed || !last || now - last.ts >= SAMPLE_EVERY_MS) {
        db.run('INSERT INTO samples(station_id, ts, soc, in_w, out_w, grid) VALUES(?,?,?,?,?,?)', station.id, now, stored.soc, stored.inW, stored.outW, grid);
      }
    }

    const house = recomputeHouse(station.house_id);
    if (house) sideAlerts(house, station, stored, flags, now);
    return { grid, changed };
  }

  /** Перерахувати стан будинку з його станцій; за зміни — записати подію і сповістити. */
  function recomputeHouse(houseId) {
    const house = db.get('SELECT * FROM houses WHERE id=?', houseId);
    if (!house) return null;
    const stations = db.all('SELECT grid, grid_since FROM stations WHERE house_id=?', houseId);
    const on = stations.filter((s) => s.grid === 'on');
    const off = stations.filter((s) => s.grid === 'off');
    // Є мережа хоч на одній станції — світло є. Усі, хто на зв'язку, без мережі — світла немає.
    const next = on.length ? 'on' : off.length ? 'off' : 'unknown';

    if (next === 'unknown') {
      if (!house.stale && stations.length) db.run('UPDATE houses SET stale=1 WHERE id=?', houseId);
      if (!stations.length && house.state !== 'unknown') db.run("UPDATE houses SET state='unknown', state_since=NULL, stale=0 WHERE id=?", houseId);
      return { ...house, stale: 1 };
    }
    if (next === house.state) {
      if (house.stale) db.run('UPDATE houses SET stale=0 WHERE id=?', houseId);
      return { ...house, stale: 0 };
    }

    const group = next === 'on' ? on : off;
    // on: коли з'явилось на першій станції; off: коли зникло на останній
    const times = group.map((s) => s.grid_since).filter(Boolean);
    let ts = times.length ? (next === 'on' ? Math.min(...times) : Math.max(...times)) : clock();
    if (house.state_since && ts <= house.state_since) ts = Math.min(clock(), house.state_since + 1000);

    const first = house.state === 'unknown';
    db.run('UPDATE houses SET state=?, state_since=?, stale=0 WHERE id=?', next, ts, houseId);
    db.run('INSERT INTO events(house_id, state, ts) VALUES(?,?,?)', houseId, next, ts);
    const updated = { ...house, state: next, state_since: ts, stale: 0 };
    if (!first) announce(updated, house).catch((e) => log.warn?.(`notify: ${e.message}`));
    return updated;
  }

  async function announce(house, prev) {
    const prefs = notifyPrefs(house);
    const user = db.get('SELECT tz FROM users WHERE id=?', house.user_id);
    const tz = user?.tz;
    const at = fmtTime(house.state_since, tz);
    const lasted = prev.state_since ? fmtDur(house.state_since - prev.state_since) : null;
    if (house.state === 'off') {
      if (!prefs.off) return;
      const st = db.all('SELECT reading FROM stations WHERE house_id=?', house.id).map((s) => parse(s.reading, null)).filter(Boolean);
      const soc = st.map((r) => r.soc).filter((v) => v != null);
      const remain = st.map((r) => r.remainMin).filter((v) => v != null && v > 0);
      const extra = [
        soc.length && `Заряд станції ${Math.round(Math.min(...soc))}%`,
        remain.length && `вистачить на ~${fmtDur(Math.min(...remain) * 60e3)}`,
      ].filter(Boolean).join(', ');
      await notifier.house(house, {
        kind: 'off',
        title: `🔴 ${house.name}: світло зникло`,
        body: [`Вимкнули о ${at}.`, lasted && `Світло було ${lasted}.`, extra && `${extra}.`].filter(Boolean).join(' '),
      });
    } else {
      if (!prefs.on) return;
      await notifier.house(house, {
        kind: 'on',
        title: `🟢 ${house.name}: світло є`,
        body: [`Увімкнули о ${at}.`, lasted && `Світла не було ${lasted}.`].filter(Boolean).join(' '),
      });
    }
  }

  /** Побічні сповіщення: низький заряд під час відключення, станція зникла зі зв'язку. */
  function sideAlerts(house, station, reading, flags, now) {
    const prefs = notifyPrefs(house);
    const before = JSON.stringify(flags);
    const send = (msg) => notifier.house(house, msg).catch((e) => log.warn?.(`notify: ${e.message}`));

    if (reading?.soc != null) {
      const low = reading.soc <= prefs.lowPct && station.grid === 'off';
      if (low && !flags.low) {
        flags.low = 1;
        if (prefs.low) {
          send({
            kind: 'low',
            title: `🪫 ${house.name}: заряд ${Math.round(reading.soc)}%`,
            body: `${station.name} розряджається${reading.remainMin ? `, лишилось ~${fmtDur(reading.remainMin * 60e3)}` : ''}. Світла немає ${fmtDur(now - (house.state_since || now))}.`,
          });
        }
      } else if (flags.low && (station.grid === 'on' || reading.soc > prefs.lowPct + 5)) delete flags.low;
    }

    if (station.offline_since && now - station.offline_since >= OFFLINE_NOTIFY_MS) {
      if (!flags.offline) {
        flags.offline = 1;
        if (prefs.offline && !station.offline_is_outage) {
          send({ kind: 'offline', title: `📡 ${house.name}: станція не на зв’язку`, body: `${station.name} не виходить у мережу вже ${fmtDur(now - station.offline_since)}. Можливо, зник інтернет або станція вимкнулась.` });
        }
      }
    } else if (flags.offline && !station.offline_since) delete flags.offline;

    const after = JSON.stringify(flags);
    if (after !== before) db.run('UPDATE stations SET flags=? WHERE id=?', after, station.id);
  }

  const devicesOf = (accountId) => db.all('SELECT * FROM stations WHERE account_id=?', accountId);
  const toDevice = (s) => ({ id: s.device_id, settings: parse(s.settings), pingAt: s.ping_at, pingData: parse(s.ping_data, null), model: s.model });

  /** Опитати одне підключення і застосувати покази всіх його станцій. */
  async function pollAccount(account) {
    const provider = providers.get(account.provider);
    const stations = devicesOf(account.id);
    const now = clock();
    if (!provider || !stations.length) {
      db.run('UPDATE accounts SET next_poll_at=? WHERE id=?', now + 60e3, account.id);
      return;
    }
    const ctx = ctxFor(account);
    try {
      const readings = await provider.read(ctx, stations.map(toDevice));
      saveCache(account, ctx);
      db.run('UPDATE accounts SET last_ok_at=?, last_error=NULL, fail_count=0, next_poll_at=? WHERE id=?', clock(), clock() + (provider.pollSec || 60) * 1000, account.id);
      for (const s of stations) applyReading(s, readings.get(s.device_id) || { online: false });
    } catch (e) {
      saveCache(account, ctx);
      const fails = account.fail_count + 1;
      // проблема з доступами — рідко; тимчасова — з наростанням до 10 хв
      const wait = e?.auth ? 30 * 60e3 : Math.min(10 * 60e3, (provider.pollSec || 60) * 1000 * 2 ** Math.min(fails - 1, 4));
      const msg = e?.name === 'ProviderError' ? e.message : `Внутрішня помилка: ${e?.message || e}`;
      if (e?.name !== 'ProviderError') log.error?.(e);
      db.run('UPDATE accounts SET last_error=?, fail_count=?, next_poll_at=? WHERE id=?', msg.slice(0, 500), fails, clock() + wait, account.id);
      for (const s of stations) applyReading(s, null, { apiError: true });
    }
  }

  async function tick() {
    const now = clock();
    const due = db.all('SELECT * FROM accounts WHERE next_poll_at<=? AND id IN (SELECT account_id FROM stations)', now);
    await Promise.all(due.filter((a) => !busy.has(a.id)).map(async (a) => {
      busy.add(a.id);
      try { await pollAccount(a); } catch (e) { log.error?.(e); } finally { busy.delete(a.id); }
    }));
  }

  return {
    applyReading,
    recomputeHouse,
    pollAccount,
    tick,
    ctxFor,
    saveCache,
    /** Викликати метод провайдера поза циклом опитування (перевірка доступів, список пристроїв). */
    async call(account, method, ...args) {
      const provider = providers.get(account.provider);
      const ctx = ctxFor(account);
      try { return await provider[method](ctx, ...args); } finally { if (account.id) saveCache(account, ctx); }
    },
    pollSoon(accountId) { db.run('UPDATE accounts SET next_poll_at=0, fail_count=0 WHERE id=?', accountId); },
    dropAccount(accountId) {
      const rt = runtimes.get(accountId);
      const acc = db.get('SELECT provider FROM accounts WHERE id=?', accountId);
      try { providers.get(acc?.provider)?.dispose?.(rt); } catch { /* вже закрито */ }
      runtimes.delete(accountId);
    },
    start(everyMs = 5000) {
      if (timer) return;
      timer = setInterval(() => tick().catch((e) => log.error?.(e)), everyMs);
      timer.unref?.();
      const prune = setInterval(() => db.run('DELETE FROM samples WHERE ts<?', clock() - SAMPLE_KEEP_MS), 6 * 3600e3);
      prune.unref?.();
      tick().catch((e) => log.error?.(e));
    },
    stop() {
      clearInterval(timer); timer = null;
      for (const [id] of runtimes) this.dropAccount(id);
    },
  };
}
