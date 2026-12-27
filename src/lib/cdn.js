import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { RequestError } from './http.js';

const CDN = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const MAX_BYTES = 10 * 1024 * 1024;
const invalid = () => new RequestError('invalid_image', { retryable: false });

export function imageFormat(bytes) {
  if (bytes.length < 24 || bytes.length > MAX_BYTES) throw invalid();
  if (bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452') return 'png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff' && bytes.includes(Buffer.from([0xff, 0xd9]), 3)) return 'jpg';
  throw invalid();
}

// Never forward bot credentials to the CDN or follow URLs outside it.
async function transfer(fetchImpl, url, signal, body) {
  let target;
  try { target = new URL(url); } catch { throw invalid(); }
  if (target.protocol !== 'https:' || !target.hostname.endsWith('.cdn.weixin.qq.com') ||
      target.port || target.username || target.password || target.hash) throw invalid();
  const timeout = AbortSignal.timeout(30000);
  try {
    const res = await fetchImpl(target.href, {
      redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body ? { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' } } : {}),
    });
    if (body || res.status !== 200) await res.body?.cancel();
    if (res.status !== 200) throw new RequestError('cdn_failed', { retryable: res.status >= 500 || res.status === 429 });
    if (body) {
      const param = res.headers.get('x-encrypted-param');
      if (!param) throw new RequestError('missing_download_param');
      return param;
    }
    // Allow for one AES padding block. Content-Length may be missing or inaccurate.
    let size = 0;
    const parts = [];
    for await (const part of res.body) {
      size += part.length;
      if (size > MAX_BYTES + 16) throw invalid();
      parts.push(part);
    }
    return Buffer.concat(parts, size);
  } catch (e) {
    if (e instanceof RequestError) throw e;
    throw new RequestError('cdn_failed');
  }
}

// iLink accepts a hex key on ImageItem or base64(raw key / hex key) on CDNMedia.
function imageKey({ aeskey, media }) {
  if (!aeskey && !media.aes_key) return null;
  const raw = aeskey ? null : Buffer.from(media.aes_key, 'base64');
  if (raw?.length === 16) return raw;
  const hex = aeskey || raw.toString();
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw invalid();
  return Buffer.from(hex, 'hex');
}

export async function downloadImage(fetchImpl, image, signal) {
  const media = image?.media;
  if (!media?.full_url && !media?.encrypt_query_param) throw invalid();
  const url = media.full_url || `${CDN}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
  const bytes = await transfer(fetchImpl, url, signal);
  try {
    const key = imageKey(image);
    if (!key) return bytes;
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    return Buffer.concat([decipher.update(bytes), decipher.final()]);
  } catch { throw invalid(); }
}

// Protocol fields and key representation follow openclaw-weixin 2.4.10.
export async function uploadImage(fetchImpl, getUploadUrl, peerId, bytes, signal) {
  imageFormat(bytes);
  const key = randomBytes(16), filekey = randomBytes(16).toString('hex');
  const cipher = createCipheriv('aes-128-ecb', key, null);
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const aeskey = key.toString('hex');
  const { upload_full_url, upload_param } = await getUploadUrl({
    filekey, media_type: 1, to_user_id: peerId, rawsize: bytes.length,
    rawfilemd5: createHash('md5').update(bytes).digest('hex'),
    filesize: body.length, no_need_thumb: true, aeskey,
  });
  if (!upload_full_url && !upload_param) throw new RequestError('missing_upload_url');
  const url = upload_full_url || `${CDN}/upload?encrypted_query_param=${encodeURIComponent(upload_param)}&filekey=${filekey}`;
  const param = await transfer(fetchImpl, url, signal, body);
  return { type: 2, image_item: {
    media: { encrypt_query_param: param, aes_key: Buffer.from(aeskey).toString('base64'), encrypt_type: 1 },
    mid_size: body.length,
  } };
}
