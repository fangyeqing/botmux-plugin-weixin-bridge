import { requestJson, RequestError } from './http.js';
import { apiToken } from './config.js';
export class BotmuxClient {
  constructor(home, fetchImpl = fetch) { this.home = home; this.fetchImpl = fetchImpl; }
  call(apiUrl, endpoint, options, signal) {
    const token = apiToken(this.home, apiUrl);
    return requestJson(`${apiUrl}${endpoint}`, { fetchImpl: this.fetchImpl, signal, ...options, headers: { 'Content-Type': 'application/json', ...(token ? { Cookie: `botmux_dashboard_token=${token}` } : {}) } });
  }
  async trigger(route, request, signal) {
    const result = await this.call(route.apiUrl, '/api/trigger', { method: 'POST', body: JSON.stringify(request) }, signal);
    if (!result.ok) throw new RequestError('trigger_rejected', { retryable: false });
    const sessionId = result.target?.sessionId ?? result.async?.sessionId;
    if (typeof sessionId !== 'string' || typeof result.triggerId !== 'string') throw new RequestError('invalid_trigger_response');
    return { sessionId, triggerId: result.triggerId };
  }
  result(route, sessionId, triggerId, signal) {
    return this.call(route.apiUrl, `/api/sessions/${encodeURIComponent(sessionId)}/trigger-result?triggerId=${encodeURIComponent(triggerId)}`, {}, signal);
  }
}
