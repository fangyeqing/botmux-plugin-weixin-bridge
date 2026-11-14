import { DEFAULT_PORT } from '../lib/config.js';
export default {
  mode: 'manual', port: DEFAULT_PORT,
  pm2: { script: './service/server.js', env: { PORT: String(DEFAULT_PORT) }, autorestart: true, killTimeoutMs: 10000 },
  urls() { return { healthUrl: `http://127.0.0.1:${DEFAULT_PORT}/health` }; },
};
