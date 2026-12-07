// Демо-станція: імітує відключення за «графіком», щоб спробувати застосунок без заліза.
// Цикл: 4 години зі світлом → 2 години без (швидкість можна змінити).

const CAPACITY_WH = 1024;

export default {
  id: 'demo',
  name: 'Демо-станція',
  brand: 'Спробувати без пристрою',
  pollSec: 20,
  fields: [
    {
      key: 'speed', label: 'Швидкість імітації', type: 'select', default: '60',
      options: [
        { value: '1', label: 'Реальний час (4 год є / 2 год нема)' },
        { value: '60', label: 'Пришвидшено ×60 (4 хв є / 2 хв нема)' },
      ],
    },
  ],
  help: 'Нічого вводити не треба — станція вигадана. Згодиться, щоб подивитись, як працюють сповіщення та статистика.',

  async listDevices() {
    return [{ id: 'demo-1', name: 'Демо-станція 1 кВт·год', model: 'DEMO 1000', online: true }];
  },

  async read({ config, now = Date.now() }, devices) {
    const speed = Number(config.speed) || 60;
    const cycle = 6 * 3600e3;
    const pos = ((now * speed) % cycle) / cycle; // 0..1
    const grid = pos < 4 / 6;
    const load = 180 + Math.round(60 * Math.sin(now / 47000));
    let soc, inW;
    if (grid) {
      // заряджається перші ~1.5 год циклу від рівня, до якого розрядилась
      const t = pos * 6; // годин від початку циклу
      soc = Math.min(100, 100 - (2 * load) / CAPACITY_WH * 100 + t * 45);
      inW = soc < 100 ? load + 450 : load;
    } else {
      const t = (pos - 4 / 6) * 6;
      soc = Math.max(1, 100 - ((t * load) / CAPACITY_WH) * 100);
      inW = 0;
    }
    soc = Math.round(Math.max(1, Math.min(100, soc)));
    const out = new Map();
    for (const d of devices) {
      out.set(d.id, {
        online: true,
        grid,
        soc,
        inW,
        outW: load,
        remainMin: grid ? null : Math.round((soc / 100) * CAPACITY_WH / load * 60),
      });
    }
    return out;
  },
};
