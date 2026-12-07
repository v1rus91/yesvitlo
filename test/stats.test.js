import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSegments, summarize, byDay, byHour } from '../web/stats.js';

const H = 3600e3;
const t0 = new Date(2026, 10, 10, 0, 0, 0).getTime(); // північ за місцевим часом

test('відрізки: до початку спостережень — «невідомо»', () => {
  const segs = buildSegments({ from: t0, now: t0 + 24 * H, prior: null, events: [{ state: 'on', ts: t0 + 6 * H }, { state: 'off', ts: t0 + 10 * H }, { state: 'on', ts: t0 + 13 * H }] });
  assert.deepEqual(segs.map((s) => [s.state, (s.to - s.from) / H]), [['unknown', 6], ['on', 4], ['off', 3], ['on', 11]]);
});

test('підсумки й розбивка по днях', () => {
  const hist = { from: t0, now: t0 + 48 * H, prior: { state: 'on', ts: t0 - 5 * H }, events: [
    { state: 'off', ts: t0 + 22 * H }, { state: 'on', ts: t0 + 26 * H }, { state: 'off', ts: t0 + 40 * H }, { state: 'on', ts: t0 + 41 * H },
  ] };
  const segs = buildSegments(hist);
  const sum = summarize(segs, t0, t0 + 48 * H);
  assert.equal(sum.offMs, 5 * H);
  assert.equal(sum.outages, 2);
  assert.equal(sum.longestMs, 4 * H);
  assert.equal(Math.round(sum.uptimePct), 90);
  const days = byDay(segs, t0, t0 + 48 * H);
  assert.equal(days.length, 2);
  assert.equal(days[0].offMs, 2 * H); // 22:00–24:00
  assert.equal(days[1].offMs, 3 * H); // 00:00–02:00 і 16:00–17:00
  const hours = byHour(segs, t0, t0 + 48 * H);
  assert.equal(hours[22], 0.5);
  assert.equal(hours[12], 0);
});

test('відключення, що триває зараз', () => {
  const segs = buildSegments({ from: t0, now: t0 + 10 * H, prior: { state: 'on', ts: t0 - H }, events: [{ state: 'off', ts: t0 + 8 * H }] });
  const sum = summarize(segs, t0, t0 + 10 * H);
  assert.equal(sum.offMs, 2 * H);
  assert.equal(sum.outages, 1);
});
