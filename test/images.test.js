import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/lib/store.js';
import { Bridge } from '../src/lib/bridge.js';
import { WeixinClient } from '../src/lib/weixin.js';
import { RequestError } from '../src/lib/http.js';
import { MAX_BYTES, imageFormat } from '../src/lib/cdn.js';
import { imageDir, readReply, replyParts } from '../src/lib/images.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const cipher = createCipheriv('aes-128-ecb', key, null);
const encrypted = Buffer.concat([cipher.update(png), cipher.final()]);
const signal = new AbortController().signal;
const account = { id: 'bot', owner: 'alice', token: 'secret-token', baseUrl: 'https://ilinkai.weixin.qq.com' };
const photo = { type: 2, image_item: { media: { encrypt_query_param: 'secret-ref+/=', aes_key: key.toString('base64') } } };
const caption = { type: 1, text_item: { text: '请标注图片' } };
const msg = (items, peer = 'alice') => ({ message_id: '1', from_user_id: peer, message_type: 1, context_token: 'secret-context', item_list: items });
const marker = '[[weixin-image:reply-1.png]]';

function fixture(t, items = [caption], output = marker) {
  const home = mkdtempSync(join(tmpdir(), 'weixin-image-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  store.update(s => { s.account = account; });
  const config = { apiUrl: 'http://127.0.0.1:7891', botId: 'bot', allowFrom: [] };
  const requests = [], sent = [];
  const botmux = {
    async trigger(_, body) { requests.push(body); return { sessionId: 'session', triggerId: 'turn' }; },
    async result() { return { state: 'completed', output: { content: output } }; },
  };
  const weixin = { async send(_, payload) { sent.push(payload); } };
  const bridge = new Bridge({ store, config: () => config, botmux, weixin });
  bridge.ingest({ msgs: [msg(items)] });
  const id = store.state.jobs[0].id, dir = imageDir(store, id);
  const step = () => bridge.step(id, signal);
  return { home, bridge, config, weixin, requests, sent, step, id, dir, file: join(dir, 'reply-1.png'), job: () => bridge.store.state.jobs[0] };
}

test('image + caption round trip uses iLink media, isolates secrets and resumes after the text acknowledgement', async t => {
  const f = fixture(t, [caption, photo], '已标注\n' + marker);
  const calls = [];
  f.bridge.weixin = new WeixinClient(async (url, opts) => {
    calls.push({ url: new URL(url), opts });
    if (url.includes('/download?')) return new Response(encrypted);
    if (url.endsWith('/getuploadurl')) return Response.json({ upload_param: 'upload+/=' });
    if (url.includes('/upload?')) return new Response(null, { headers: { 'x-encrypted-param': 'download-ref' } });
    return Response.json({ ret: 0 });
  });
  f.bridge.ingest({ msgs: [msg([photo]), msg([photo], 'mallory')] });
  f.bridge.store = new Store(f.home);
  await f.step();
  assert.equal(f.bridge.store.state.counters.denied, 1);
  assert.equal(f.bridge.store.state.counters.deduplicated, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.searchParams.get('encrypted_query_param'), 'secret-ref+/=');
  const input = join(f.dir, 'input-1.png');
  assert.deepEqual(readFileSync(input), png);
  assert.equal(statSync(input).mode & 0o777, 0o600);
  assert.equal(statSync(f.dir).mode & 0o777, 0o700);
  assert.ok(f.requests[0].instruction.includes(input));
  assert.ok(f.requests[0].instruction.includes(caption.text_item.text));
  assert.ok(f.requests[0].instruction.includes(marker));
  const visible = JSON.stringify([f.requests, f.bridge.status()]);
  for (const value of ['secret-', key.toString('base64'), png.toString('base64')]) assert.ok(!visible.includes(value));
  assert.equal(f.job().images, undefined);
  writeFileSync(f.file, png);
  await f.step(); await f.step();
  f.bridge.store = new Store(f.home);
  await f.step();
  assert.equal(f.job().status, 'done');
  assert.equal(existsSync(f.dir), false);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/c2c/download', '/ilink/bot/sendmessage', '/ilink/bot/getuploadurl', '/c2c/upload', '/ilink/bot/sendmessage']);
  for (const index of [0, 3]) {
    assert.equal(calls[index].url.origin, 'https://novac2c.cdn.weixin.qq.com');
    assert.equal(calls[index].opts.redirect, 'error');
    assert.equal(new Headers(calls[index].opts.headers).has('authorization'), false);
  }
  const text = JSON.parse(calls[1].opts.body).msg;
  assert.equal(text.item_list[0].text_item.text, '已标注');
  const upload = JSON.parse(calls[2].opts.body);
  assert.equal(calls[2].opts.headers.Authorization, 'Bearer secret-token');
  assert.equal(upload.to_user_id, 'alice');
  assert.equal(upload.media_type, 1);
  assert.equal(upload.rawsize, png.length);
  assert.equal(upload.rawfilemd5, createHash('md5').update(png).digest('hex'));
  assert.equal(upload.filesize, encrypted.length);
  assert.equal(calls[3].url.searchParams.get('filekey'), upload.filekey);
  assert.equal(calls[3].url.searchParams.get('encrypted_query_param'), 'upload+/=');
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(upload.aeskey, 'hex'), null);
  assert.deepEqual(Buffer.concat([decipher.update(calls[3].opts.body), decipher.final()]), png);
  const reply = JSON.parse(calls[4].opts.body).msg;
  assert.notEqual(reply.client_id, text.client_id);
  assert.equal(reply.context_token, 'secret-context');
  assert.equal(reply.to_user_id, 'alice');
  assert.deepEqual(reply.item_list, [{ type: 2, image_item: {
    media: { encrypt_query_param: 'download-ref', aes_key: Buffer.from(upload.aeskey).toString('base64'), encrypt_type: 1 },
    mid_size: upload.filesize,
  } }]);
});

test('image-only turn, transient upload failure and lost send acknowledgement do not replay delivery', async t => {
  const f = fixture(t, [photo]);
  f.weixin.downloadImage = async () => png;
  let uploads = 0;
  f.weixin.uploadImage = async () => {
    if (++uploads === 1) throw new RequestError('cdn_failed');
    return photo;
  };
  f.weixin.send = async (_, payload) => { f.sent.push(payload); throw new RequestError('network_error'); };
  await f.step();
  writeFileSync(f.file, png);
  await f.step(); await f.step();
  assert.equal(f.job().status, 'ready'); assert.equal(f.sent.length, 0);
  f.bridge.store = new Store(f.home);
  await f.step(); await f.step();
  assert.equal(uploads, 2); assert.equal(f.requests.length, 1); assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].item_list, [photo]);
  assert.equal(f.job().error, 'delivery_unknown');
  f.bridge.discard(f.id);
  assert.equal(existsSync(f.dir), false);
});

