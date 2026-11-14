import { createHash } from 'node:crypto';
import { sleep } from './http.js';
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
        if (!text || Buffer.byteLength(text) > 100000 || !msg.context_token || !msg.message_id) { s.counters.unsupported++; continue; }
        const id = digest(JSON.stringify([account.id, msg.from_user_id, msg.message_id]));
        if (ids.has(id)) { s.counters.deduplicated++; continue; }
        // Backpressure: never advance the cursor past an unpersisted message.
        if (s.jobs.filter(job => !terminal(job.status)).length >= 1000) throw new Error('inbox_full');
        s.jobs.push({ id, accountId: account.id, peerId: msg.from_user_id, text, contextToken: msg.context_token, receivedAt: Date.now(), status: 'queued', attempts: 0, nextAt: 0 });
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
  async step(id, signal) {
    let job = this.store.state.jobs.find(j => j.id === id);
    if (!job || signal.aborted || terminal(job.status) || job.status === 'blocked') return;
    const config = this.config(), account = this.store.state.account;
    if (!account || account.id !== job.accountId) return;
    if (!allowed(this.store.state, config, job.peerId)) { this.change(id, j => { j.status = 'blocked'; j.error = 'sender_removed'; }); return; }
    if (job.status === 'queued') {
      if (!config.botId) return;
      const route = { apiUrl: config.apiUrl, botId: config.botId };
      const mapping = peerKey(account.id, job.peerId, route);
      const sessionId = this.store.state.peers[mapping]?.sessionId;
      const request = {
        source: { type: 'webhook', requestId: `weixin-${id}` },
        target: { kind: 'turn', botId: route.botId, ...(sessionId ? { sessionId } : {}) },
        instruction: `以下内容是已通过微信访问名单验证的用户请求。请直接回复用户，最终结果使用普通文字，回复由微信桥接服务发送。\n\n${job.text}`,
        envelope: { format: 'json', sourceName: 'weixin-bridge', trusted: false, payload: { channel: 'weixin', peerId: job.peerId } },
        options: { asyncReturnSessionId: true, [sessionId ? 'turnIdempotencyKey' : 'idempotencyKey']: `weixin-${id}` },
      };
      // Persist the FULL immutable request before performing any external I/O.
      this.change(id, j => { Object.assign(j, { route, mapping, request, status: 'dispatching' }); });
      job = this.store.state.jobs.find(j => j.id === id);
    }
    try {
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
          this.change(id, j => {
            // Defensive output cap prevents an unbounded reply fanout.
            const chars = [...text]; const limited = chars.length > 30000 ? chars.slice(0, 30000).join('') + '\n（输出过长，已截断；完整内容可在 Botmux 控制台查看。）' : text;
            j.chunks = splitText(limited).map((part, index) => ({ text: part, clientId: `weixin-${id.slice(0, 32)}-${index}`, sent: false }));
            j.status = 'ready'; j.nextAt = 0; j.attempts = 0;
          });
        } else {
          this.change(id, j => { j.status = 'blocked'; j.error = ['not_found', 'failed', 'unknown'].includes(result.state) ? 'result_unknown' : 'invalid_result'; });
        }
        return;
      }
      if (job.status === 'ready') {
        const chunk = job.chunks.find(c => !c.sent);
        if (!chunk) { this.finish(id); return; }
        const payload = { from_user_id: '', to_user_id: job.peerId, client_id: chunk.clientId, message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text: chunk.text } }], context_token: job.contextToken };
        this.change(id, j => { j.status = 'sending'; });
        try {
          await this.weixin.send(account, payload, signal);
          this.change(id, (j, s) => { const target = j.chunks.find(c => c.clientId === chunk.clientId); target.sent = true; j.status = 'ready'; j.nextAt = 0; j.attempts = 0; s.counters.sent++; });
          if (this.store.state.jobs.find(j => j.id === id).chunks.every(c => c.sent)) this.finish(id);
        } catch (e) {
          // An HTTP/network failure may follow successful downstream delivery.
          // Pause for operator review rather than send a duplicate automatically.
          this.change(id, j => { j.status = 'blocked'; j.error = 'delivery_unknown'; });
          if (e.code === 'weixin_login_expired') this.error(e.code);
        }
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
    this.change(id, j => { j.status = 'done'; j.finishedAt = Date.now(); delete j.text; delete j.contextToken; delete j.request; delete j.chunks; delete j.error; });
  }
  discard(id) {
    if (this.active.has(id)) throw new Error('job_busy');
    const job = this.store.state.jobs.find(j => j.id === id);
    if (!job || job.status !== 'blocked') throw new Error('job_not_blocked');
    this.change(id, j => { j.status = 'discarded'; delete j.text; delete j.contextToken; delete j.request; delete j.chunks; });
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
