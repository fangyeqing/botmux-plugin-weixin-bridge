import { validateConfig, privateHome, apiToken, saveApiToken } from '../lib/config.js';
import { control } from '../lib/control.js';
export async function getSettings({ config }) {
  const settings = validateConfig(config.get());
  const home = privateHome(config.path);
  let status; try { status = await control(home, 'status'); } catch { status = { connection: 'service_stopped' }; }
  return { config: settings, hasApiToken: !!apiToken(home, settings.apiUrl), status };
}
export async function saveSettings(api, value) {
  try {
    const home = privateHome(api.config.path);
    if (!value || typeof value !== 'object') throw new Error('invalid_settings');
    if (value.action === 'config') {
      const next = validateConfig(value.config);
      if (value.token !== undefined) saveApiToken(home, next.apiUrl, value.token);
      api.config.replace(next);
    } else if (['login', 'verify', 'logout', 'discard'].includes(value.action)) {
      await control(home, value.action, value.action === 'verify' ? { code: value.code } : value.action === 'discard' ? { id: value.id } : {});
    } else throw new Error('unknown_action');
    return { ok: true, ...await getSettings(api) };
  } catch (e) {
    const codes = ['invalid_api_url', 'invalid_bot_id', 'invalid_allowlist', 'unknown_config_field', 'invalid_api_token', 'service_not_running', 'invalid_verify_code', 'invalid_config', 'unknown_action'];
    return { ok: false, error: codes.includes(e.message) ? e.message : 'settings_action_failed' };
  }
}
