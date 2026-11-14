import QRCode from 'qrcode';
import { unlinkSync } from 'node:fs';
import { writePrivateBytes } from './store.js';
import { join } from 'node:path';
import { WEIXIN_BASE, validateWeixinBase } from './weixin.js';
import { sleep } from './http.js';
export class Login {
  constructor({ home, store, weixin, bridge }) { Object.assign(this, { home, store, weixin, bridge }); this.current = null; }
  view() {
    const login = this.current;
    if (!login) return null;
    return { status: login.status, expiresAt: login.expiresAt, qrImage: ['wait', 'scaned', 'need_verifycode'].includes(login.status) ? login.qrImage : null, qrFile: ['wait', 'scaned', 'need_verifycode'].includes(login.status) ? join(this.home, 'login.png') : null, error: login.error ?? null };
  }
  async start() {
    if (this.store.state.account && !this.store.state.needsLogin) return { status: 'already_connected' };
    if (this.current && Date.now() < this.current.expiresAt && !['confirmed', 'expired', 'error', 'verify_code_blocked'].includes(this.current.status)) return this.view();
    await this.cancel();
    const controller = new AbortController();
    const data = await this.weixin.qr(controller.signal);
    if (typeof data.qrcode !== 'string' || typeof data.qrcode_img_content !== 'string' || data.qrcode_img_content.length > 8000) throw new Error('invalid_qr_response');
    const qrImage = await QRCode.toDataURL(data.qrcode_img_content, { width: 320, margin: 2 });
    writePrivateBytes(join(this.home, 'login.png'), Buffer.from(qrImage.split(',')[1], 'base64'));
    const login = { qrcode: data.qrcode, qrImage, status: 'wait', expiresAt: Date.now() + 5 * 60000, baseUrl: WEIXIN_BASE, controller, code: '' };
    this.current = login;
    login.task = this.poll(login);
    return this.view();
  }
  async cancel() {
    const current = this.current;
    if (current) { current.controller.abort(); await current.task; }
    this.current = null;
    try { unlinkSync(join(this.home, 'login.png')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  verify(code) {
    if (!this.current || this.current.status !== 'need_verifycode' || !/^\d{4,12}$/.test(code)) throw new Error('invalid_verify_code');
    this.current.code = code;
    return { ok: true };
  }
  async poll(login) {
    const signal = login.controller.signal;
    while (!signal.aborted && Date.now() < login.expiresAt) {
      try {
        if (login.status === 'need_verifycode' && !login.code) { await sleep(500, signal); continue; }
        const result = await this.weixin.qrStatus(login.baseUrl, login.qrcode, login.code, signal);
        if (signal.aborted) return;
        login.status = result.status;
        login.error = null;
        if (result.status === 'scaned_but_redirect') { login.baseUrl = validateWeixinBase(`https://${result.redirect_host}`); login.status = 'scaned'; }
        else if (result.status === 'scaned') login.code = '';
        else if (result.status === 'need_verifycode') login.code = '';
        else if (result.status === 'confirmed') {
          if (typeof result.bot_token !== 'string' || !result.bot_token || result.bot_token.length > 4096 || /[\s\x00-\x1f]/.test(result.bot_token) || typeof result.ilink_bot_id !== 'string' || !result.ilink_bot_id || typeof result.ilink_user_id !== 'string' || !result.ilink_user_id) throw new Error('invalid_login_response');
          const baseUrl = validateWeixinBase(result.baseurl ?? WEIXIN_BASE);
          const previous = this.store.state.account;
          if (previous && previous.id !== result.ilink_bot_id) throw new Error('logout_before_switching_account');
          await this.bridge.stop();
          this.store.update(s => {
            s.account = { id: result.ilink_bot_id, owner: result.ilink_user_id, token: result.bot_token, baseUrl, loggedInAt: Date.now() };
            s.needsLogin = false; s.lastError = null;
          });
          this.bridge.start();
          this.cleanQr(login); return;
        } else if (['expired', 'verify_code_blocked'].includes(result.status)) { this.cleanQr(login); return; }
        else if (result.status === 'binded_redirect') throw new Error('already_bound_without_local_credentials');
        else if (!['wait', 'scaned', 'need_verifycode'].includes(login.status)) throw new Error('unsupported_login_status');
        await sleep(500, signal);
      } catch (e) {
        if (signal.aborted) return;
        const fatal = e.retryable === false || !(e.code);
        login.error = e.code ?? (['logout_before_switching_account', 'already_bound_without_local_credentials'].includes(e.message) ? e.message : 'login_failed');
        if (fatal) { login.status = 'error'; this.cleanQr(login); return; }
        await sleep(2000, signal);
      }
    }
    if (!signal.aborted) { login.status = 'expired'; this.cleanQr(login); }
  }
  cleanQr(login) {
    delete login.qrImage; delete login.qrcode; login.code = '';
    try { unlinkSync(join(this.home, 'login.png')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
