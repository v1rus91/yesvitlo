// Графіки: смуга доби, тижнева сітка, стовпчики по днях, години доби, лінія заряду.
import { h, fmtTime, fmtDur, fmtDateShort, fmtWeekday, fmtHours, showTip, hideTip, startOfDay, esc } from './ui.js';

const LABEL = { on: 'Світло було', off: 'Світла не було', unknown: 'Немає даних' };
const LABEL_NOW = { on: 'Світло є', off: 'Світла немає', unknown: 'Немає даних' };

/** Підказка слідує за пальцем/курсором; resolve(event) → html або null. */
function hover(el, resolve) {
  const move = (e) => {
    const html = resolve(e);
    if (html) showTip(e.clientX, e.clientY, html); else hideTip();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerdown', move);
  el.addEventListener('pointerleave', hideTip);
  el.addEventListener('pointercancel', hideTip);
  return el;
}

function segTip(s, now) {
  const open = s.fullTo >= now && s.state !== 'unknown';
  const span = `${fmtTime(s.fullFrom)}${startOfDay(s.fullFrom) !== startOfDay(s.fullTo) || open ? '' : ''} – ${open ? 'зараз' : fmtTime(s.fullTo)}`;
  const multi = startOfDay(s.fullFrom) !== startOfDay(open ? now : s.fullTo - 1);
  const range = multi ? `${fmtDateShort(s.fullFrom)} ${fmtTime(s.fullFrom)} – ${open ? 'зараз' : `${fmtDateShort(s.fullTo)} ${fmtTime(s.fullTo)}`}` : span;
  return `<b><i class="dot ${s.state}"></i>${open ? LABEL_NOW[s.state] : LABEL[s.state]}</b><span>${range}</span>${s.state === 'unknown' ? '' : `<span>${fmtDur(s.fullTo - s.fullFrom)}</span>`}`;
}

/** Смуга однієї доби: відрізки «є / немає» від 00:00 до 24:00. */
export function dayStrip(day, { now, tall = false } = {}) {
  const span = day.end - day.day;
  const pct = (t) => ((t - day.day) / span) * 100;
  const strip = h(`div.strip${tall ? '.tall' : ''}`, { role: 'img', 'aria-label': `Доба: без світла ${fmtDur(day.offMs)}` });
  for (const s of day.segs) {
    strip.append(h(`i.seg.${s.state}`, { style: { left: `${pct(s.from)}%`, width: `${pct(s.to) - pct(s.from)}%` } }));
  }
  if (now >= day.day && now < day.end) strip.append(h('i.now', { style: { left: `${pct(now)}%` } }));
  return hover(strip, (e) => {
    const r = strip.getBoundingClientRect();
    const t = day.day + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * span;
    const s = day.segs.find((x) => t >= x.from && t < x.to);
    return s ? segTip(s, now) : `<span>${fmtTime(t)} — ще попереду</span>`;
  });
}

export const hourAxis = () => h('div.axis', ['00', '06', '12', '18', '24'].map((t) => h('span', t)));

export const legend = (items = ['on', 'off']) => h('div.legend', items.map((k) => h('span', h(`i.dot.${k}`), { on: 'Світло є', off: 'Немає світла', unknown: 'Немає даних' }[k])));

/** Сітка останніх днів: рядок на добу. */
export function weekGrid(days, now) {
  const rows = [...days].reverse().map((d) => {
    const today = now >= d.day && now < d.end;
    return h('div.wk-row',
      h('div.wk-day', h('b', today ? 'Сьогодні' : fmtWeekday(d.day)), h('span', fmtDateShort(d.day))),
      dayStrip(d, { now }),
      h('div.wk-sum', d.offMs ? `${fmtHours(d.offMs)} год` : d.onMs ? '—' : ''));
  });
  return h('div.wk', rows, h('div.wk-row.axis-row', h('div'), hourAxis(), h('div')));
}

/** Стовпчики: години без світла за кожен день. */
export function dayBars(days, now) {
  const max = Math.max(4 * 3600e3, ...days.map((d) => d.offMs));
  const top = Math.ceil(max / 3600e3 / 4) * 4; // шкала кратна 4 год
  const every = days.length > 60 ? 14 : days.length > 20 ? 7 : days.length > 10 ? 2 : 1;
  const cols = days.map((d, i) => {
    const known = d.onMs + d.offMs > 0;
    const col = h('div.bar-col', { tabindex: -1 },
      h('div.bar-track', known
        ? h('i.bar', { style: { height: `${Math.max(d.offMs ? 2 : 0, (d.offMs / 3600e3 / top) * 100)}%` } })
        : h('i.bar.none')),
      h('span.bar-x', (days.length - 1 - i) % every === 0 ? fmtDateShort(d.day).replace(/\s.+/, (m) => (days.length > 10 ? '' : m)) : ''));
    return hover(col, () => `<b>${fmtWeekday(d.day)}, ${fmtDateShort(d.day)}</b>${known
      ? `<span><i class="dot off"></i>Без світла ${d.offMs ? fmtDur(d.offMs) : '0 хв'}</span><span><i class="dot on"></i>Зі світлом ${fmtDur(d.onMs)}</span>`
      : '<span>Немає даних</span>'}`);
  });
  return h('div.bars-wrap',
    h('div.bars-y', h('span', `${top} год`), h('span', `${top / 2}`), h('span', '0')),
    h('div.bars', { role: 'img', 'aria-label': 'Години без світла по днях' }, h('i.grid.g0'), h('i.grid.g50'), cols));
}

/** Години доби: як часто о цій порі немає світла. */
export function hourHeat(values) {
  const cells = values.map((v, hour) => hover(
    h('i.heat', { style: v === null ? {} : { '--v': v.toFixed(3) }, class: v === null ? 'none' : '' }),
    () => `<b>${String(hour).padStart(2, '0')}:00 – ${String(hour + 1).padStart(2, '0')}:00</b><span>${v === null ? 'Немає даних' : `Без світла ${Math.round(v * 100)}% часу`}</span>`,
  ));
  return h('div.heat-wrap', h('div.heat-row', { role: 'img', 'aria-label': 'Частка часу без світла за годинами доби' }, cells), hourAxis());
}

/** Лінія заряду батареї за останні години. points: [[ts, soc], …] */
export function socLine(points, from, to, segs) {
  const W = 600, H = 120;
  const x = (t) => ((t - from) / (to - from)) * W;
  const y = (v) => H - 4 - (v / 100) * (H - 12);
  const pts = points.filter((p) => p[1] !== null && p[0] >= from);
  if (pts.length < 2) return h('p.muted.small', 'Графік заряду з’явиться, щойно назбирається трохи даних.');
  // розриваємо лінію там, де даних не було понад 20 хв
  let d = '';
  pts.forEach((p, i) => { d += `${i && p[0] - pts[i - 1][0] < 20 * 60e3 ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`; });
  const shade = segs.filter((s) => s.state === 'off').map((s) => `<rect x="${x(s.from).toFixed(1)}" y="0" width="${Math.max(1, x(s.to) - x(s.from)).toFixed(1)}" height="${H}" class="soc-off"/>`).join('');
  const wrap = h('div.soc', {
    html: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Заряд батареї">
      ${shade}
      <line x1="0" x2="${W}" y1="${y(50)}" y2="${y(50)}" class="soc-grid"/><line x1="0" x2="${W}" y1="${y(100)}" y2="${y(100)}" class="soc-grid"/>
      <path d="${d}" class="soc-path" vector-effect="non-scaling-stroke"/></svg><i class="soc-cursor" hidden></i>
      <span class="soc-y" style="top:${(y(100) / H) * 100}%">100%</span><span class="soc-y" style="top:${(y(50) / H) * 100}%">50%</span>`,
  });
  const cursor = wrap.querySelector('.soc-cursor');
  hover(wrap, (e) => {
    const r = wrap.getBoundingClientRect();
    const t = from + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (to - from);
    let best = pts[0];
    for (const p of pts) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
    cursor.hidden = false;
    cursor.style.left = `${(x(best[0]) / W) * 100}%`;
    cursor.style.top = `${(y(best[1]) / H) * 100}%`;
    return `<b>${Math.round(best[1])}%</b><span>${fmtTime(best[0])}</span>${best[2] != null ? `<span>Вхід ${Math.round(best[2])} Вт · вихід ${Math.round(best[3] ?? 0)} Вт</span>` : ''}`;
  });
  wrap.addEventListener('pointerleave', () => { cursor.hidden = true; });
  return h('div', wrap, h('div.axis', [0, 0.25, 0.5, 0.75, 1].map((f) => h('span', f === 1 ? 'зараз' : fmtTime(from + f * (to - from))))));
}

export { esc };
