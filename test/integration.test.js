import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/service/server.js';
import { WeixinClient, validateWeixinBase } from '../src/lib/weixin.js';
import { BotmuxClient } from '../src/lib/botmux.js';
import { control } from '../src/lib/control.js';
import { saveApiToken } from '../src/lib/config.js';
import { getSettings, saveSettings } from '../src/server/settings.js';
async function waitUntil(condition) {
  const deadline = Date.now() + 10000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('condition_timeout'); await new Promise(r => setTimeout(r, 20)); }
}
async function listen(server) { await new Promise(r => server.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${server.address().port}`; }
async function close(server) { await new Promise(r => { server.close(r); server.closeAllConnections(); }); }
function configApi(path) { return { path, get() { return JSON.parse(readFileSync(path, 'utf8')); }, replace(v) { writeFileSync(path, JSON.stringify(v), { mode: 0o600 }); } }; }
test('real HTTP protocol: QR pairing → login → receive → trigger → poll → reply, native settings proxy and logout', async t => {
  const root = mkdtempSync(join(tmpdir(), 'weixin-http-')), home = join(root, 'private'), configPath = join(root, 'config.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const requests = [], deliveries = [], triggers = new Map(); let updates = 0;
  const upstream = createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ path: req.url, body, headers: req.headers });
    const reply = value => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/ilink/bot/get_bot_qrcode') {
      assert.equal(req.method, 'POST'); assert.equal(url.searchParams.get('bot_type'), '3'); return reply({ qrcode: 'private-qr-token', qrcode_img_content: 'https://weixin.qq.com/qr/test' });
    }
    if (url.pathname === '/ilink/bot/get_qrcode_status') return reply(url.searchParams.get('verify_code') === '123456' ? { status: 'confirmed', bot_token: 'secret-wx', ilink_bot_id: 'wx-bot', ilink_user_id: 'wx-owner', baseurl: 'https://ilinkai.weixin.qq.com' } : { status: 'need_verifycode' });
    if (url.pathname === '/ilink/bot/getupdates') {
      assert.equal(req.headers.authorization, 'Bearer secret-wx'); assert.equal(body.base_info.bot_agent, 'BotmuxWeixinBridge/0.1.0');
      const msgs = ++updates <= 2 ? [{ message_id: '18446744073709551615', from_user_id: 'wx-owner', to_user_id: 'wx-bot', message_type: 1, message_state: 2, context_token: 'secret-context', item_list: [{ type: 1, text_item: { text: '你好' } }] }] : [];
      return reply({ ret: 0, msgs, get_updates_buf: `cursor-${updates}` });
    }
    if (url.pathname === '/api/trigger') {
      assert.equal(req.headers.cookie, 'botmux_dashboard_token=secret-api'); assert.equal(JSON.stringify(body).includes('secret-context'), false);
      const key = body.options.idempotencyKey ?? body.options.turnIdempotencyKey;
      if (!triggers.has(key)) triggers.set(key, { ok: true, triggerId: `trg-${triggers.size + 1}`, target: { sessionId: 'session-A' } });
      return reply(triggers.get(key));
    }
    if (url.pathname === '/api/sessions/session-A/trigger-result') { assert.equal(url.searchParams.get('triggerId'), 'trg-1'); return reply({ ok: true, state: 'completed', output: { content: '微信回复成功🙂' } }); }
    if (url.pathname === '/ilink/bot/sendmessage') { assert.equal(body.msg.context_token, 'secret-context'); deliveries.push(body.msg); return reply({ ret: 0, message_id: '1234' }); }
    res.writeHead(404); res.end('{}');
  });
  const upstreamUrl = await listen(upstream); t.after(() => close(upstream));
  const routedFetch = (url, options) => { const source = new URL(url); return fetch(upstreamUrl + source.pathname + source.search, options); };
  writeFileSync(configPath, JSON.stringify({ apiUrl: upstreamUrl, botId: 'local-bot', allowFrom: [] }), { mode: 0o600 });
  saveApiToken(home, upstreamUrl, 'secret-api');
  const app = await createApp({ home, configPath, port: 0, weixin: new WeixinClient(routedFetch), botmux: new BotmuxClient(home) }); t.after(() => app.close());
  const api = { config: configApi(configPath) };
  const created = await saveSettings(api, { action: 'login' }); assert.equal(created.ok, true); assert.ok(created.status.login.qrImage.startsWith('data:image/png;base64,'));
  assert.equal(statSync(join(home, 'login.png')).mode & 0o777, 0o600);
  await waitUntil(() => app.login.view().status === 'need_verifycode');
  assert.equal((await saveSettings(api, { action: 'verify', code: '123456' })).ok, true);
  await waitUntil(() => deliveries.length === 1);
  await waitUntil(() => app.store.state.jobs[0].status === 'done');
  assert.equal(triggers.size, 1); assert.equal(deliveries[0].item_list[0].text_item.text, '微信回复成功🙂');
  assert.ok(app.store.state.counters.deduplicated >= 1);
  const visible = JSON.stringify(await getSettings(api)); assert.equal(visible.includes('secret-'), false); assert.equal(visible.includes('private-qr-token'), false);
  const status = await fetch(`http://127.0.0.1:${app.port}/control/status`); assert.equal(status.status, 401);
  const key = JSON.parse(readFileSync(join(home, 'control.json'))).token;
  assert.equal((await fetch(`http://127.0.0.1:${app.port}/control/status`, { headers: { Authorization: `Bearer ${key}`, Origin: 'https://untrusted.example' } })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${app.port}/health`)).status, 200);
  assert.equal((await saveSettings(api, { action: 'logout' })).ok, true);
  assert.equal(app.store.state.account, null); assert.equal(app.store.state.jobs.length, 0); assert.equal(app.store.state.cursor, '');
  assert.equal(JSON.stringify(await control(home, 'status')).includes('secret'), false);
});
test('settings stores credentials privately, preserves them when omitted, rejects unsafe changes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'weixin-settings-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'config.json'); writeFileSync(path, '{}', { mode: 0o600 });
  const api = { config: configApi(path) }, config = { apiUrl: 'https://botmux.example', botId: 'bot', allowFrom: [] };
  const result = await saveSettings(api, { action: 'config', config, token: 'secret-api' });
  assert.equal(result.ok, true); assert.equal(result.hasApiToken, true); assert.equal(JSON.stringify(result).includes('secret-api'), false);
  assert.equal(readFileSync(path, 'utf8').includes('secret-api'), false); assert.equal(statSync(join(root, 'private/api-auth.json')).mode & 0o777, 0o600);
  await saveSettings(api, { action: 'config', config }); assert.equal((await getSettings(api)).hasApiToken, true);
  const invalid = await saveSettings(api, { action: 'config', config: { ...config, apiUrl: 'http://remote.example' } }); assert.equal(invalid.ok, false); assert.equal(api.config.get().apiUrl, config.apiUrl);
});
test('WeChat redirects and credential destinations stay on trusted HTTPS hosts', () => {
  assert.equal(validateWeixinBase('https://ilinkai.weixin.qq.com'), 'https://ilinkai.weixin.qq.com');
  for (const value of ['http://ilinkai.weixin.qq.com', 'https://weixin.qq.com.evil.example', 'https://user:pw@ilinkai.weixin.qq.com', 'https://ilinkai.weixin.qq.com:444', 'https://ilinkai.weixin.qq.com/path']) assert.throws(() => validateWeixinBase(value));
});
