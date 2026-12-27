import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MAX_BYTES, imageFormat } from './cdn.js';
import { RequestError } from './http.js';
import { secureDir, writePrivateBytes } from './store.js';

const MAX_IMAGES = 4;
const replyName = /^reply-[1-4]\.(png|jpg)$/;
const invalid = () => new RequestError('invalid_image', { retryable: false });

// Keep only the fields required to download, never the whole iLink message.
export function incomingImages(items) {
  const images = items.filter(item => item.type === 2 && item.image_item);
  if (images.length > MAX_IMAGES) return null;
  return images.map(({ image_item: image }) => {
    const { full_url, encrypt_query_param, aes_key } = image.media ?? {};
    if ([full_url, encrypt_query_param, aes_key, image.aeskey].some(value =>
      value != null && (typeof value !== 'string' || value.length > 8192))) return {};
    return { aeskey: image.aeskey, media: { full_url, encrypt_query_param, aes_key } };
  });
}

// Derive every path locally. A turn cannot request other jobs' files by name.
export function imageDir(store, id) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw invalid();
  return join(dirname(store.path), `images-${id}`);
}
export function clearImages(store, id) {
  rmSync(imageDir(store, id), { recursive: true, force: true });
}

export async function downloadInputs(dir, images, download) {
  const paths = [];
  for (const image of images) {
    const bytes = await download(image);
    const path = join(dir, `input-${paths.length + 1}.${imageFormat(bytes)}`);
    writePrivateBytes(path, bytes);
    paths.push(path);
  }
  return paths;
}

export function imageInstructions(dir, paths) {
  secureDir(dir);
  return [
    paths.length ? `用户上传的图片（请读取本地文件）：\n${paths.join('\n')}` : '',
    `如需回传图片，请在本轮目录 ${dir} 中保存 reply-1.png 等文件（编号 1 到 4，后缀 .png 或 .jpg，每张最多 10 MiB）。`,
    '仅在保存成功后，在最终回复中每张图单独写一行 [[weixin-image:reply-1.png]]，替换为对应文件名。不要输出本机路径。其他内容用普通文字回复。',
  ].filter(Boolean).join('\n');
}

export function replyParts(text, dir) {
  const images = new Set();
  const content = text.replaceAll(dir, '[本轮图片目录]').replace(/^[ \t]*\[\[weixin-image:([^\r\n]*)\]\][ \t]*\r?$/gm, (_, name) => {
    if (images.has(name)) return '';
    if (!replyName.test(name) || images.size >= MAX_IMAGES) return '（图片名称或数量不符合要求，未发送。）';
    images.add(name);
    return '';
  });
  return { content: images.size ? content.trim() : content, images: [...images] };
}

export function readReply(dir, name) {
  let fd;
  try {
    if (!replyName.test(name) || !lstatSync(dir).isDirectory()) throw invalid();
    const path = join(dir, name);
    if (!lstatSync(path).isFile()) throw invalid();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES || (process.getuid && stat.uid !== process.getuid())) throw invalid();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset);
      if (!n) throw invalid();
      offset += n;
    }
    if (!name.endsWith('.' + imageFormat(bytes))) throw invalid();
    return bytes;
  } catch { throw invalid(); }
  finally { if (fd !== undefined) closeSync(fd); }
}
