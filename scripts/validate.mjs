import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
assert.equal(pkg.botmux.id, 'weixin-bridge');
assert.ok(pkg.keywords.includes('botmux-plugin'));
assert.deepEqual(pkg.files, ['dist/']);
const root = mkdtempSync(join(tmpdir(), 'weixin-dist-'));
try {
  cpSync('dist', root, { recursive: true });
  const load = name => import(pathToFileURL(join(root, name)).href);
  const cli = (await load('cli/index.js')).default;
  for (const entry of JSON.parse(readFileSync(join(root, 'cli/commands.json'), 'utf8')).commands) assert.equal(typeof cli[entry.name].run, 'function');
  assert.equal((await load('service/index.js')).default.mode, pkg.botmux.service.mode);
  assert.equal(typeof (await load('service/server.js')).createApp, 'function');
  const settings = await load('server/settings.js');
  assert.equal(typeof settings.getSettings, 'function'); assert.equal(typeof settings.saveSettings, 'function');
  assert.equal(typeof (await load('dashboard/index.js')).default, 'function');
  assert.ok(existsSync(join(root, 'THIRD_PARTY_NOTICES')));
  assert.equal(existsSync(join(root, 'mcp')), false);
} finally { rmSync(root, { recursive: true, force: true }); }
console.log('plugin dist works without project node_modules');
