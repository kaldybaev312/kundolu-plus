// Отдельный запуск: npm start
//  * на компьютере → http://localhost:8000 (только для этого компьютера)
//  * на хостинге (Render, Railway, VPS…) PORT задаёт хостинг, и сервер слушает 0.0.0.0 — иначе
//    хостинг не увидит порт («No open ports detected on 0.0.0.0»).
import { createApp } from './src/index.js';

const onHosting = Boolean(process.env.PORT || process.env.RENDER || process.env.RAILWAY_ENVIRONMENT);
const port = Number(process.env.PORT || 8000);
const host = process.env.HOST || (onHosting ? '0.0.0.0' : '127.0.0.1');

const app = createApp();
app.set('trust proxy', 1);
app.listen(port, host, () => {
  const url = process.env.RENDER_EXTERNAL_URL || `http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`;
  console.log(`Э-Күндөлүк ${process.env.npm_package_version || ''} слушает ${host}:${port} → ${url}`);
});
