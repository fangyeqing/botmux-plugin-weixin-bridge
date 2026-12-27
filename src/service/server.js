import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store, writePrivate, secureDir, initialState } from '../lib/store.js';
import { readConfig, DEFAULT_PORT } from '../lib/config.js';
import { WeixinClient } from '../lib/weixin.js';
import { BotmuxClient } from '../lib/botmux.js';
import { Bridge } from '../lib/bridge.js';
import { Login } from '../lib/login.js';
export async function createApp({ home, configPath, port = DEFAULT_PORT, weixin = new WeixinClient(), botmux = new BotmuxClient(home) }) {
  secureDir(home);
  const store = new Store(home);
  const bridge = new Bridge({ store, config: () => readConfig(configPath), weixin, botmux });
  const login = new Login({ home, store, weixin, bridge });
  const token = randomBytes(32).toString('hex');
  let serial = Promise.resolve();
  const server = createServer(async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(body)); };
    const path = req.url;
    if (path === '/health' && req.method === 'GET') { reply(200, { ok: true, plugin: 'weixin-bridge' }); return; }
    const actual = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${token}`);
    if (req.headers.origin || actual.length !== expected.length || !timingSafeEqual(actual, expected)) { reply(401, { error: 'unauthorized' }); return; }
    if (path === '/control/status' && req.method === 'GET') { reply(200, { ...bridge.status(), login: login.view() }); return; }
    const actions = ['login', 'verify', 'logout', 'discard'];
    const action = path?.startsWith('/control/') ? path.slice(9) : '';
    if (req.method !== 'POST' || !actions.includes(action)) { reply(404, { error: 'not_found' }); return; }
    try {
      let raw = ''; for await (const part of req) { raw += part; if (Buffer.byteLength(raw) > 16384) throw new Error('body_too_large'); }
      const value = JSON.parse(raw || '{}');
      // Lifecycle operations and QR creation are serialized; concurrent clicks
      // cannot swap accounts or issue multiple active login flows.
      const task = serial.then(async () => {
        if (action === 'login') return login.start();
        if (action === 'verify') return login.verify(value.code);
        if (action === 'discard') { bridge.discard(value.id); return { ok: true }; }
        if (action === 'logout') {
          await login.cancel(); await bridge.stop();
          try { bridge.clearPendingImages(); }
          finally {
            store.update(s => { Object.assign(s, initialState()); });
            bridge.start();
          }
          return { ok: true };
        }
      });
      serial = task.catch(() => {});
      const result = await task; reply(200, result);
    } catch (e) {
      const known = ['job_busy', 'job_not_blocked', 'invalid_verify_code', 'body_too_large'];
      reply(400, { error: known.includes(e.message) ? e.message : 'control_failed' });
    }
  });
  server.requestTimeout = 25000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const actualPort = server.address().port;
  writePrivate(join(home, 'control.json'), { port: actualPort, token });
  bridge.start();
  return { server, store, bridge, login, port: actualPort, async close() { await login.cancel(); await bridge.stop(); await serial; await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); } };
}
function lock(home) {
  const path = join(home, 'service.lock');
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let pid; try { pid = Number(readFileSync(join(path, 'pid'), 'utf8')); } catch { throw new Error('service_lock_busy'); }
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('service_lock_invalid');
    try { process.kill(pid, 0); throw new Error('service_already_running'); }
    catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
    rmSync(path, { recursive: true }); mkdirSync(path, { mode: 0o700 });
  }
  writeFileSync(join(path, 'pid'), String(process.pid), { mode: 0o600 });
  return () => rmSync(path, { recursive: true });
}
export async function main() {
  const pluginHome = process.env.BOTMUX_PLUGIN_HOME;
  if (!pluginHome) throw new Error('missing_plugin_home');
  const home = join(pluginHome, 'private');
  secureDir(home);
  const release = lock(home);
  try {
    const app = await createApp({ home, configPath: join(pluginHome, 'config.json'), port: Number(process.env.PORT ?? DEFAULT_PORT) });
    console.log(`weixin-bridge listening on 127.0.0.1:${app.port}`);
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await app.close(); release(); process.exit(0); };
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
  } catch (e) { release(); throw e; }
}
// Bundled runtime entrypoints and source imports are both supported.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => { console.error('weixin-bridge startup_failed'); process.exitCode = 1; });
