import { createHash } from 'node:crypto';
import { sleep } from './http.js';
import { isLocalApi } from './config.js';
import { clearImages, downloadInputs, imageDir, imageInstructions, incomingImages, readReply, replyParts } from './images.js';
const digest = value => createHash('sha256').update(value).digest('hex');
const terminal = status => ['done', 'discarded'].includes(status);
export function peerKey(accountId, peerId, route) { return digest(JSON.stringify([accountId, peerId, route.apiUrl, route.botId])); }
export function splitText(text, maxBytes = 3000) {
  const chunks = []; let current = '', size = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > maxBytes) { chunks.push(current); current = ''; size = 0; }
    current += char; size += bytes;
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : ['本轮已完成，没有文字输出。'];
}
export function allowed(state, config, peerId) { return peerId === state.account?.owner || config.allowFrom.includes(peerId); }
export class Bridge {
  constructor({ store, config, weixin, botmux }) {
    Object.assign(this, { store, config, weixin, botmux });
    this.active = new Map(); this.controller = null; this.tasks = [];
  }
  start() {
    if (this.controller) return;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.tasks = [this.pollLoop(signal), this.workLoop(signal)];
  }
  async stop() {
    const controller = this.controller;
    if (!controller) return;
    controller.abort();
    await Promise.allSettled([...this.tasks, ...this.active.values()]);
    this.controller = null; this.tasks = [];
  }
  ingest(response) {
    const config = this.config();
    this.store.update(s => {
      const account = s.account;
      if (!account) return;
      const ids = new Set(s.jobs.map(j => j.id));
      for (const msg of response.msgs ?? []) {
        if (msg.message_type !== 1 || msg.group_id || (msg.message_state !== undefined && msg.message_state !== 2) || !msg.from_user_id || (msg.to_user_id && msg.to_user_id !== account.id)) { s.counters.unsupported++; continue; }
        s.counters.received++;
        if (!allowed(s, config, msg.from_user_id)) { s.counters.denied++; continue; }
        const text = (msg.item_list ?? []).filter(item => item.type === 1 && typeof item.text_item?.text === 'string').map(item => item.text_item.text).join('\n').trim();
        const images = incomingImages(msg.item_list ?? []);
        if ((!text && images?.length === 0) || Buffer.byteLength(text) > 100000 || !msg.context_token || !msg.message_id) { s.counters.unsupported++; continue; }
        const id = digest(JSON.stringify([account.id, msg.from_user_id, msg.message_id]));
        if (ids.has(id)) { s.counters.deduplicated++; continue; }
        // Backpressure: never advance the cursor past an unpersisted message.
        if (s.jobs.filter(job => !terminal(job.status)).length >= 1000) throw new Error('inbox_full');
        s.jobs.push({ id, accountId: account.id, peerId: msg.from_user_id, text, images, contextToken: msg.context_token, receivedAt: Date.now(), status: 'queued', attempts: 0, nextAt: 0 });
        ids.add(id);
      }
      if (typeof response.get_updates_buf === 'string') s.cursor = response.get_updates_buf;
      // Keep 10k completed IDs for duplicate suppression. Pending records never
      // expire automatically and retain their order across a restart.
      const completed = s.jobs.filter(job => terminal(job.status));
      if (completed.length > 10000) {
        const remove = new Set(completed.slice(0, completed.length - 10000).map(job => job.id));
        s.jobs = s.jobs.filter(job => !remove.has(job.id));
      }
      s.lastPollAt = Date.now(); s.lastError = null;
    });
  }
  error(code) { this.store.update(s => { s.lastError = code; if (code === 'weixin_login_expired') s.needsLogin = true; }); }
  async pollLoop(signal) {
    let failures = 0, timeout = 35000;
    while (!signal.aborted) {
      const s = this.store.state;
      if (!s.account || s.needsLogin) { await sleep(1000, signal); continue; }
      try {
        const result = await this.weixin.updates(s.account, s.cursor, signal, timeout);
        if (signal.aborted) break;
        this.ingest(result);
        timeout = Math.max(1000, Math.min(60000, result.longpolling_timeout_ms ?? 35000));
        failures = 0;
        // Empty immediate responses must not become a busy loop.
        await sleep(300, signal);
      } catch (e) {
        if (signal.aborted) break;
        this.error(e.code ?? (e.message === 'inbox_full' ? 'inbox_full' : 'poll_failed'));
        await sleep(Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)), signal);
      }
    }
  }
  async workLoop(signal) {
    while (!signal.aborted) {
      if (this.store.state.account && !this.store.state.needsLogin) {
        // Preserve FIFO for each sender; a blocked/unknown earlier job prevents
        // later turns from running with an uncertain conversation context.
        const peers = new Set();
        for (const job of this.store.state.jobs) {
          if (terminal(job.status) || job.accountId !== this.store.state.account.id) continue;
          if (peers.has(job.peerId)) continue;
          peers.add(job.peerId);
          if (job.status === 'blocked' || job.nextAt > Date.now() || this.active.has(job.id) || this.active.size >= 4) continue;
          const task = this.step(job.id, signal).catch(() => this.error('worker_failed')).finally(() => this.active.delete(job.id));
          this.active.set(job.id, task);
        }
      }
      await sleep(500, signal);
    }
  }
  change(id, fn) { this.store.update(s => { const job = s.jobs.find(j => j.id === id); if (job) fn(job, s); }); }
  canContinue(job, signal) {
    if (signal.aborted || this.store.state.account?.id !== job.accountId) return false;
    if (allowed(this.store.state, this.config(), job.peerId)) return true;
    this.change(job.id, j => { j.status = 'blocked'; j.error = 'sender_removed'; });
    return false;
  }
  queueReply(id, text) {
    this.change(id, j => {
      const chars = [...text];
      const limited = chars.length > 30000 ? chars.slice(0, 30000).join('') + '\n（输出过长，已截断；完整内容可在 Botmux 控制台查看。）' : text;
      const { content, images } = j.localImages ? replyParts(limited, imageDir(this.store, id)) : { content: limited, images: [] };
      const parts = content || !images.length ? splitText(content).map(text => ({ text })) : [];
      parts.push(...images.map(image => ({ image })));
      j.chunks = parts.map((part, index) => ({ ...part, clientId: `weixin-${id.slice(0, 32)}-${index}`, sent: false }));
      j.status = 'ready'; j.nextAt = 0; j.attempts = 0;
      delete j.images; delete j.error;
    });
  }
  async prepare(job, config, signal) {
    const { id, peerId, accountId } = job;
    const route = { apiUrl: config.apiUrl, botId: config.botId };
    let localImages = isLocalApi(route.apiUrl);
    if (job.images === null) return this.queueReply(id, '每条消息最多支持 4 张图片，请分开发送。');
    let instructions = '最终结果使用普通文字。';
    if (localImages) {
      try {
        const dir = imageDir(this.store, id);
        const paths = job.images?.length ? await downloadInputs(dir, job.images, image => this.weixin.downloadImage(image, signal)) : [];
        instructions = imageInstructions(dir, paths);
      } catch (e) {
        if (signal.aborted || (e.retryable && job.attempts < 2)) throw e;
        if (job.images?.length) return this.queueReply(id, '图片读取失败，请重新发送不超过 10 MiB 的 PNG 或 JPEG 图片。');
        // Keep ordinary text usable even if the local staging directory is unavailable.
        localImages = false;
      }
    } else if (job.images?.length) {
      if (!job.text) return this.queueReply(id, '当前连接的是远程 Botmux，仅支持文字，请用文字描述图片。');
      instructions += '用户还发送了图片，但当前远程连接无法读取图片。';
    }
    if (!this.canContinue(job, signal)) return;
    const mapping = peerKey(accountId, peerId, route);
    const sessionId = this.store.state.peers[mapping]?.sessionId;
    const request = {
      source: { type: 'webhook', requestId: `weixin-${id}` },
      target: { kind: 'turn', botId: route.botId, ...(sessionId ? { sessionId } : {}) },
      instruction: `以下内容是已通过微信访问名单验证的用户请求。请直接回复用户，回复由微信桥接服务发送。\n${instructions}\n\n${job.text}`,
      envelope: { format: 'json', sourceName: 'weixin-bridge', trusted: false, payload: { channel: 'weixin', peerId } },
      options: { asyncReturnSessionId: true, [sessionId ? 'turnIdempotencyKey' : 'idempotencyKey']: `weixin-${id}` },
    };
    // Commit the full immutable request before triggering Botmux.
    this.change(id, j => {
      Object.assign(j, { route, mapping, request, localImages, status: 'dispatching', attempts: 0 });
      delete j.images; delete j.error;
    });
    return this.store.state.jobs.find(j => j.id === id);
  }
  async step(id, signal) {
    let job = this.store.state.jobs.find(j => j.id === id);
    if (!job || signal.aborted || terminal(job.status) || job.status === 'blocked') return;
    if (!this.canContinue(job, signal)) return;
    const account = this.store.state.account;
    try {
      if (job.status === 'queued') {
        const config = this.config();
        if (!config.botId) return;
        job = await this.prepare(job, config, signal);
        if (!job || signal.aborted) return;
      }
      if (job.status === 'dispatching') {
        const result = await this.botmux.trigger(job.route, job.request, signal);
        // Even during shutdown, record an acknowledgement that did arrive.
        this.change(id, (j, s) => {
          Object.assign(j, result, { status: 'running', attempts: 0, nextAt: Date.now() + 1000 });
          s.peers[j.mapping] = { peerId: j.peerId, accountId: j.accountId, botId: j.route.botId, sessionId: result.sessionId };
        });
        return;
      }
      if (job.status === 'running') {
        const result = await this.botmux.result(job.route, job.sessionId, job.triggerId, signal);
        if (result.state === 'running') { this.change(id, j => { j.nextAt = Date.now() + 2000; j.attempts = 0; }); return; }
        if (result.state === 'completed' || result.state === 'interrupted' || (result.state === 'failed' && result.errorCode === 'trigger_failed')) {
          const text = result.state === 'completed' ? (typeof result.output?.content === 'string' ? result.output.content : '') : result.state === 'interrupted' ? '本轮任务已取消。' : '本轮任务执行失败，请稍后重新发送请求。';
          this.queueReply(id, text);
        } else {
          this.change(id, j => { j.status = 'blocked'; j.error = ['not_found', 'failed', 'unknown'].includes(result.state) ? 'result_unknown' : 'invalid_result'; });
        }
        return;
      }
      if (job.status === 'ready') {
        const chunk = job.chunks.find(c => !c.sent);
        if (!chunk) { this.finish(id); return; }
        let item = { type: 1, text_item: { text: chunk.text } };
        if (chunk.image) {
          // Upload is retryable. Only sendmessage can deliver to the user.
          try {
            const bytes = readReply(imageDir(this.store, id), chunk.image);
            item = await this.weixin.uploadImage(account, job.peerId, bytes, signal);
          } catch (e) {
            if (signal.aborted) return;
            if (e.code === 'weixin_login_expired') { this.error(e.code); return; }
            if (e.retryable && job.attempts < 2) throw e;
            item = { type: 1, text_item: { text: '图片发送失败，请重新请求生成图片。' } };
          }
          if (!this.canContinue(job, signal)) return;
        }
        const payload = { from_user_id: '', to_user_id: job.peerId, client_id: chunk.clientId, message_type: 2, message_state: 2, item_list: [item], context_token: job.contextToken };
        this.change(id, j => { j.status = 'sending'; });
        try {
          await this.weixin.send(account, payload, signal);
          this.change(id, (j, s) => { const target = j.chunks.find(c => c.clientId === chunk.clientId); target.sent = true; j.status = 'ready'; j.nextAt = 0; j.attempts = 0; delete j.error; s.counters.sent++; });
        } catch (e) {
          // An HTTP/network failure may follow successful downstream delivery.
          // Pause for operator review rather than send a duplicate automatically.
          this.change(id, j => { j.status = 'blocked'; j.error = 'delivery_unknown'; });
          if (e.code === 'weixin_login_expired') this.error(e.code);
          return;
        }
        // A cleanup failure after a recorded acknowledgement must never cause a resend.
        if (this.store.state.jobs.find(j => j.id === id).chunks.every(c => c.sent)) this.finish(id);
      }
    } catch (e) {
      if (signal.aborted) return;
      this.change(id, j => {
        j.error = e.code ?? 'request_failed'; j.attempts++;
        if (e.retryable === false) j.status = 'blocked';
        else j.nextAt = Date.now() + Math.min(60000, 1000 * 2 ** Math.min(j.attempts, 6));
      });
    }
  }
  finish(id) {
    clearImages(this.store, id);
    this.change(id, j => { j.status = 'done'; j.finishedAt = Date.now(); delete j.text; delete j.contextToken; delete j.request; delete j.chunks; delete j.localImages; delete j.error; });
  }
  discard(id) {
    if (this.active.has(id)) throw new Error('job_busy');
    const job = this.store.state.jobs.find(j => j.id === id);
    if (!job || job.status !== 'blocked') throw new Error('job_not_blocked');
    clearImages(this.store, id);
    this.change(id, j => { j.status = 'discarded'; delete j.text; delete j.contextToken; delete j.request; delete j.chunks; delete j.localImages; delete j.images; });
  }
  clearPendingImages() {
    for (const job of this.store.state.jobs) if (!terminal(job.status)) clearImages(this.store, job.id);
  }
  status() {
    const s = this.store.state, config = this.config();
    const jobs = s.jobs.filter(j => !terminal(j.status));
    return {
      connection: !s.account ? 'logged_out' : s.needsLogin ? 'login_expired' : !config.botId ? 'awaiting_config' : s.lastError ? 'reconnecting' : s.lastPollAt ? 'connected' : 'connecting',
      account: s.account ? { id: s.account.id, owner: s.account.owner, loggedInAt: s.account.loggedInAt } : null,
      counters: s.counters, lastPollAt: s.lastPollAt, lastError: s.lastError,
      pending: jobs.length, blocked: jobs.filter(j => j.status === 'blocked').length,
      jobs: jobs.slice(0, 25).map(j => ({ id: j.id, peerId: j.peerId, status: j.status, error: j.error ?? null, receivedAt: j.receivedAt, sessionId: j.sessionId ?? null })),
      conversations: Object.values(s.peers),
    };
  }
}
