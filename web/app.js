// єСвітло — головний модуль застосунку.
import { h, api, toast, sheet, confirmSheet, busyBtn, ICONS, bulb, fmtDur, fmtTime, fmtWhen, fmtHours, plural, startOfDay, addDays, hideTip } from './ui.js';
import { buildSegments, summarize, byDay, byHour } from './stats.js';
import { dayStrip, hourAxis, legend, weekGrid, dayBars, hourHeat, socLine } from './charts.js';
import { openAddStation, openSettings, openHouseMenu, pushState, enablePush } from './sheets.js';

const $app = document.getElementById('app');
const S = {
  config: null, me: null, houses: [], skew: 0,
  selected: Number(localStorage.getItem('ysv.house')) || null,
  range: Number(localStorage.getItem('ysv.range')) || 7,
  hist: new Map(), // houseId → {data, at}
  share: null,
};
const now = () => Date.now() + S.skew;
const STATE_TEXT = { on: 'Світло є', off: 'Світла немає', unknown: 'Ще не знаю' };

// ───────────── запуск ─────────────
async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.type === 'refresh') refresh(); });
  window.addEventListener('hashchange', () => location.reload());
  try {
    S.config = await api('config');
  } catch (e) {
    $app.replaceChildren(h('div.center', h('div', { html: bulb(false, 72) }), h('h1', 'Немає зв’язку'), h('p.muted', 'Не вдалося зв’язатися із сервером єСвітло.'), h('button.btn', { onclick: () => location.reload() }, 'Спробувати ще раз')));
    return;
  }
  const m = /^#s\/([\w-]+)/.exec(location.hash);
  if (m) { S.share = m[1]; return startShare(); }
  try { S.me = await api('me'); } catch (e) { if (e.status === 401) return renderAuth(); throw e; }
  await start();
}

async function start() {
  await refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 15000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(tickTimers, 1000);
  // тихо синхронізуємо часовий пояс для сповіщень
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz && S.me && tz !== S.me.tz) api('me', { method: 'PATCH', body: { tz } }).catch(() => {});
}

export async function refresh({ force = false } = {}) {
  try {
    if (S.share) {
      const d = await api(`share/${S.share}`);
      S.skew = d.now - Date.now();
      S.houses = [d.house];
      S.hist.set(d.house.id, { data: d.history, at: Date.now(), days: 30 });
    } else {
      const d = await api('houses');
      S.skew = d.now - Date.now();
      S.houses = d.houses;
      if (!S.houses.some((x) => x.id === S.selected)) S.selected = S.houses[0]?.id || null;
      const hs = current();
      if (hs) {
        const c = S.hist.get(hs.id);
        const changed = c && (c.state !== hs.state || c.since !== hs.stateSince);
        if (force || !c || changed || c.days < S.range || Date.now() - c.at > 5 * 60e3) await loadHistory(hs);
      }
    }
    render();
  } catch (e) {
    if (e.status === 401 && !S.share) { S.me = null; return renderAuth(); }
    if (e.status === 404 && S.share) return renderShareGone();
    if (!S.houses.length) toast(e.message, 'err');
  }
}

async function loadHistory(house) {
  const days = Math.max(S.range, 7);
  const data = await api(`houses/${house.id}/history?days=${days + 1}&samples=1`);
  S.hist.set(house.id, { data, at: Date.now(), days, state: house.state, since: house.stateSince });
}

const current = () => S.houses.find((x) => x.id === S.selected) || S.houses[0] || null;

function tickTimers() {
  const t = now();
  for (const el of document.querySelectorAll('[data-since]')) el.textContent = fmtDur(t - Number(el.dataset.since));
}

