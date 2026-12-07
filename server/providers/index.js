// Реєстр провайдерів. Щоб додати нову марку — створіть файл за зразком сусідніх і допишіть сюди.
//
// Інтерфейс провайдера:
//   id, name, brand, pollSec, help, fields[], deviceFields[]?, accountLabel(config)?
//   listDevices(ctx)        → [{ id, name, model, online }]            (заодно перевіряє доступи)
//   read(ctx, devices)      → Map(deviceId → { online, grid, soc, inW, outW, remainMin })
//                             grid: true — мережа є, false — немає, null — невідомо
//   dispose(runtime)?       → закрити постійні з'єднання
//   ctx = { config, cache (зберігається зашифрованим), runtime (живе в пам'яті), now, log }
import { openApi as ecoflow, appApi as ecoflowApp } from './ecoflow.js';
import anker from './anker.js';
import deye from './deye.js';
import victron from './victron.js';
import jackery from './jackery.js';
import tuya from './tuya.js';
import homeassistant from './homeassistant.js';
import heartbeat from './heartbeat.js';
import demo from './demo.js';

export const providers = new Map(
  [ecoflow, ecoflowApp, anker, deye, victron, jackery, homeassistant, tuya, heartbeat, demo].map((p) => [p.id, p]),
);

/** Опис провайдерів для інтерфейсу (без функцій). */
export function describeProviders(map = providers) {
  return [...map.values()].map((p) => ({
    id: p.id, name: p.name, brand: p.brand || '', help: p.help || '',
    fields: p.fields || [], deviceFields: p.deviceFields || [],
  }));
}
