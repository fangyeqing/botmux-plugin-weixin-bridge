import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, symlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/lib/store.js';
import { Bridge, splitText } from '../src/lib/bridge.js';
import { parseWireJson, RequestError } from '../src/lib/http.js';
import { validateConfig } from '../src/lib/config.js';
const account = { id: 'bot@im.bot', owner: 'owner@im.wechat', token: 'secret-weixin-token', baseUrl: 'https://ilinkai.weixin.qq.com' };
const message = (id, peerId = account.owner, text = 'hello') => ({ message_id: String(id), from_user_id: peerId, to_user_id: account.id, message_type: 1, message_state: 2, context_token: 'secret-context-token', item_list: [{ type: 1, text_item: { text } }] });
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'weixin-bridge-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home); store.update(s => { s.account = account; });
  const config = { apiUrl: 'http://127.0.0.1:7891', botId: 'local-test', allowFrom: ['second@im.wechat'] };
  const sent = [], requests = [];
  const botmux = { async trigger(route, request) { requests.push(structuredClone(request)); return { sessionId: `session-${request.target.sessionId ?? requests.length}`, triggerId: `trigger-${requests.length}` }; }, async result() { return { state: 'completed', output: { content: '你好，微信' } }; } };
  const weixin = { async send(a, payload) { sent.push(payload); return { ret: 0 }; } };
  const bridge = new Bridge({ store, config: () => config, botmux, weixin });
  return { home, store, config, botmux, weixin, bridge, sent, requests };
}
const signal = new AbortController().signal;
async function complete(f, id) { await f.bridge.step(id, signal); await f.bridge.step(id, signal); await f.bridge.step(id, signal); }
test('lossless wire IDs remain distinct and text is never modified', () => {
  const raw = '{"msgs":[{"message_id":18446744073709551614},{"message_id":18446744073709551615}],"text":"\\\"message_id\\\":123"}';
  const value = parseWireJson(raw);
  assert.equal(value.msgs[0].message_id, '18446744073709551614'); assert.equal(value.msgs[1].message_id, '18446744073709551615');
  assert.equal(value.text, '"message_id":123');
});
test('owner only by default, explicit allowlisting, no groups or bot echo', t => {
  const f = fixture(t);
  f.bridge.ingest({ msgs: [message('1'), message('2', 'untrusted'), { ...message('3'), group_id: 'group' }, { ...message('4'), message_type: 2 }, message('5', 'second@im.wechat')], get_updates_buf: 'cursor' });
  assert.equal(f.store.state.jobs.length, 2); assert.equal(f.store.state.counters.denied, 1); assert.equal(f.store.state.counters.unsupported, 2);
  assert.equal(f.store.state.cursor, 'cursor');
});
test('inbound dedup and cursor commit survive reload; two large IDs do not collapse', t => {
  const f = fixture(t), msgs = [message('18446744073709551614'), message('18446744073709551615')];
  f.bridge.ingest({ msgs, get_updates_buf: 'cursor-A' });
  const restored = new Store(f.home); f.bridge.store = restored;
  f.bridge.ingest({ msgs, get_updates_buf: 'cursor-B' });
  assert.equal(restored.state.jobs.length, 2); assert.equal(restored.state.cursor, 'cursor-B'); assert.equal(restored.state.counters.deduplicated, 2);
  assert.equal(statSync(join(f.home, 'state.json')).mode & 0o777, 0o600);
});
test('atomic inbox backpressure does not advance the cursor or lose existing records', t => {
  const f = fixture(t);
  f.store.update(s => { s.cursor = 'old'; s.jobs = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), status: 'queued' })); });
  assert.throws(() => f.bridge.ingest({ msgs: [message('new')], get_updates_buf: 'new' }), /inbox_full/);
  assert.equal(f.store.state.cursor, 'old'); assert.equal(new Store(f.home).state.jobs.length, 1000);
});
test('roundtrip, followup session mapping, sender isolation and credential minimization', async t => {
  const f = fixture(t); f.bridge.ingest({ msgs: [message('1')] }); const id = f.store.state.jobs[0].id;
  await complete(f, id); assert.equal(f.store.state.jobs[0].status, 'done');
  assert.equal(f.sent[0].context_token, 'secret-context-token'); assert.equal(f.sent[0].item_list[0].text_item.text, '你好，微信');
  assert.equal(JSON.stringify(f.requests).includes('secret-context-token'), false); assert.equal(JSON.stringify(f.requests).includes('secret-weixin-token'), false);
  f.bridge.ingest({ msgs: [message('2'), message('3', 'second@im.wechat')] });
  await complete(f, f.store.state.jobs[1].id); await complete(f, f.store.state.jobs[2].id);
  assert.equal(f.requests[1].target.sessionId, 'session-1'); assert.ok(f.requests[1].options.turnIdempotencyKey);
  assert.equal(f.requests[2].target.sessionId, undefined); assert.ok(f.requests[2].options.idempotencyKey);
  assert.equal(f.store.state.jobs[0].request, undefined); assert.equal(f.store.state.jobs[0].contextToken, undefined);
  const visible = JSON.stringify(f.bridge.status()); assert.equal(visible.includes('secret'), false); assert.equal(visible.includes('hello'), false);
});
test('crash after trigger acceptance retries the same immutable request and key', async t => {
  const f = fixture(t); f.bridge.ingest({ msgs: [message('1')] }); const id = f.store.state.jobs[0].id;
  let original;
  f.botmux.trigger = async (_, request) => { original = structuredClone(request); throw new RequestError('network_error'); };
  await f.bridge.step(id, signal); assert.equal(f.store.state.jobs[0].status, 'dispatching');
  f.config.botId = 'changed-bot'; f.config.apiUrl = 'https://changed.example';
  f.bridge.store = new Store(f.home);
  f.botmux.trigger = async (route, request) => { assert.deepEqual(request, original); assert.equal(route.botId, 'local-test'); return { sessionId: 'original', triggerId: 'same-trigger' }; };
  await f.bridge.step(id, signal); assert.equal(f.bridge.store.state.jobs[0].sessionId, 'original');
});
test('running task resumes by polling without re-triggering', async t => {
  const f = fixture(t); f.bridge.ingest({ msgs: [message('1')] }); const id = f.store.state.jobs[0].id;
  await f.bridge.step(id, signal); f.bridge.store = new Store(f.home);
  await f.bridge.step(id, signal); await f.bridge.step(id, signal);
  assert.equal(f.requests.length, 1); assert.equal(f.sent.length, 1); assert.equal(f.bridge.store.state.jobs[0].status, 'done');
});
test('uncertain task results block instead of re-executing; reviewed discard releases record', async t => {
  const f = fixture(t); f.bridge.ingest({ msgs: [message('1')] }); const id = f.store.state.jobs[0].id;
  f.botmux.result = async () => ({ state: 'failed', errorCode: 'no_output' });
  await f.bridge.step(id, signal); await f.bridge.step(id, signal); await f.bridge.step(id, signal);
  assert.equal(f.store.state.jobs[0].status, 'blocked'); assert.equal(f.requests.length, 1); assert.equal(f.sent.length, 0);
  f.bridge.discard(id); assert.equal(f.store.state.jobs[0].status, 'discarded');
});
test('lost outbound acknowledgement and sending crash never automatically resend', async t => {
  const f = fixture(t); f.bridge.ingest({ msgs: [message('1')] }); const id = f.store.state.jobs[0].id;
  f.weixin.send = async (_, payload) => { f.sent.push(payload); throw new RequestError('network_error'); };
  await complete(f, id); await f.bridge.step(id, signal);
  assert.equal(f.sent.length, 1); assert.equal(f.store.state.jobs[0].error, 'delivery_unknown');
  f.store.update(s => { s.jobs[0].status = 'sending'; });
  const recovered = new Store(f.home); assert.equal(recovered.state.jobs[0].status, 'blocked');
});
test('removed sender cannot continue executing or receiving output', async t => {
  const f = fixture(t); f.bridge.ingest({ msgs: [message('1', 'second@im.wechat')] });
  f.config.allowFrom = []; await f.bridge.step(f.store.state.jobs[0].id, signal);
  assert.equal(f.requests.length, 0); assert.equal(f.store.state.jobs[0].error, 'sender_removed');
});
test('splitting preserves Unicode and stays within the byte limit', () => {
  const text = '中文🙂'.repeat(1500); const chunks = splitText(text);
  assert.equal(chunks.join(''), text); assert.ok(chunks.every(c => Buffer.byteLength(c) <= 3000));
});
test('config rejects token URLs, unsafe hosts and unknown fields', () => {
  for (const apiUrl of ['http://remote.example', 'http://127.0.0.1:7891?t=secret', 'https://user:password@example.com', 'https://example.com/api']) assert.throws(() => validateConfig({ apiUrl }));
  assert.throws(() => validateConfig({ token: 'secret' })); assert.throws(() => validateConfig({ allowFrom: [''] }));
});
test('corrupt/symlinked private state fails closed instead of starting a fresh inbox', t => {
  const home = mkdtempSync(join(tmpdir(), 'weixin-invalid-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'real'), '{}', { mode: 0o600 }); symlinkSync(join(home, 'real'), join(home, 'state.json'));
  assert.throws(() => new Store(home), /private_state_unreadable/);
});
test('worker FIFO blocks later turns for a sender while other senders can progress', async t => {
  const f = fixture(t);
  f.weixin.updates = async (_, cursor, signal) => { await new Promise(r => { if (signal.aborted) r(); else signal.addEventListener('abort', r, { once: true }); }); return { msgs: [], get_updates_buf: cursor }; };
  f.bridge.ingest({ msgs: [message('1'), message('2'), message('3', 'second@im.wechat')] });
  f.store.update(s => { s.jobs[0].status = 'blocked'; s.jobs[0].error = 'result_unknown'; });
  f.bridge.start();
  await new Promise(r => setTimeout(r, 1800));
  await f.bridge.stop();
  assert.equal(f.requests.length, 1); assert.ok(f.requests[0].instruction.includes('hello'));
  assert.equal(f.store.state.jobs[1].status, 'queued'); assert.equal(f.store.state.jobs[2].status, 'done');
});
test('QR image writes reject symlinks and secret reader rejects loose permissions', async t => {
  const { writePrivateBytes, readSecret } = await import('../src/lib/store.js');
  const home = mkdtempSync(join(tmpdir(), 'weixin-private-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'target'), 'unmodified', { mode: 0o600 }); symlinkSync(join(home, 'target'), join(home, 'login.png'));
  assert.throws(() => writePrivateBytes(join(home, 'login.png'), Buffer.from('sensitive')), /unsafe_private_file/);
  assert.equal(readFileSync(join(home, 'target'), 'utf8'), 'unmodified');
  writeFileSync(join(home, 'loose'), 'secret', { mode: 0o644 }); chmodSync(join(home, 'loose'), 0o644); assert.throws(() => readSecret(join(home, 'loose')), /unsafe_secret_file/);
});
