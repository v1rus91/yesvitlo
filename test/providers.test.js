import test from 'node:test';
import assert from 'node:assert/strict';
import { signOpen, gridFromQuotas, ecoflowReading } from '../server/providers/ecoflow.js';
import { parseFrame, decode, triggerFrame } from '../server/providers/anker.js';
import { gridFromState } from '../server/providers/homeassistant.js';
import { deyeReading } from '../server/providers/deye.js';
import { vrmReading } from '../server/providers/victron.js';
import { jackeryReading } from '../server/providers/jackery.js';
import heartbeat from '../server/providers/heartbeat.js';

test('EcoFlow: підпис збігається з прикладом з офіційної документації', () => {
  const sign = signOpen({ 'params.cmdSet': 11, 'params.eps': 0, 'params.id': 24, sn: '123456789' },
    'Fp4SvIprYSDPXtYJidEtUAd1o', 'WIbFEKre0s6sLnh4ei7SPUeYnptHG6V', '345164', '1671171709428');
  assert.equal(sign, '07c13b65e037faf3b153d51613638fa80003c4c38d2407379a7f52851af1473e');
});

test('EcoFlow: мережа за напругою, прапорцем і потужністю', () => {
  // DELTA 2 Max з документації: у розетці, батарея повна, 0 Вт — світло Є
  assert.equal(gridFromQuotas({ 'inv.acInVol': 234338, 'inv.acInFreq': 50, 'inv.inputWatts': 0 }), true);
  assert.equal(gridFromQuotas({ 'inv.acInVol': 0, 'inv.acInFreq': 0, 'inv.inputWatts': 0 }), false);
  assert.equal(gridFromQuotas({ plugInInfoAcInFlag: 0, powGetAcIn: 0 }), false);
  assert.equal(gridFromQuotas({ plugInInfoAcInFlag: 1 }), true);
  assert.equal(gridFromQuotas({ plug_in_info_ac_in_vol: 231 }), true);
  // сонце не вважається мережею
  assert.equal(gridFromQuotas({ 'inv.acInVol': 0, 'mppt.inWatts': 300, 'pd.wattsInSum': 300 }), false);
  assert.equal(gridFromQuotas({ 'pd.wattsInSum': 300 }), null);
  assert.equal(gridFromQuotas({ cmsChgDsgState: 1, powGetAcIn: 0 }), false);
});

test('EcoFlow: покази DELTA 2 під час відключення', () => {
  const r = ecoflowReading({ 'inv.acInVol': 0, 'pd.soc': 64, 'bms_emsStatus.lcdShowSoc': 63, 'pd.wattsOutSum': 120, 'pd.wattsInSum': 0, 'bms_emsStatus.dsgRemainTime': 312 });
  assert.deepEqual(r, { online: true, grid: false, soc: 63, inW: 0, outW: 120, remainMin: 312 });
});

const frame = (type, fieldsHex) => {
  const body = Buffer.from(`ff090000030 10f${type}`.replace(/\s/g, '') + fieldsHex.replace(/\s/g, ''), 'hex');
  const buf = Buffer.concat([body, Buffer.from([0])]);
  buf.writeUInt16LE(buf.length, 2);
  return buf;
};

test('Anker: C1000 Gen 2 — розетка підключена, батарея повна', () => {
  const f = parseFrame(frame('0421', 'a5 06 04 17 00 64 64 00  a6 0a 04 78 00 00 00 00 00 ff ff 64  a7 07 04 01 78 00 01 00 00'));
  assert.equal(f.type, '0421');
  const r = decode('A1763', f);
  assert.equal(r.grid, true);
  assert.equal(r.soc, 100);
  assert.equal(r.outW, 120);
});

test('Anker: C1000 Gen 2 — розетку висмикнули', () => {
  const r = decode('A1763', parseFrame(frame('0421', 'a5 06 04 17 00 50 64 00  a6 0a 04 78 00 00 00 00 00 2d 00 50  a7 07 04 01 78 00 00 00 00')));
  assert.equal(r.grid, false);
  assert.equal(r.soc, 80);
  assert.equal(r.remainMin, 270); // 4.5 год
});

