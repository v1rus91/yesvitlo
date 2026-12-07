// Чиста математика статистики (без DOM) — тестується в Node.

/** Історія з API → суцільні відрізки [{from, to, state}] від rangeFrom до now.
 *  state: 'on' | 'off' | 'unknown' (до початку спостережень). */
export function buildSegments(hist, rangeFrom = hist.from, now = hist.now) {
  const points = [];
  if (hist.prior) points.push({ ts: rangeFrom, state: hist.prior.state });
  for (const e of hist.events) points.push({ ts: Math.max(e.ts, rangeFrom), state: e.state });
  const segs = [];
  let cursor = rangeFrom;
  if (!points.length || points[0].ts > rangeFrom) {
    const until = points.length ? points[0].ts : now;
    segs.push({ from: rangeFrom, to: until, state: 'unknown' });
    cursor = until;
  }
  points.forEach((p, i) => {
    const to = Math.min(i + 1 < points.length ? points[i + 1].ts : now, now);
    const from = Math.max(p.ts, cursor);
    if (to > from) {
      const last = segs[segs.length - 1];
      if (last && last.state === p.state && last.to === from) last.to = to;
      else segs.push({ from, to, state: p.state });
      cursor = to;
    }
  });
  return segs;
}

/** Обрізати відрізки вікном [from, to). */
export function clip(segs, from, to) {
  const out = [];
  for (const s of segs) {
    const a = Math.max(s.from, from), b = Math.min(s.to, to);
    if (b > a) out.push({ from: a, to: b, state: s.state, fullFrom: s.from, fullTo: s.to });
  }
  return out;
}

const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
const nextDay = (ts) => { const d = new Date(ts); d.setDate(d.getDate() + 1); return d.getTime(); };

/** Підсумки за період. */
export function summarize(segs, from, to) {
  const win = clip(segs, from, to);
  const sum = (state) => win.filter((s) => s.state === state).reduce((a, s) => a + (s.to - s.from), 0);
  const off = sum('off'), on = sum('on');
  // відключення рахуємо за повними відрізками, що зачепили вікно
  const outages = win.filter((s) => s.state === 'off');
  const lengths = outages.map((s) => Math.min(s.fullTo, to) - s.fullFrom);
  const known = on + off;
  return {
    offMs: off, onMs: on, knownMs: known,
    outages: outages.length,
    longestMs: lengths.length ? Math.max(...lengths) : 0,
    avgMs: lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 0,
    uptimePct: known ? (on / known) * 100 : null,
  };
}

/** По днях (місцевий час): [{day, offMs, onMs, unknownMs, segs}] від найстарішого до сьогодні. */
export function byDay(segs, from, to) {
  const days = [];
  for (let d = startOfDay(from); d < to; d = nextDay(d)) {
    const end = nextDay(d);
    const part = clip(segs, Math.max(d, from), Math.min(end, to));
    const sum = (state) => part.filter((s) => s.state === state).reduce((a, s) => a + (s.to - s.from), 0);
    days.push({ day: d, end, offMs: sum('off'), onMs: sum('on'), unknownMs: sum('unknown'), segs: clip(segs, d, Math.min(end, to)) });
  }
  return days;
}

/** О котрій годині доби найчастіше немає світла: 24 значення — частка часу без світла (0..1) або null. */
export function byHour(segs, from, to) {
  const off = new Array(24).fill(0), known = new Array(24).fill(0);
  for (const s of clip(segs, from, to)) {
    if (s.state === 'unknown') continue;
    let t = s.from;
    while (t < s.to) {
      const d = new Date(t);
      const hour = d.getHours();
      d.setHours(hour + 1, 0, 0, 0);
      const end = Math.min(d.getTime(), s.to);
      known[hour] += end - t;
      if (s.state === 'off') off[hour] += end - t;
      t = end;
    }
  }
  return off.map((v, i) => (known[i] ? v / known[i] : null));
}