test('standalone markers only, bounded fanout, no arbitrary paths, links or oversized files', async t => {
  const f = fixture(t);
  await f.step();
  const parsed = replyParts(`x ${marker}\n${marker}\r\n${marker}\n[[weixin-image:../../state.json]]\n[[weixin-image:reply-2.jpg]]`, f.dir);
  assert.deepEqual(parsed.images, ['reply-1.png', 'reply-2.jpg']);
  assert.ok(parsed.content.includes('x ' + marker)); assert.ok(!parsed.content.includes('state.json'));
  assert.throws(() => readReply(f.dir, '../state.json'), /invalid_image/);
  const outside = join(f.home, 'other.png');
  writeFileSync(outside, png);
  symlinkSync(outside, f.file);
  assert.throws(() => readReply(f.dir, 'reply-1.png'), /invalid_image/);
  linkSync(outside, join(f.dir, 'reply-2.png'));
  assert.throws(() => readReply(f.dir, 'reply-2.png'), /invalid_image/);
  const large = join(f.dir, 'reply-3.png');
  writeFileSync(large, png); truncateSync(large, MAX_BYTES + 1);
  assert.throws(() => readReply(f.dir, 'reply-3.png'), /invalid_image/);
  assert.throws(() => imageFormat(Buffer.from('not an image')), /invalid_image/);
  await f.step(); await f.step();
  assert.match(f.sent[0].item_list[0].text_item.text, /图片发送失败/);
  assert.deepEqual(readFileSync(outside), png);
});

