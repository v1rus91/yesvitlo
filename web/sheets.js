// Шторки: додавання станції, керування будинком, налаштування, сповіщення.
import { h, api, toast, sheet, confirmSheet, busyBtn, ICONS, fmtWhen, plural } from './ui.js';

// ───────────── push ─────────────
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

/** 'on' | 'off' | 'denied' | 'needs-install' | 'unsupported' */
export async function pushState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return isIOS() && !isStandalone() ? 'needs-install' : 'unsupported';
  }
  if (Notification.permission === 'denied') return 'denied';
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return sub && Notification.permission === 'granted' ? 'on' : 'off';
  } catch { return 'unsupported'; }
}

const b64ToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export async function enablePush(vapidKey, endpoint = 'push/subscribe') {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Сповіщення заборонено в налаштуваннях браузера');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(vapidKey) });
  await api(endpoint, { method: 'POST', body: { subscription: sub.toJSON(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone } });
  return sub;
}

async function disablePush() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  await api('push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe();
}

// ───────────── дрібні елементи форм ─────────────
function field(f, value) {
  const id = `f-${f.key}`;
  let input;
  if (f.type === 'select') {
    input = h('select', { id, name: f.key }, f.options.map((o) => h('option', { value: o.value, selected: o.value === (value ?? f.default) }, o.label)));
  } else {
    input = h('input', {
      id, name: f.key, type: f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : f.type === 'email' ? 'email' : f.type === 'url' ? 'url' : 'text',
      placeholder: f.placeholder || '', value: value ?? f.default ?? '', required: !!f.required,
      autocomplete: f.type === 'password' ? 'off' : 'off', autocapitalize: 'none', spellcheck: false,
    });
  }
  return h('label.field', { for: id }, h('span', f.label), input, f.help ? h('small', f.help) : null);
}
const readForm = (form) => Object.fromEntries(new FormData(form).entries());

function toggle(label, checked, onchange, hint) {
  const input = h('input', { type: 'checkbox', checked, role: 'switch', onchange: () => onchange(input.checked, input) });
  return h('label.toggle', h('div', h('span', label), hint ? h('small', hint) : null), input, h('i'));
}

function copyRow(text) {
  return h('div.copy', h('code', text), h('button.icon-btn', {
    'aria-label': 'Скопіювати', html: ICONS.copy,
    onclick: async () => { try { await navigator.clipboard.writeText(text); toast('Скопійовано'); } catch { toast('Не вдалося скопіювати', 'err'); } },
  }));
}

const pingHelp = (url) => [
  h('p', 'Налаштуйте будь-який пристрій, що живиться від розетки ', h('b', 'без безперебійника'), ', відкривати це посилання раз на хвилину:'),
  copyRow(url),
  h('p.muted.small', 'Наприклад, у cron на роутері чи Raspberry Pi:'),
  copyRow(`* * * * * curl -fsS -m 10 "${url}" >/dev/null`),
  h('p.muted.small', 'Якщо пристрій сам знає стан мережі (стоїть за безперебійником), додайте ?grid=1 або ?grid=0, а також за бажання &soc=87&in=350&out=120.'),
];

// ───────────── додавання станції ─────────────
export function openAddStation(ctx, { houseId = null, provider: preselect = null } = {}) {
  sheet('Додати станцію', async (s) => {
    s.set(h('p.muted', 'Завантажую…'));
    let providers, accounts;
    try { [providers, accounts] = await Promise.all([api('providers'), api('accounts')]); } catch (e) { s.set(h('p.form-err', e.message)); return; }

    const stepProviders = () => {
      s.setTitle('Що підключаємо?');
      s.set(
        accounts.length ? [h('h3.sub', 'Уже підключені акаунти'), h('div.list', accounts.map((a) => h('button.list-item', { onclick: () => stepDevices(providers.find((p) => p.id === a.provider), a, null) },
          h('div', h('b', a.label), h('span.muted', `${a.providerName} · додати ще одну станцію`)), h('i.ic', { html: ICONS.chevron })))), h('h3.sub', 'Нове підключення')] : null,
        h('div.list', providers.map((p) => h('button.list-item', { onclick: () => stepCreds(p) },
          h('div', h('b', p.name), h('span.muted', p.brand)), h('i.ic', { html: ICONS.chevron })))),
        h('p.muted.small', 'Немає вашої марки? Будь-яку станцію можна підключити через Home Assistant, розумну розетку Tuya або «Пінг».'));
    };

    const stepCreds = (p) => {
      s.setTitle(p.name);
      const err = h('p.form-err', { hidden: true });
      const form = h('form.form', { onsubmit: (e) => { e.preventDefault(); submit.click(); } },
        h('p.help', p.help),
        p.fields.map((f) => field(f)),
        p.fields.some((f) => f.type === 'password') ? h('p.muted.small', '🔒 Доступи зберігаються на сервері в зашифрованому вигляді й використовуються лише для читання стану станції.') : null,
        err);
      const submit = busyBtn('btn.big', p.fields.length ? 'Підключити' : 'Далі', async () => {
        if (!form.reportValidity()) return;
        err.hidden = true;
        try {
          const r = await api('accounts', { method: 'POST', body: { provider: p.id, config: readForm(form) } });
          stepDevices(p, r.account, r.devices);
        } catch (e) { err.textContent = e.message; err.hidden = false; }
      });
      s.set(h('button.link.back', { onclick: stepProviders }, h('i.ic', { html: ICONS.back }), 'Інший тип'), form, submit);
      form.querySelector('input')?.focus();
    };

    const stepDevices = async (p, account, devices) => {
      s.setTitle('Оберіть станцію');
      if (!devices) {
        s.set(h('p.muted', 'Шукаю станції…'));
        try { devices = await api(`accounts/${account.id}/devices`); } catch (e) { s.set(h('p.form-err', e.message), h('button.btn.ghost', { onclick: stepProviders }, 'Назад')); return; }
      }
      const free = devices.filter((d) => !d.used);
      if (!free.length) {
        s.set(h('p', devices.length ? 'Усі станції цього акаунта вже додано.' : 'У цьому акаунті не знайдено жодного пристрою. Переконайтесь, що станцію додано в застосунок виробника й підключено до Wi-Fi.'),
          h('button.btn.ghost', { onclick: stepProviders }, 'Назад'));
        return;
      }
      const single = free.length === 1;
      const picks = free.map((d, i) => {
        const input = h('input', { type: p.id === 'homeassistant' ? 'radio' : 'checkbox', name: 'dev', value: String(i), checked: single });
        return h('label.pick', input, h('div', h('b', d.name), h('span.muted', [d.model, d.online ? null : 'не на зв’язку'].filter(Boolean).join(' · '))));
      });
      const filter = free.length > 8 ? h('input.filter', { type: 'search', placeholder: 'Пошук…', oninput: () => { const q = filter.value.toLowerCase(); picks.forEach((el) => { el.hidden = !el.textContent.toLowerCase().includes(q); }); } }) : null;

      const houses = ctx.S.houses;
      const houseSel = h('select', { name: 'house' },
        houses.map((x) => h('option', { value: x.id, selected: x.id === (houseId ?? ctx.S.selected) }, `${x.icon} ${x.name}`)),
        h('option', { value: 'new', selected: !houses.length }, '＋ Новий будинок…'));
      const newName = h('input', { placeholder: 'Назва: Дім, Квартира, Батьки…', maxLength: 60, value: houses.length ? '' : 'Дім' });
      const newWrap = h('label.field', { hidden: houses.length > 0 }, h('span', 'Назва будинку'), newName);
      houseSel.addEventListener('change', () => { newWrap.hidden = houseSel.value !== 'new'; if (!newWrap.hidden) newName.focus(); });

      const devForm = p.deviceFields.length ? h('form.form', p.deviceFields.map((f) => field(f))) : null;
      let offlineOutage = false;
      const canOffline = !['heartbeat', 'tuya', 'demo'].includes(p.id);
      const err = h('p.form-err', { hidden: true });

      const save = busyBtn('btn.big', 'Додати', async () => {
        err.hidden = true;
        const chosen = picks.map((el, i) => (el.querySelector('input').checked ? free[i] : null)).filter(Boolean);
        try {
          if (!chosen.length) throw new Error('Оберіть хоча б одну станцію');
          let hid = houseSel.value;
          if (hid === 'new') {
            if (!newName.value.trim()) throw new Error('Дайте будинку назву');
            hid = (await api('houses', { method: 'POST', body: { name: newName.value } })).id;
          }
          for (const d of chosen) {
            await api('stations', { method: 'POST', body: { houseId: Number(hid), accountId: account.id, deviceId: d.id, name: d.name, model: d.model, offlineIsOutage: offlineOutage, settings: devForm ? readForm(devForm) : {} } });
          }
          ctx.selectHouse(Number(hid));
          await ctx.refresh({ force: true });
          if (p.id === 'heartbeat') {
            s.setTitle('Майже готово');
            const st = ctx.S.houses.flatMap((x) => x.stations).find((x) => x.hookUrl && x.accountId === account.id);
            s.set(pingHelp(st?.hookUrl || ''), h('button.btn.big', { onclick: s.close }, 'Готово'));
          } else {
            s.close();
            toast('Станцію додано. Перші дані з’являться за хвилину.');
          }
        } catch (e) { err.textContent = e.message; err.hidden = false; }
      });

      s.set(
        h('div.picks', filter, picks),
        devForm,
        h('label.field', h('span', 'Будинок'), houseSel), newWrap,
        canOffline ? toggle('Станція зникла з мережі = світла немає', false, (v) => { offlineOutage = v; },
          'Увімкніть, якщо роутер НЕ підключено до станції: коли зникає світло, зникає й Wi-Fi, і станція не може повідомити про відключення.') : null,
        err, save);
    };

    const pre = preselect && providers.find((p) => p.id === preselect);
    if (pre) stepCreds(pre); else stepProviders();
  });
}

// ───────────── керування будинком ─────────────
const ICON_CHOICES = ['🏠', '🏡', '🏢', '🏘️', '🌳', '👵', '💼', '🏪', '🏖️', '⚡'];

export function openHouseMenu(ctx, house) {
  sheet(`${house.icon} ${house.name}`, (s) => {
    const draw = () => {
      const hs = ctx.S.houses.find((x) => x.id === house.id);
      if (!hs) return s.close();
      const patch = async (body) => { await api(`houses/${hs.id}`, { method: 'PATCH', body }); await ctx.refresh(); };
      const name = h('input', { value: hs.name, maxLength: 60, 'aria-label': 'Назва будинку' });
      const lowPct = h('select', { 'aria-label': 'Поріг заряду', onchange: () => patch({ notify: { lowPct: Number(lowPct.value) } }).catch((e) => toast(e.message, 'err')) },
        [10, 15, 20, 30, 40, 50].map((v) => h('option', { value: v, selected: v === hs.notify.lowPct }, `${v}%`)));
      const nt = (key, label, hint) => toggle(label, hs.notify[key], (v, input) => patch({ notify: { [key]: v } }).catch((e) => { input.checked = !v; toast(e.message, 'err'); }), hint);
      const shareUrl = hs.shareToken ? `${location.origin}${location.pathname}#s/${hs.shareToken}` : null;

      s.set(
        h('h3.sub', 'Назва та значок'),
        h('div.inline', name, busyBtn('btn', 'Зберегти', async () => { await patch({ name: name.value }); s.setTitle(`${hs.icon} ${name.value}`); toast('Збережено'); })),
        h('div.icons', ICON_CHOICES.map((ic) => h(`button${ic === hs.icon ? '.active' : ''}`, { 'aria-label': `Значок ${ic}`, onclick: async () => { try { await patch({ icon: ic }); draw(); } catch (e) { toast(e.message, 'err'); } } }, ic))),

        h('h3.sub', 'Сповіщення для цього будинку'),
        nt('off', 'Світло зникло'),
        nt('on', 'Світло з’явилось'),
        nt('low', 'Низький заряд під час відключення'),
        h('label.field.row', h('span', 'Попереджати, коли заряд нижче'), lowPct),
        nt('offline', 'Станція не на зв’язку понад 15 хв'),

        h('h3.sub', 'Станції'),
        hs.stations.length ? h('div.list', hs.stations.map((st) => h('button.list-item', { onclick: () => openStation(ctx, hs, st, draw) },
          h('div', h('b', st.name), h('span.muted', [st.model, st.error ? '⚠ помилка' : st.online ? 'на зв’язку' : 'не на зв’язку'].filter(Boolean).join(' · '))), h('i.ic', { html: ICONS.chevron })))) : h('p.muted', 'Станцій ще немає.'),
        h('button.btn.ghost', { onclick: () => { s.close(); openAddStation(ctx, { houseId: hs.id }); } }, h('i.ic', { html: ICONS.plus }), 'Додати станцію'),

        h('h3.sub', 'Поділитися з рідними'),
        toggle('Доступ за посиланням', !!hs.shareToken, async (v, input) => { try { await patch({ share: v }); draw(); } catch (e) { input.checked = !v; toast(e.message, 'err'); } },
          'Будь-хто з посиланням бачить стан світла й статистику та може ввімкнути собі сповіщення. Керувати нічим не зможе.'),
        shareUrl ? [copyRow(shareUrl), navigator.share ? h('button.btn.ghost', { onclick: () => navigator.share({ title: `єСвітло — ${hs.name}`, url: shareUrl }).catch(() => {}) }, h('i.ic', { html: ICONS.share }), 'Надіслати посилання') : null] : null,

        h('h3.sub', 'Небезпечна зона'),
        h('button.btn.ghost.danger-text', {
          onclick: async () => {
            if (!(await confirmSheet('Видалити будинок?', `«${hs.name}» разом з усіма станціями та історією буде видалено назавжди.`, 'Видалити'))) return;
            try { await api(`houses/${hs.id}`, { method: 'DELETE' }); s.close(); await ctx.refresh({ force: true }); toast('Будинок видалено'); } catch (e) { toast(e.message, 'err'); }
          },
        }, h('i.ic', { html: ICONS.trash }), 'Видалити будинок'));
    };
    draw();
  });
}

function openStation(ctx, house, st, redrawParent) {
  sheet(st.name, (s) => {
    const name = h('input', { value: st.name, maxLength: 80, 'aria-label': 'Назва станції' });
    const others = ctx.S.houses.filter((x) => x.id !== house.id);
    const move = others.length ? h('select', { 'aria-label': 'Перенести в інший будинок' }, h('option', { value: '' }, 'Перенести в…'), others.map((x) => h('option', { value: x.id }, `${x.icon} ${x.name}`))) : null;
    move?.addEventListener('change', async () => {
      if (!move.value) return;
      try { await api(`stations/${st.id}`, { method: 'PATCH', body: { houseId: Number(move.value) } }); await ctx.refresh({ force: true }); s.close(); redrawParent(); toast('Станцію перенесено'); } catch (e) { toast(e.message, 'err'); }
    });
    s.set(
      st.error ? h('p.station-err', h('i.ic', { html: ICONS.warn }), st.error) : null,
      h('p.muted.small', [st.model, st.readingAt ? `останні дані ${fmtWhen(st.readingAt)}` : 'даних ще не було'].filter(Boolean).join(' · ')),
      h('div.inline', name, busyBtn('btn', 'Зберегти', async () => { await api(`stations/${st.id}`, { method: 'PATCH', body: { name: name.value } }); await ctx.refresh(); redrawParent(); toast('Збережено'); })),
      st.hookUrl ? [h('h3.sub', 'Посилання для пінгу'), pingHelp(st.hookUrl), h('p.muted.small', st.pingAt ? `Останній пінг: ${fmtWhen(st.pingAt)}` : 'Пінгів ще не було.')] : null,
      ['heartbeat', 'tuya', 'demo'].includes(st.provider) ? null : toggle('Станція зникла з мережі = світла немає', st.offlineIsOutage, async (v, input) => {
        try { await api(`stations/${st.id}`, { method: 'PATCH', body: { offlineIsOutage: v } }); await ctx.refresh(); } catch (e) { input.checked = !v; toast(e.message, 'err'); }
      }, 'Для випадку, коли роутер не підключено до станції і разом зі світлом зникає Wi-Fi.'),
      move ? h('label.field', h('span', 'Будинок'), move) : null,
      h('button.btn.ghost.danger-text', {
        onclick: async () => {
          if (!(await confirmSheet('Видалити станцію?', `«${st.name}» більше не відстежуватиметься. Історія будинку залишиться.`, 'Видалити'))) return;
          try { await api(`stations/${st.id}`, { method: 'DELETE' }); await ctx.refresh({ force: true }); s.close(); redrawParent(); toast('Станцію видалено'); } catch (e) { toast(e.message, 'err'); }
        },
      }, h('i.ic', { html: ICONS.trash }), 'Видалити станцію'));
  });
}

// ───────────── налаштування ─────────────
export function openSettings(ctx) {
  sheet('Налаштування', (s) => {
    const draw = async () => {
      const [state, me, accounts] = await Promise.all([pushState(), api('me'), api('accounts')]);
      ctx.S.me = me;

      const pushBlock = {
        on: [h('p.ok', '🔔 Сповіщення на цьому пристрої ввімкнено.'),
          h('div.row-btns',
            busyBtn('btn.ghost', 'Надіслати пробне', async () => { const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription(); await api('push/test', { method: 'POST', body: { endpoint: sub?.endpoint } }); toast('Надіслано — зараз має прийти'); }),
            busyBtn('btn.ghost', 'Вимкнути', async () => { await disablePush(); draw(); }))],
        off: [h('p.muted', 'Отримуйте сповіщення тієї ж хвилини, коли світло зникає чи з’являється.'),
          busyBtn('btn', 'Увімкнути сповіщення', async () => { await enablePush(ctx.S.config.vapidKey); localStorage.setItem('ysv.pushAsked', '1'); document.querySelector('.push-prompt')?.remove(); toast('Сповіщення ввімкнено'); draw(); })],
        denied: [h('p.muted', 'Сповіщення заборонено в браузері. Дозвольте їх для цього сайту в налаштуваннях браузера (значок 🔒 біля адреси) й оновіть сторінку.')],
        'needs-install': [h('p', 'На iPhone та iPad сповіщення працюють лише у встановленому застосунку:'),
          h('ol.steps', h('li', 'Відкрийте цю сторінку в Safari'), h('li', 'Натисніть «Поділитися» ', h('i.ic', { html: ICONS.share })), h('li', 'Оберіть «На Початковий екран»'), h('li', 'Запустіть єСвітло з екрана й увімкніть сповіщення тут'))],
        unsupported: [h('p.muted', 'Цей браузер не підтримує push-сповіщення. Спробуйте Chrome, Edge, Firefox або Safari — чи підключіть Telegram нижче.')],
      }[state];

      const installed = isStandalone();
      const tgToken = h('input', { placeholder: 'Токен бота: 123456:ABC…', autocomplete: 'off', spellcheck: false });
      const tgChat = h('input', { placeholder: 'Chat ID: 123456789', autocomplete: 'off', inputMode: 'numeric' });
      const tgBlock = me.telegram
        ? [h('p.ok', '✈️ Telegram підключено.'), busyBtn('btn.ghost', 'Відключити Telegram', async () => { await api('me', { method: 'PATCH', body: { telegram: null } }); draw(); })]
        : [h('p.muted.small', 'Створіть бота в @BotFather (/newbot), напишіть йому /start, а свій Chat ID дізнайтесь у @userinfobot. Для групи — додайте бота в групу і вкажіть ID групи.'),
          h('div.form', tgToken, tgChat),
          busyBtn('btn.ghost', 'Підключити Telegram', async () => { await api('me', { method: 'PATCH', body: { telegram: { token: tgToken.value, chatId: tgChat.value } } }); toast('Telegram підключено — перевірте чат'); draw(); })];

      const cur = h('input', { type: 'password', placeholder: 'Поточний пароль', autocomplete: 'current-password' });
      const nw = h('input', { type: 'password', placeholder: 'Новий пароль', autocomplete: 'new-password' });

      s.set(
        h('h3.sub', 'Сповіщення на цьому пристрої'), pushBlock,
        !installed && state !== 'needs-install' ? [h('h3.sub', 'Встановити як застосунок'), h('p.muted.small', 'Android / Chrome: меню ⋮ → «Встановити застосунок» або «Додати на головний екран». Комп’ютер: значок встановлення в адресному рядку. Так єСвітло відкривається одним дотиком, а сповіщення працюють надійніше.')] : null,

        h('h3.sub', 'Telegram'), tgBlock,

        h('h3.sub', 'Підключення'),
        accounts.length ? h('div.list', accounts.map((a) => h('div.list-item.static',
          h('div', h('b', a.label), h('span.muted', `${a.providerName} · ${a.stations} ${plural(a.stations, ['станція', 'станції', 'станцій'])}${a.lastOkAt ? ` · дані ${fmtWhen(a.lastOkAt)}` : ''}`), a.error ? h('span.err-text', a.error) : null),
          h('button.icon-btn', {
            'aria-label': 'Видалити підключення', html: ICONS.trash,
            onclick: async () => {
              if (!(await confirmSheet('Видалити підключення?', `«${a.label}» та всі його станції буде видалено. Історія будинків залишиться.`, 'Видалити'))) return;
              try { await api(`accounts/${a.id}`, { method: 'DELETE' }); await ctx.refresh({ force: true }); draw(); } catch (e) { toast(e.message, 'err'); }
            },
          })))) : h('p.muted', 'Підключень ще немає.'),
        h('button.btn.ghost', { onclick: () => { s.close(); openAddStation(ctx); } }, h('i.ic', { html: ICONS.plus }), 'Додати станцію'),
        h('button.btn.ghost', { onclick: () => { s.close(); addHouse(ctx); } }, h('i.ic', { html: ICONS.plus }), 'Додати будинок'),

        h('h3.sub', `Акаунт · ${me.login}`),
        h('div.form', cur, nw),
        busyBtn('btn.ghost', 'Змінити пароль', async () => { await api('me', { method: 'PATCH', body: { currentPassword: cur.value, password: nw.value } }); cur.value = nw.value = ''; toast('Пароль змінено'); }),
        busyBtn('btn.ghost', 'Вийти', async () => { await disablePush().catch(() => {}); await api('auth/logout', { method: 'POST' }); location.reload(); }),
        h('button.btn.ghost.danger-text', { onclick: () => deleteAccount() }, 'Видалити акаунт'),
        h('p.muted.small.center-text', 'єСвітло'));
    };
    s.set(h('p.muted', 'Завантажую…'));
    draw().catch((e) => s.set(h('p.form-err', e.message)));
  });
}

function addHouse(ctx) {
  sheet('Новий будинок', (s) => {
    const name = h('input', { placeholder: 'Назва: Дім, Квартира, Батьки…', maxLength: 60 });
    s.set(h('label.field', h('span', 'Назва'), name),
      busyBtn('btn.big', 'Створити', async () => {
        const hs = await api('houses', { method: 'POST', body: { name: name.value } });
        ctx.selectHouse(hs.id);
        await ctx.refresh({ force: true });
        s.close();
        openAddStation(ctx, { houseId: hs.id });
      }));
    name.focus();
  });
}

function deleteAccount() {
  sheet('Видалити акаунт', (s) => {
    const pass = h('input', { type: 'password', placeholder: 'Пароль для підтвердження', autocomplete: 'current-password' });
    s.set(h('p.muted', 'Усі будинки, станції, історія та збережені доступи будуть видалені назавжди.'), pass,
      busyBtn('btn.danger', 'Видалити назавжди', async () => { await disablePush().catch(() => {}); await api('me', { method: 'DELETE', body: { password: pass.value } }); location.reload(); }));
  });
}
