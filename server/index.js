import { createApp } from './app.js';

const app = createApp();
const addr = await app.listen();
console.log(`єСвітло слухає http://${addr.address}:${addr.port}`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await app.close().catch(() => {});
    process.exit(0);
  });
}
