// Отдельный запуск: npm start  →  http://localhost:8000
import { createApp } from './src/index.js';

const port = Number(process.env.PORT || 8000);
const host = process.env.HOST || '127.0.0.1';
createApp().listen(port, host, () => console.log(`Э-Күндөлүк: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
