export class RequestError extends Error {
  constructor(code, { status = 0, retryable = true } = {}) { super(code); this.code = code; this.status = status; this.retryable = retryable; }
}
// Preserve the uint64 IDs using the scanner from Tencent's MIT-licensed
// openclaw-weixin 2.4.10 (src/api/api.ts); see THIRD_PARTY_NOTICES.
export function parseWireJson(rawText) {
  const fields = new Set(['message_id', 'msg_id', 'svr_id']);
  let output = '', index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') { output += rawText[index++]; continue; }
    const start = index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') break;
    }
    const token = rawText.slice(start, index); output += token;
    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? '')) cursor++;
    if (rawText[cursor] !== ':' || !fields.has(JSON.parse(token))) continue;
    output += rawText.slice(index, cursor + 1); index = cursor + 1;
    while (/\s/.test(rawText[index] ?? '')) output += rawText[index++];
    const numberStart = index;
    cursor = index;
    while (/[0-9]/.test(rawText[cursor] ?? '')) cursor++;
    if (cursor > numberStart && /[\s,}\]]/.test(rawText[cursor] ?? '')) {
      output += `"${rawText.slice(numberStart, cursor)}"`; index = cursor;
    }
  }
  return JSON.parse(output);
}
export async function requestJson(url, { fetchImpl = fetch, signal, timeoutMs = 15000, parser = JSON.parse, ...options } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(url, { ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const raw = await response.text();
    if (!response.ok) throw new RequestError(`http_${response.status}`, { status: response.status, retryable: response.status >= 500 || response.status === 429 });
    try { return parser(raw); } catch { throw new RequestError('invalid_response'); }
  } catch (e) {
    if (e instanceof RequestError) throw e;
    throw new RequestError(signal?.aborted ? 'stopped' : 'network_error');
  }
}
export function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}