test('remote API never receives local paths or CDN references and never triggers for a photo alone', async t => {
  const f = fixture(t, [photo]);
  f.config.apiUrl = 'https://botmux.example';
  await f.step(); await f.step();
  assert.equal(f.requests.length, 0);
  assert.match(f.sent[0].item_list[0].text_item.text, /仅支持文字/);
  assert.equal(existsSync(f.dir), false);
  const g = fixture(t, [photo, caption], '好的');
  g.config.apiUrl = f.config.apiUrl;
  await g.step();
  assert.ok(g.requests[0].instruction.includes(caption.text_item.text));
  assert.ok(!JSON.stringify(g.requests).includes('secret-'));
  assert.ok(!g.requests[0].instruction.includes(g.home));
});

test('CDN supports both key representations and rejects unrelated hosts before fetch', async () => {
  let calls = 0;
  const client = new WeixinClient(async () => { calls++; return new Response(encrypted); });
  for (const full_url of ['http://novac2c.cdn.weixin.qq.com/a', 'https://cdn.weixin.qq.com.evil.example/', 'https://127.0.0.1/', 'https://u:p@a.cdn.weixin.qq.com/']) {
    await assert.rejects(client.downloadImage({ media: { full_url } }, signal), /invalid_image/);
  }
  assert.equal(calls, 0);
  const media = { full_url: 'https://novac2c.cdn.weixin.qq.com/download' };
  const hex = key.toString('hex');
  assert.deepEqual(await client.downloadImage({ media, aeskey: hex }, signal), png);
  assert.deepEqual(await client.downloadImage({ media: { ...media, aes_key: Buffer.from(hex).toString('base64') } }, signal), png);
  const oversized = new WeixinClient(async () => new Response(Buffer.alloc(MAX_BYTES + 17)));
  await assert.rejects(oversized.downloadImage({ media }, signal), /invalid_image/);
});

test('text request can produce photos only, and login expiry before delivery preserves the next photo', async t => {
  const f = fixture(t, [caption], marker + '\n[[weixin-image:reply-2.png]]');
  let uploads = 0;
  f.weixin.uploadImage = async () => {
    if (++uploads === 2) throw new RequestError('weixin_login_expired', { retryable: false });
    return photo;
  };
  await f.step();
  writeFileSync(f.file, png); writeFileSync(join(f.dir, 'reply-2.png'), png);
  await f.step(); await f.step(); await f.step();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].item_list[0].type, 2);
  assert.equal(f.bridge.store.state.needsLogin, true);
  assert.equal(f.job().status, 'ready');
  f.bridge.store.update(s => { s.needsLogin = false; });
  await f.step();
  assert.equal(f.sent.length, 2); assert.equal(f.sent[1].item_list[0].type, 2);
  assert.notEqual(f.sent[0].client_id, f.sent[1].client_id);
  assert.equal(f.job().status, 'done');
});

test('access revoked during upload prevents delivery, and logout clears pending images', async t => {
  const f = fixture(t);
  f.weixin.uploadImage = async () => {
    f.bridge.store.update(s => { s.account.owner = 'bob'; });
    return photo;
  };
  await f.step(); writeFileSync(f.file, png);
  await f.step(); await f.step();
  assert.equal(f.job().error, 'sender_removed');
  assert.equal(f.sent.length, 0);
  assert.ok(existsSync(f.file));
  f.bridge.clearPendingImages();
  assert.equal(existsSync(f.dir), false);
});

test('excessive or unreadable inputs return a notice without dispatching an incomplete request', async t => {
  for (const items of [Array(5).fill(photo), [photo, caption]]) {
    const f = fixture(t, items);
    let downloads = 0;
    f.weixin.downloadImage = async () => { downloads++; return Buffer.from('invalid'); };
    await f.step(); await f.step();
    assert.equal(downloads, items.length > 4 ? 0 : 1);
    assert.equal(f.requests.length, 0);
    assert.match(f.sent[0].item_list[0].text_item.text, /图片/);
    assert.equal(f.job().status, 'done');
    assert.equal(existsSync(f.dir), false);
  }
});
