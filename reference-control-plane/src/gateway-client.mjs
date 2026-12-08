/**
 * Concrete HTTP client implementing the full L1 Gateway 5-Primitive Contract
 * (specs/gateway-primitives.md) + L2 DeliveryRuntime GatewayClient interface.
 */

export class HttpGatewayClient {
  #baseUrl;
  #timeoutMs;

  constructor({ baseUrl, timeoutMs = 15000 }) {
    this.#baseUrl = baseUrl.replace(/\/+$/, '');
    this.#timeoutMs = timeoutMs;
  }

  async #request(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const res = await fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { raw: text };
        }
      }
      if (!res.ok) {
        const err = new Error(`Gateway HTTP ${res.status} on ${method} ${path}: ${text}`);
        err.status = res.status;
        err.body = parsed;
        throw err;
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  // --- L2 Core Turn Control Primitives ---
  dispatch(request) {
    return this.#request('POST', '/gateway/turns/dispatch', request);
  }

  result(sessionId, triggerId) {
    return this.#request(
      'GET',
      `/gateway/turns/${encodeURIComponent(sessionId)}/${encodeURIComponent(triggerId)}/result`,
    );
  }

  interrupt(sessionId, triggerId) {
    return this.#request(
      'POST',
      `/gateway/turns/${encodeURIComponent(sessionId)}/${encodeURIComponent(triggerId)}/interrupt`,
      {},
    );
  }

  // --- L3 Messaging (with restart-proof idempotency lookup & read-back), Capture, Cards, Sessions, Role Prompts ---
  sendMessage(payload) {
    return this.#request('POST', '/gateway/messages/send', payload);
  }

  findMessageByIdempotencyKey(idempotencyKey) {
    return this.#request('GET', `/gateway/messages/by-idempotency/${encodeURIComponent(idempotencyKey)}`);
  }

  readMessage(messageId) {
    return this.#request('GET', `/gateway/messages/${encodeURIComponent(messageId)}`);
  }

  openCapture(payload) {
    return this.#request('POST', '/gateway/captures', payload);
  }

  pollCapture(captureId, afterCursor = '0', limit = 100) {
    return this.#request(
      'GET',
      `/gateway/captures/${encodeURIComponent(captureId)}/events?afterCursor=${encodeURIComponent(afterCursor)}&limit=${limit}`,
    );
  }

  ackCapture(captureId, cursor) {
    return this.#request('POST', `/gateway/captures/${encodeURIComponent(captureId)}/ack`, { cursor });
  }

  closeCapture(captureId) {
    return this.#request('DELETE', `/gateway/captures/${encodeURIComponent(captureId)}`);
  }

  sendApprovalCard(payload) {
    return this.#request('POST', '/gateway/cards/approval', payload);
  }

  readCardDecision(requestId) {
    return this.#request('GET', `/gateway/cards/${encodeURIComponent(requestId)}/decision`);
  }

  retireCard(requestId, reason = 'superseded') {
    return this.#request('POST', `/gateway/cards/${encodeURIComponent(requestId)}/retire`, { reason });
  }

  closeSession(sessionId) {
    return this.#request('POST', `/gateway/sessions/${encodeURIComponent(sessionId)}/close`, {});
  }

  putRolePrompt(botId, payload) {
    return this.#request('PUT', `/gateway/roles/${encodeURIComponent(botId)}/prompt`, payload);
  }

  getRolePrompt(botId) {
    return this.#request('GET', `/gateway/roles/${encodeURIComponent(botId)}/prompt`);
  }
}