test('Anker: C1000 першого покоління — заряджається / розряджається', () => {
  const chg = decode('A1761', parseFrame(frame('0405', 'a4 03 02 ff ff  a5 03 02 f4 01  a6 03 02 64 00  b0 03 02 64 00  bc 02 01 02  c1 02 01 37')));
  assert.equal(chg.grid, true);
  assert.equal(chg.soc, 55);
  assert.equal(chg.inW, 500);
  const dsg = decode('A1761', parseFrame(frame('0405', 'a4 03 02 23 00  a5 03 02 00 00  a6 03 02 64 00  b0 03 02 64 00  bc 02 01 00  bf 02 01 01  c1 02 01 37')));
  assert.equal(dsg.grid, false);
  assert.equal(dsg.remainMin, 210);
});

test('Anker: команда живих даних має правильну довжину й контрольну суму', () => {
  const b = triggerFrame(300, 1764665497);
  assert.equal(b.length, 31);
  assert.equal(b.subarray(0, 9).toString('hex'), 'ff091f0003000f0057');
  assert.equal(b.readUInt32LE(19), 300);
  assert.equal(b.readUInt32LE(26), 1764665497);
  assert.equal(b.reduce((a, x) => a ^ x, 0), 0);
});

test('Home Assistant: стани сутностей', () => {
  assert.deepEqual(gridFromState('on', 5), { online: true, grid: true });
  assert.deepEqual(gridFromState('off', 5), { online: true, grid: false });
  assert.deepEqual(gridFromState('unavailable', 5), { online: false, grid: null });
  assert.deepEqual(gridFromState('231.4', 5), { online: true, grid: true });
  assert.deepEqual(gridFromState('0', 5), { online: true, grid: false });
});

test('Deye / Victron / Jackery: розбір показів', () => {
  const now = 1_700_000_000_000;
  const dev = (v) => ({ deviceState: 1, collectionTime: now / 1000 - 60, dataList: [{ key: 'GridVoltageL1L2', value: String(v) }, { key: 'SOC', value: '77' }, { key: 'TotalConsumptionPower', value: '640' }] });
  assert.deepEqual(deyeReading(dev(229.5), now), { online: true, grid: true, soc: 77, inW: null, outW: 640 });
  assert.equal(deyeReading(dev(0), now).grid, false);
  assert.equal(deyeReading({ ...dev(0), deviceState: 3 }, now).online, false);

  const rec = (ext) => ({ last_timestamp: now / 1000 - 30, extended: Object.entries(ext).map(([code, rawValue]) => ({ code, rawValue })) });
  assert.equal(vrmReading(rec({ Agl: 2, bs: 80 }), now).grid, false);
  assert.equal(vrmReading(rec({ Agl: 0 }), now).grid, true);
  assert.equal(vrmReading(rec({ S: 9 }), now).grid, false);
  assert.equal(vrmReading({ last_timestamp: now / 1000 - 7200 }, now).online, false);

  assert.equal(jackeryReading({ device: { onlineStatus: 1 }, properties: { acip: 300, rb: 50 } }).grid, true);
  assert.equal(jackeryReading({ device: { onlineStatus: 1 }, properties: { acip: 0, ip: 0, op: 90 } }).grid, false);
  assert.equal(jackeryReading({ device: { onlineStatus: 0 } }).online, false);
});

test('Пінг: свіжий — світло є, старий — немає', async () => {
  const now = 1_700_000_000_000;
  const r = await heartbeat.read({ config: { timeoutMin: '3' }, now }, [
    { id: 'a', pingAt: now - 30e3 }, { id: 'b', pingAt: now - 10 * 60e3 }, { id: 'c', pingAt: null }, { id: 'd', pingAt: now - 5e3, pingData: { grid: '0', soc: '42' } },
  ]);
  assert.equal(r.get('a').grid, true);
  assert.equal(r.get('b').grid, false);
  assert.equal(r.get('c').online, false);
  assert.equal(r.get('d').grid, false);
  assert.equal(r.get('d').soc, 42);
});
