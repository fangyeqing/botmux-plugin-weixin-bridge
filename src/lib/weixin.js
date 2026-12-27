import { randomBytes } from 'node:crypto';
import { requestJson, RequestError, parseWireJson } from './http.js';
import { downloadImage, uploadImage } from './cdn.js';
const baseInfo = { channel_version: '2.4.10', bot_agent: 'BotmuxWeixinBridge/0.1.0' };
export const WEIXIN_BASE = 'https://ilinkai.weixin.qq.com';
export function validateWeixinBase(value) {
  let u; try { u = new URL(value); } catch { throw new RequestError('invalid_weixin_host', { retryable: false }); }
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.weixin.qq.com') || u.username || u.password || u.search || u.hash || u.port || u.pathname !== '/') throw new RequestError('invalid_weixin_host', { retryable: false });
  return u.origin;
}
// Protocol and wire constants are verified against Tencent's transport 2.4.10.
// The independent bridge is identified as Botmux, and has no OpenClaw runtime.
export class WeixinClient {
  constructor(fetchImpl = fetch) { this.fetchImpl = fetchImpl; }
  async call(base, endpoint, body, token, signal, timeoutMs = 15000) {
    const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String((2 << 16) | (4 << 8) | 10) };
    const options = { headers, signal, timeoutMs, fetchImpl: this.fetchImpl, parser: parseWireJson };
    if (body !== undefined) {
      options.method = 'POST'; options.body = JSON.stringify(body);
      Object.assign(headers, { 'Content-Type': 'application/json', AuthorizationType: 'ilink_bot_token', 'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64') });
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    const value = await requestJson(new URL(endpoint, validateWeixinBase(base) + '/').href, options);
    const code = value.errcode || value.ret || 0;
    if (code) throw new RequestError(code === -14 ? 'weixin_login_expired' : `weixin_error_${Number(code) || 'unknown'}`, { retryable: code !== -14 });
    return value;
  }
  qr(signal) { return this.call(WEIXIN_BASE, 'ilink/bot/get_bot_qrcode?bot_type=3', { local_token_list: [] }, undefined, signal); }
  qrStatus(base, qrcode, verifyCode, signal) {
    const query = new URLSearchParams({ qrcode });
    if (verifyCode) query.set('verify_code', verifyCode);
    return this.call(base, `ilink/bot/get_qrcode_status?${query}`, undefined, undefined, signal, 35000);
  }
  updates(account, cursor, signal, timeoutMs = 35000) {
    return this.call(account.baseUrl, 'ilink/bot/getupdates', { get_updates_buf: cursor, base_info: baseInfo }, account.token, signal, timeoutMs);
  }
  downloadImage(image, signal) {
    return downloadImage(this.fetchImpl, image, signal);
  }
  uploadImage(account, peerId, bytes, signal) {
    const getUploadUrl = params => this.call(account.baseUrl, 'ilink/bot/getuploadurl', { ...params, base_info: baseInfo }, account.token, signal);
    return uploadImage(this.fetchImpl, getUploadUrl, peerId, bytes, signal);
  }
  send(account, payload, signal) {
    return this.call(account.baseUrl, 'ilink/bot/sendmessage', { msg: payload, base_info: baseInfo }, account.token, signal);
  }
}
