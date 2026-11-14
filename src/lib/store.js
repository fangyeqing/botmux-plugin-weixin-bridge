import { constants, closeSync, openSync, readFileSync, writeFileSync, fsyncSync, renameSync, mkdirSync, lstatSync, fstatSync, chmodSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export function secureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe_private_directory');
  if (process.getuid && stat.uid !== process.getuid()) throw new Error('private_directory_owner');
  chmodSync(dir, 0o700);
}
export function readPrivate(path, fallback) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('unsafe_private_file');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error('private_state_unreadable');
  } finally { if (fd !== undefined) closeSync(fd); }
}
export function writePrivate(path, value) {
  return writePrivateBytes(path, JSON.stringify(value) + '\n');
}
export function readSecret(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096 || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('unsafe_secret_file');
    return readFileSync(fd, 'utf8').trim();
  } finally { if (fd !== undefined) closeSync(fd); }
}
export function writePrivateBytes(path, bytes) {
  secureDir(dirname(path));
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('unsafe_private_file');
  const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  let fd;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, path);
    const dirFd = openSync(dirname(path), constants.O_RDONLY);
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
export function initialState() {
  return { version: 1, account: null, cursor: '', peers: {}, jobs: [], counters: { received: 0, deduplicated: 0, denied: 0, unsupported: 0, sent: 0 }, lastPollAt: null, lastError: null, needsLogin: false };
}
export class Store {
  constructor(home) {
    secureDir(home);
    this.path = join(home, 'state.json');
    this.state = readPrivate(this.path, initialState());
    const s = this.state;
    if (s.version !== 1 || !Array.isArray(s.jobs) || !s.peers || !s.counters || typeof s.cursor !== 'string') throw new Error('invalid_private_state');
    this.update(next => {
      // iLink does not document downstream exactly-once delivery. Do not resend
      // a request whose acknowledgement was lost across a crash.
      for (const job of next.jobs) {
        if (job.status === 'sending') { job.status = 'blocked'; job.error = 'delivery_unknown'; }
      }
    });
  }
  update(fn) {
    const next = structuredClone(this.state);
    fn(next);
    writePrivate(this.path, next);
    this.state = next;
    return next;
  }
}
