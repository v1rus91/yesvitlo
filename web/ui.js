// Дрібні помічники інтерфейсу: створення елементів, запити, шторки, підказки, формати.

/** h('div.card', {onclick}, ...діти) → елемент */
export function h(tag, attrs, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') { for (const [p, val] of Object.entries(v)) { if (p.startsWith('--')) el.style.setProperty(p, val); else el.style[p] = val; } }
    else if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  kids.forEach(add);
  return el;
}

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`api/${path}`, {
      method,
      headers: { 'x-requested-with': 'yesvitlo', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError('Немає зв’язку із сервером', 0);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json.error || `Помилка ${res.status}`, res.status);
  return json;
}

// ── формати ──
export const plural = (n, [one, few, many]) => {
  const a = Math.abs(n) % 100, b = a % 10;
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
};

export function fmtDur(ms, { short = false } = {}) {
  const m = Math.max(0, Math.floor(ms / 60e3));
  if (m < 1) return short ? '<1 хв' : 'менше хвилини';
  const d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
  return [d && `${d} д`, hh && `${hh} год`, mm && !d && `${mm} хв`].filter(Boolean).join(' ');
}
export const fmtHours = (ms) => {
  const hrs = ms / 3600e3;
  return hrs >= 10 ? String(Math.round(hrs)) : (Math.round(hrs * 10) / 10).toLocaleString('uk-UA');
};
const tf = new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit' });
const df = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'long' });
const dsf = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'short' });
const wf = new Intl.DateTimeFormat('uk-UA', { weekday: 'short' });
export const fmtTime = (ts) => tf.format(ts);
export const fmtDate = (ts) => df.format(ts);
export const fmtDateShort = (ts) => dsf.format(ts).replace('.', '');
export const fmtWeekday = (ts) => wf.format(ts);
export const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const addDays = (ts, n) => { const d = new Date(ts); d.setDate(d.getDate() + n); return d.getTime(); };
export function fmtWhen(ts, now = Date.now()) {
  const day = startOfDay(ts), today = startOfDay(now);
  if (day === today) return `сьогодні о ${fmtTime(ts)}`;
  if (day === addDays(today, -1)) return `вчора о ${fmtTime(ts)}`;
  return `${fmtDateShort(ts)} о ${fmtTime(ts)}`;
}

// ── сповіщення-тости ──
export function toast(text, kind = '') {
  const el = h(`div.toast${kind ? '.' + kind : ''}`, text);
  document.getElementById('toasts').append(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, kind === 'err' ? 5000 : 2800);
}

// ── шторки (модальні вікна знизу) ──
export function sheet(title, build, { onclose } = {}) {
  const host = document.getElementById('sheets');
  const prevFocus = document.activeElement;
  const body = h('div.sheet-body');
  const titleEl = h('h2', title);
  const close = () => {
    wrap.classList.add('out');
    document.removeEventListener('keydown', onKey);
    setTimeout(() => { wrap.remove(); if (!host.children.length) document.body.classList.remove('locked'); }, 220);
    prevFocus?.focus?.();
    onclose?.();
  };
  const onKey = (e) => { if (e.key === 'Escape' && host.lastElementChild === wrap) close(); };
  const panel = h('div.sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div.sheet-head', titleEl, h('button.icon-btn', { 'aria-label': 'Закрити', onclick: close, html: ICONS.close })),
    body);
  const wrap = h('div.sheet-wrap', { onclick: (e) => { if (e.target === wrap) close(); } }, panel);
  host.append(wrap);
  document.body.classList.add('locked');
  document.addEventListener('keydown', onKey);
  const ctl = { close, body, setTitle: (t) => { titleEl.textContent = t; }, set: (...nodes) => { body.replaceChildren(...nodes.flat().filter(Boolean)); body.scrollTop = 0; } };
  build(ctl);
  requestAnimationFrame(() => wrap.classList.add('in'));
  return ctl;
}

export function confirmSheet(title, text, okLabel, { danger = true } = {}) {
  return new Promise((resolve) => {
    let done = false;
    sheet(title, (s) => {
      s.set(
        h('p.muted', text),
        h('div.row-btns',
          h('button.btn.ghost', { onclick: s.close }, 'Скасувати'),
          h(`button.btn${danger ? '.danger' : ''}`, { onclick: () => { done = true; s.close(); resolve(true); } }, okLabel)),
      );
    }, { onclose: () => { if (!done) resolve(false); } });
  });
}

/** Кнопка, що блокується на час асинхронної дії і показує помилку тостом. */
export function busyBtn(cls, label, action) {
  const btn = h(`button.${cls}`, { type: 'button' }, label);
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true; btn.classList.add('busy');
    try { await action(btn); } catch (e) { toast(e.message || 'Щось пішло не так', 'err'); } finally { btn.disabled = false; btn.classList.remove('busy'); }
  });
  return btn;
}

// ── плаваюча підказка для графіків ──
const tipEl = () => document.getElementById('tip');
export function showTip(x, y, html) {
  const t = tipEl();
  t.innerHTML = html;
  t.hidden = false;
  const r = t.getBoundingClientRect();
  const left = Math.max(8, Math.min(window.innerWidth - r.width - 8, x - r.width / 2));
  const top = y - r.height - 12 < 8 ? y + 18 : y - r.height - 12;
  t.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}
export const hideTip = () => { tipEl().hidden = true; };

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const svg = (d, extra = '') => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${d}</svg>`;
export const ICONS = {
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  more: svg('<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>'),
  bell: svg('<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/>'),
  share: svg('<path d="M12 15V3M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/>'),
  chevron: svg('<path d="M9 6l6 6-6 6"/>'),
  back: svg('<path d="M15 6l-6 6 6 6"/>'),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>'),
  plug: svg('<path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5"/>'),
  bolt: svg('<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>'),
  out: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  warn: svg('<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>'),
  wifiOff: svg('<path d="M2 2l20 20M8.5 16.4a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 5.2-2.7M19 12.9a10 10 0 0 0-2-1.5M2 8.8a15 15 0 0 1 4.2-2.6M22 8.8a15 15 0 0 0-11.3-3.7"/><circle cx="12" cy="20" r="1" fill="currentColor"/>'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
};

/** Лампочка-логотип; lit — горить чи ні. */
export const bulb = (lit, size = 96) => `<svg class="bulb ${lit ? 'lit' : 'dark'}" viewBox="0 0 96 96" width="${size}" height="${size}" aria-hidden="true">
  <g class="rays" stroke-width="4" stroke-linecap="round"><path d="M48 4v9M14 18l6.5 6.5M82 18l-6.5 6.5M4 48h9M83 48h9"/></g>
  <path class="glass" d="M48 20c-14.4 0-26 11.4-26 25.5 0 8.6 4.3 15.2 9.6 20.2 2.5 2.4 3.9 5.6 3.9 9V76h25v-1.3c0-3.4 1.4-6.6 3.9-9C69.700 60.700 74 54.100 74 45.500 74 31.400 62.400 20 48 20z"/>
  <path class="fil" d="M40 76V58l8-9 8 9v18" fill="none" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
  <rect class="base" x="36" y="79" width="24" height="6" rx="3"/><rect class="base" x="40" y="88" width="16" height="5" rx="2.5"/>
</svg>`;
