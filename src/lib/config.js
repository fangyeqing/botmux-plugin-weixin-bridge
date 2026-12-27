import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { readPrivate, readSecret, writePrivate } from './store.js';
export const DEFAULT_PORT = 9360;
function dashboardPort() {
  try {
    const port = Number(readSecret(join(homedir(), '.botmux', '.dashboard-port')));
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  } catch { /* Unconfigured hosts use Botmux's standard port. */ }
  return 7891;
}
export const DEFAULT_API_URL = `http://127.0.0.1:${dashboardPort()}`;
export function isLocalApi(url) { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname); }
export function validateApiUrl(value) {
  let u; try { u = new URL(value); } catch { throw new Error('invalid_api_url'); }
  const local = isLocalApi(u);
  if (!['https:', 'http:'].includes(u.protocol) || (!local && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw new Error('invalid_api_url');
  return u.origin;
}
export function validateConfig(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_config');
  const allowed = ['apiUrl', 'botId', 'allowFrom'];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('unknown_config_field');
  const botId = value.botId ?? '';
  if (typeof botId !== 'string' || !/^[a-zA-Z0-9._-]{0,100}$/.test(botId)) throw new Error('invalid_bot_id');
  const allowFrom = value.allowFrom ?? [];
  if (!Array.isArray(allowFrom) || allowFrom.length > 200 || allowFrom.some(id => typeof id !== 'string' || !id.trim() || id.length > 200 || /[\s\x00-\x1f]/.test(id))) throw new Error('invalid_allowlist');
  return { apiUrl: validateApiUrl(value.apiUrl ?? DEFAULT_API_URL), botId, allowFrom: [...new Set(allowFrom)] };
}
export function readConfig(path) {
  if (!existsSync(path)) return validateConfig();
  let value; try { value = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('config_unreadable'); }
  return validateConfig(value);
}
export function privateHome(configPath) { return join(dirname(configPath), 'private'); }
export function apiToken(home, url) {
  const explicit = readPrivate(join(home, 'api-auth.json'), null);
  if (explicit && explicit.apiUrl === url) return explicit.token;
  // Only the local default Dashboard receives the host's default credential.
  if (url === DEFAULT_API_URL) {
    try { return readSecret(join(homedir(), '.botmux', '.dashboard-token')); }
    catch (e) { if (e.code !== 'ENOENT') throw new Error('dashboard_token_unreadable'); }
  }
  return '';
}
export function saveApiToken(home, url, token) {
  if (typeof token !== 'string' || token.length > 4096 || /[\s;\x00-\x1f]/.test(token)) throw new Error('invalid_api_token');
  writePrivate(join(home, 'api-auth.json'), { apiUrl: url, token });
}