// ───────────── вхід ─────────────
function renderAuth(mode = 'login') {
  const canSignup = S.config.signup;
  const login = h('input', { name: 'login', autocomplete: 'username', placeholder: 'Логін', required: true, autocapitalize: 'none', spellcheck: false, minLength: 3, maxLength: 40 });
  const pass = h('input', { name: 'password', type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', placeholder: mode === 'login' ? 'Пароль' : 'Пароль (щонайменше 6 символів)', required: true, minLength: 6 });
  const err = h('p.form-err', { hidden: true });
  const btn = h('button.btn.big', { type: 'submit' }, mode === 'login' ? 'Увійти' : 'Створити акаунт');
  const form = h('form.auth-form', {
    onsubmit: async (e) => {
      e.preventDefault();
      btn.disabled = true; err.hidden = true;
      try {
        await api(`auth/${mode === 'login' ? 'login' : 'register'}`, { method: 'POST', body: { login: login.value, password: pass.value, tz: Intl.DateTimeFormat().resolvedOptions().timeZone } });
        S.me = await api('me');
        await start();
      } catch (ex) { err.textContent = ex.message; err.hidden = false; btn.disabled = false; }
    },
  }, login, pass, err, btn);
  $app.replaceChildren(h('main.auth',
    h('div.auth-hero', h('div.auth-bulb', { html: bulb(true, 112) }), h('h1', 'єСвітло'),
      h('p', 'Стежить за вашою зарядною станцією і миттєво повідомляє, коли світло зникає та з’являється.')),
    form,
    canSignup || mode === 'register'
      ? h('button.link', { onclick: () => renderAuth(mode === 'login' ? 'register' : 'login') }, mode === 'login' ? 'Уперше тут? Створити акаунт' : 'Уже маю акаунт — увійти')
      : null,
    h('ul.auth-points',
      h('li', h('b', 'EcoFlow, Anker SOLIX, Deye, Victron, Jackery'), ' та будь-що через Home Assistant чи розумну розетку'),
      h('li', h('b', 'Сповіщення'), ' на телефон і в Telegram — у ту саму хвилину'),
      h('li', h('b', 'Статистика'), ': скільки годин без світла, коли саме й як часто')),
  ));
  login.focus();
}

// ───────────── головний екран ─────────────
function render() {
  hideTip();
  if (S.share) return renderShare();
  const house = current();
  const top = h('header.top',
    h('div.brand', h('span.brand-bulb', { html: bulb(house ? house.state === 'on' : true, 26) }), 'єСвітло'),
    h('div.top-actions',
      h('button.icon-btn', { 'aria-label': 'Додати станцію', title: 'Додати станцію', html: ICONS.plus, onclick: () => openAddStation(ctx()) }),
      h('button.icon-btn', { 'aria-label': 'Налаштування', title: 'Налаштування', html: ICONS.gear, onclick: () => openSettings(ctx()) })));

  if (!S.houses.length) {
    $app.replaceChildren(top, h('main.empty',
      h('div', { html: bulb(false, 96) }),
      h('h1', 'Додаймо першу станцію'),
      h('p.muted', 'Підключіть зарядну станцію чи інвертор — і єСвітло почне стежити, чи є вдома світло.'),
      h('button.btn.big', { onclick: () => openAddStation(ctx()) }, 'Додати станцію'),
      h('button.link', { onclick: () => openAddStation(ctx(), { provider: 'demo' }) }, 'Немає станції під рукою? Спробувати демо')));
    return;
  }

  const tabs = S.houses.length > 1 ? h('nav.houses', { 'aria-label': 'Будинки' }, S.houses.map((x) => h(`button.house-tab${x.id === house.id ? '.active' : ''}`, {
    'aria-pressed': String(x.id === house.id),
    onclick: () => { S.selected = x.id; localStorage.setItem('ysv.house', x.id); render(); refresh(); },
  }, h(`i.dot.${x.state}`), h('span', `${x.icon} ${x.name}`), h('small', x.state === 'on' ? 'є' : x.state === 'off' ? 'немає' : '?')))) : null;

  $app.replaceChildren(top, h('main', tabs, houseView(house, { owner: true })));
  pushPrompt();
}

function hero(house) {
  const t = now();
  const st = house.state;
  const since = house.stateSince;
  const sub = st === 'unknown'
    ? (house.stations.length ? 'Чекаю перших даних від станції…' : 'У цьому будинку ще немає станцій')
    : [h('span.hero-dur', { 'data-since': since }, fmtDur(t - since)), ` · ${st === 'on' ? 'увімкнули' : 'вимкнули'} ${fmtWhen(since, t)}`];
  return h(`section.hero.${st}`,
    h('div.hero-bulb', { html: bulb(st === 'on', 104) }),
    h('div.hero-text',
      h('p.hero-house', `${house.icon} ${house.name}`),
      h('h1', STATE_TEXT[st]),
      h('p.hero-sub', sub),
      house.stale && st !== 'unknown' ? h('p.hero-stale', { html: ICONS.wifiOff }, h('span', 'Станція зараз не на зв’язку — показую останній відомий стан')) : null));
}

function stationCard(s, owner) {
  const bits = [];
  if (s.inW != null) bits.push(h('span', { title: 'Вхід' }, h('i.ic', { html: ICONS.plug }), `${Math.round(s.inW)} Вт`));
  if (s.outW != null) bits.push(h('span', { title: 'Вихід' }, h('i.ic', { html: ICONS.out }), `${Math.round(s.outW)} Вт`));
  if (s.remainMin) bits.push(h('span', { title: 'Вистачить на' }, h('i.ic', { html: ICONS.clock }), `≈ ${fmtDur(s.remainMin * 60e3)}`));
  const status = !s.online
    ? h('span.badge.warn', s.error ? 'Помилка підключення' : s.readingAt ? `Не на зв’язку · ${fmtWhen(s.readingAt, now())}` : 'Чекаю даних')
    : s.grid === 'on' ? h('span.badge.on', 'Від мережі') : s.grid === 'off' ? h('span.badge.off', 'Від батареї') : h('span.badge', 'На зв’язку');
  const soc = s.soc == null ? null : Math.round(s.soc);
  return h('article.station',
    h('div.station-head',
      h('div', h('h3', s.name), s.model ? h('p.muted.small', s.model) : null),
      status),
    soc !== null ? h('div.batt', { role: 'meter', 'aria-valuenow': soc, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': 'Заряд батареї' },
      h('div.batt-bar', h(`i${soc <= 20 ? '.low' : ''}${s.grid === 'on' && soc < 100 ? '.charging' : ''}`, { style: { width: `${Math.max(3, soc)}%` } })),
      h('b', `${soc}%`)) : null,
    bits.length ? h('div.station-bits', bits) : null,
    owner && s.error ? h('p.station-err', h('i.ic', { html: ICONS.warn }), s.error) : null,
    owner && s.hookUrl && !s.pingAt ? h('p.station-err.info', 'Ще не було жодного пінгу. Відкрийте меню будинку → станція, щоб побачити посилання.') : null);
}

function houseView(house, { owner }) {
  const t = now();
  const c = S.hist.get(house.id);
  const out = [hero(house)];

  if (house.stations.length) out.push(h('section.stations', house.stations.map((s) => stationCard(s, owner))));
  else if (owner) out.push(h('section.card.cta', h('p', 'У цьому будинку ще немає станцій.'), h('button.btn', { onclick: () => openAddStation(ctx(), { houseId: house.id }) }, 'Додати станцію')));

  if (c?.data) {
    const maxDays = S.share ? 30 : S.range;
    const from = Math.max(addDays(startOfDay(t), -(maxDays - 1)), c.data.from);
    const segs = buildSegments(c.data, c.data.from, t);
    const days = byDay(segs, from, t);
    const today = days[days.length - 1];
    const sumToday = summarize(segs, today.day, t);

    out.push(h('section.card',
      h('div.card-head', h('h2', 'Сьогодні'), h('p.muted', sumToday.outages
        ? `Без світла ${fmtDur(sumToday.offMs)} · ${sumToday.outages} ${plural(sumToday.outages, ['відключення', 'відключення', 'відключень'])}`
        : sumToday.knownMs ? 'Відключень не було' : 'Ще немає даних')),
      dayStrip({ ...today, end: addDays(today.day, 1) }, { now: t, tall: true }), hourAxis(), legend()));

    // заряд батареї за добу
    const samples = c.data.samples || {};
    for (const s of house.stations) {
      const pts = samples[s.id];
      if (!pts || pts.filter((p) => p[1] !== null).length < 2) continue;
      out.push(h('section.card', h('div.card-head', h('h2', 'Заряд батареї'), h('p.muted', `${s.name} · остання доба`)),
        socLine(pts, t - 24 * 3600e3, t, segs.filter((x) => x.to > t - 24 * 3600e3).map((x) => ({ ...x, from: Math.max(x.from, t - 24 * 3600e3) })))));
    }

    const sum = summarize(segs, from, t);
    const ranges = S.share ? null : h('div.seg-ctl', { role: 'group', 'aria-label': 'Період' }, [7, 30, 90].map((d) => h(`button${S.range === d ? '.active' : ''}`, {
      'aria-pressed': String(S.range === d),
      onclick: () => { S.range = d; localStorage.setItem('ysv.range', d); render(); refresh({ force: true }); },
    }, `${d} днів`)));
    const tracked = c.data.trackedSince;
    out.push(h('section.card',
      h('div.card-head', h('h2', 'Статистика'), ranges),
      tracked && tracked > from ? h('p.muted.small', `Спостерігаю з ${fmtWhen(tracked, t)} — що довше, то точніша статистика.`) : null,
      h('div.tiles',
        tile(fmtHours(sum.offMs), 'год', 'Без світла'),
        tile(String(sum.outages), '', plural(sum.outages, ['Відключення', 'Відключення', 'Відключень'])),
        tile(sum.longestMs ? fmtDur(sum.longestMs, { short: true }) : '—', '', 'Найдовше'),
        tile(sum.uptimePct === null ? '—' : String(Math.round(sum.uptimePct)), sum.uptimePct === null ? '' : '%', 'Часу зі світлом')),
      h('h3.sub', 'Години без світла по днях'),
      dayBars(days, t),
      h('h3.sub', days.length > 7 ? 'Останні 7 днів погодинно' : 'Погодинно'),
      weekGrid(days.slice(-7), t), legend(['on', 'off', 'unknown']),
      sum.outages >= 3 ? [h('h3.sub', 'О котрій найчастіше немає світла'), hourHeat(byHour(segs, from, t))] : null));

    const events = [...c.data.events].reverse().slice(0, 12);
    if (events.length) {
      const all = [...(c.data.prior ? [c.data.prior] : []), ...c.data.events];
      out.push(h('section.card', h('div.card-head', h('h2', 'Останні події')),
        h('ul.events', events.map((e) => {
          const i = all.indexOf(e);
          const prev = i > 0 ? all[i - 1] : null;
          return h('li', h(`i.dot.${e.state}`),
            h('div', h('b', e.state === 'on' ? 'Світло з’явилось' : 'Світло зникло'),
              prev ? h('span.muted', e.state === 'on' ? `не було ${fmtDur(e.ts - prev.ts)}` : `було ${fmtDur(e.ts - prev.ts)}`) : null),
            h('time', fmtWhen(e.ts, t)));
        }))));
    }
  } else out.push(h('section.card', h('p.muted', 'Завантажую історію…')));

  if (owner) out.push(h('div.house-actions',
    h('button.btn.ghost', { onclick: () => openHouseMenu(ctx(), house) }, h('i.ic', { html: ICONS.more }), 'Керування'),
    h('button.btn.ghost', { onclick: () => openAddStation(ctx(), { houseId: house.id }) }, h('i.ic', { html: ICONS.plus }), 'Додати станцію')));
  return out;
}

const tile = (value, unit, label) => h('div.tile', h('b', value, unit ? h('small', ` ${unit}`) : null), h('span', label));

// ── м'яке запрошення ввімкнути сповіщення ──
async function pushPrompt() {
  if (localStorage.getItem('ysv.pushAsked') || document.querySelector('.push-prompt')) return;
  const st = await pushState();
  if (st !== 'off' && st !== 'needs-install') return;
  const bar = h('aside.push-prompt',
    h('i.ic', { html: ICONS.bell }),
    h('div', h('b', 'Сповіщення про світло'), st === 'needs-install' ? h('span', 'На iPhone спершу додайте єСвітло на Початковий екран.') : null),
    st === 'needs-install'
      ? h('button.btn.small', { onclick: () => openSettings(ctx()) }, 'Як?')
      : busyBtn('btn.small', 'Увімкнути', async () => { await enablePush(S.config.vapidKey); toast('Сповіщення ввімкнено'); localStorage.setItem('ysv.pushAsked', '1'); bar.remove(); }),
    h('button.icon-btn', { 'aria-label': 'Не зараз', html: ICONS.close, onclick: () => { localStorage.setItem('ysv.pushAsked', '1'); bar.remove(); } }));
  document.querySelector('main')?.prepend(bar);
}

// ───────────── перегляд за посиланням ─────────────
async function startShare() {
  await refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 20000);
  setInterval(tickTimers, 1000);
}

function renderShare() {
  const house = S.houses[0];
  const subBtn = h('div.share-sub');
  pushState().then((st) => {
    if (st === 'on') subBtn.append(h('p.muted.small', '🔔 Сповіщення для цього будинку ввімкнено на цьому пристрої.'));
    else if (st === 'off') subBtn.append(busyBtn('btn', 'Сповіщати мене про світло', async (b) => { await enablePush(S.config.vapidKey, `share/${S.share}/subscribe`); toast('Сповіщення ввімкнено'); b.replaceWith(h('p.muted.small', '🔔 Сповіщення ввімкнено.')); }));
    else if (st === 'needs-install') subBtn.append(h('p.muted.small', 'Щоб отримувати сповіщення на iPhone: Поділитися → «На Початковий екран», потім відкрийте єСвітло з екрана.'));
  });
  $app.replaceChildren(
    h('header.top', h('div.brand', h('span.brand-bulb', { html: bulb(house.state === 'on', 26) }), 'єСвітло'), h('span.muted.small', 'Перегляд за посиланням')),
    h('main', houseView(house, { owner: false }), subBtn));
}

function renderShareGone() {
  $app.replaceChildren(h('div.center', h('div', { html: bulb(false, 72) }), h('h1', 'Посилання більше не діє'), h('p.muted', 'Власник вимкнув спільний доступ до цього будинку.'), h('a.btn', { href: './' }, 'На головну')));
}

/** Те, що потрібно шторкам. */
function ctx() {
  return { S, refresh, render, renderAuth, selectHouse: (id) => { S.selected = id; localStorage.setItem('ysv.house', id); } };
}

boot().catch((e) => { console.error(e); toast(e.message || 'Помилка запуску', 'err'); });
