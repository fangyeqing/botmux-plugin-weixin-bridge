import { readPrivate } from './store.js';
import { requestJson } from './http.js';
import { join } from 'node:path';
export async function control(home, action, value) {
  const info = readPrivate(join(home, 'control.json'), null);
  if (!info || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535 || typeof info.token !== 'string' || !/^[a-f0-9]{64}$/.test(info.token)) throw new Error('service_not_running');
  try {
    return await requestJson(`http://127.0.0.1:${info.port}/control/${action}`, { method: value === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' }, ...(value === undefined ? {} : { body: JSON.stringify(value) }), timeoutMs: action === 'login' || action === 'logout' ? 20000 : 2500 });
  } catch (e) { throw new Error(e.code ?? 'service_unavailable'); }
}
