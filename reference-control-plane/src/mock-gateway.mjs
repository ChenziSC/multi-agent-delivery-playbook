import { createServer } from 'node:http';
import { URL } from 'node:url';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Local zero-dependency HTTP Mock L1 Gateway implementing all 5 primitives in specs/gateway-primitives.md.
 * Ideal for local Phase 1/Phase 2 demos, CI integration tests, and verifying custom L3 Adapters
 * before connecting real Feishu / WeCom / Slack credentials.
 */
export function createMockGatewayServer({ onDispatch } = {}) {
  let seq = 0;
  const dispatchesByIdem = new Map();
  const turns = new Map(); // `${sessionId}:${triggerId}` -> { state, terminalErrorCode, request }
  const messages = [];
  const messagesByIdem = new Map();
  const captures = new Map(); // captureId -> { spec, events: [], ackCursor: '0', closed: false }
  const cards = new Map(); // requestId -> { spec, decision, retired: false }
  const closedSessions = [];
  const rolePrompts = new Map();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      const method = req.method;

      if (method === 'GET' && path === '/healthz') {
        return sendJson(res, 200, { ok: true, service: 'mock-l1-gateway' });
      }

      // [Primitive 5.1] POST /gateway/turns/dispatch (idempotent by options.idempotencyKey)
      if (method === 'POST' && path === '/gateway/turns/dispatch') {
        const body = await readJsonBody(req);
        const idemKey = body?.options?.idempotencyKey;
        if (idemKey && dispatchesByIdem.has(idemKey)) {
          return sendJson(res, 202, dispatchesByIdem.get(idemKey));
        }
        seq += 1;
        const triggerId = `tr_${seq}`;
        const sessionId = body?.target?.sessionId ?? `sess_${seq}`;
        const receipt = { triggerId, target: { sessionId } };
        if (idemKey) dispatchesByIdem.set(idemKey, receipt);

        const record = { state: 'running', request: body };
        turns.set(`${sessionId}:${triggerId}`, record);

        if (typeof onDispatch === 'function') {
          const outcome = await onDispatch(body, receipt);
          if (outcome && typeof outcome === 'object') {
            Object.assign(record, outcome);
          } else {
            record.state = 'completed';
          }
        } else {
          record.state = 'completed';
        }
        return sendJson(res, 202, receipt);
      }

      // [Primitive 5.2] GET /gateway/turns/:sessionId/:triggerId/result
      let m = path.match(/^\/gateway\/turns\/([^/]+)\/([^/]+)\/result$/);
      if (method === 'GET' && m) {
        const key = `${decodeURIComponent(m[1])}:${decodeURIComponent(m[2])}`;
        const record = turns.get(key);
        if (!record) return sendJson(res, 200, { state: 'not_found' });
        return sendJson(res, 200, {
          state: record.state,
          ...(record.terminalErrorCode ? { terminalErrorCode: record.terminalErrorCode } : {}),
          ...(record.answer ? { answer: record.answer } : {}),
        });
      }

      // [Primitive 5.3] POST /gateway/turns/:sessionId/:triggerId/interrupt
      m = path.match(/^\/gateway\/turns\/([^/]+)\/([^/]+)\/interrupt$/);
      if (method === 'POST' && m) {
        const key = `${decodeURIComponent(m[1])}:${decodeURIComponent(m[2])}`;
        const record = turns.get(key);
        if (!record) return sendJson(res, 200, { interrupted: false, state: 'not_found' });
        record.state = 'interrupted';
        return sendJson(res, 200, { interrupted: true, state: 'interrupted' });
      }

      // [Primitive 5.4] POST /gateway/sessions/:sessionId/close
      m = path.match(/^\/gateway\/sessions\/([^/]+)\/close$/);
      if (method === 'POST' && m) {
        const sessionId = decodeURIComponent(m[1]);
        closedSessions.push(sessionId);
        return sendJson(res, 200, { closed: true, sessionId });
      }

      // [Primitive 5.5] POST /gateway/messages/send (idempotent by idempotencyKey)
      if (method === 'POST' && path === '/gateway/messages/send') {
        const body = await readJsonBody(req);
        if (body.idempotencyKey && messagesByIdem.has(body.idempotencyKey)) {
          return sendJson(res, 200, messagesByIdem.get(body.idempotencyKey));
        }
        seq += 1;
        const result = { messageId: `msg_${seq}`, idempotencyKey: body.idempotencyKey ?? null };
        const entry = { ...body, ...result, sentAt: new Date().toISOString() };
        messages.push(entry);
        if (body.idempotencyKey) messagesByIdem.set(body.idempotencyKey, result);
        return sendJson(res, 200, result);
      }

      // [Primitive 5.6] GET /gateway/messages/by-idempotency/:key (restart-proof reconcile lookup)
      m = path.match(/^\/gateway\/messages\/by-idempotency\/([^/]+)$/);
      if (method === 'GET' && m) {
        const key = decodeURIComponent(m[1]);
        const found = messages.find(entry => entry.idempotencyKey === key);
        if (!found) return sendJson(res, 200, { found: false });
        return sendJson(res, 200, { found: true, message: found });
      }

      // [Primitive 5.7] GET /gateway/messages/:messageId (post-publish read-back verification)
      m = path.match(/^\/gateway\/messages\/([^/]+)$/);
      if (method === 'GET' && m) {
        const msgId = decodeURIComponent(m[1]);
        const found = messages.find(entry => entry.messageId === msgId);
        if (!found) return sendJson(res, 404, { error: 'message_not_found' });
        return sendJson(res, 200, {
          messageId: found.messageId,
          channelId: found.channelId,
          text: found.content ?? '',
          sentAt: found.sentAt,
        });
      }

      // [Primitive 2] Captures: open / poll / ack / delete
      if (method === 'POST' && path === '/gateway/captures') {
        const body = await readJsonBody(req);
        if (!captures.has(body.captureId)) {
          captures.set(body.captureId, { spec: body, events: [], ackCursor: '0', closed: false });
        }
        return sendJson(res, 201, { captureId: body.captureId, cursor: captures.get(body.captureId).ackCursor });
      }

      m = path.match(/^\/gateway\/captures\/([^/]+)\/events$/);
      if (method === 'GET' && m) {
        const capture = captures.get(decodeURIComponent(m[1]));
        if (!capture) return sendJson(res, 404, { error: 'capture_not_found' });
        const after = Number(url.searchParams.get('afterCursor') ?? capture.ackCursor ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '100');
        const slice = capture.events.filter(e => Number(e.cursor) > after).slice(0, limit);
        const nextCursor = slice.length > 0 ? slice[slice.length - 1].cursor : String(after);
        return sendJson(res, 200, { events: slice, nextCursor, hasMore: false });
      }

      m = path.match(/^\/gateway\/captures\/([^/]+)\/ack$/);
      if (method === 'POST' && m) {
        const capture = captures.get(decodeURIComponent(m[1]));
        if (!capture) return sendJson(res, 404, { error: 'capture_not_found' });
        const body = await readJsonBody(req);
        capture.ackCursor = String(body.cursor ?? capture.ackCursor);
        return sendJson(res, 200, { ok: true, cursor: capture.ackCursor });
      }

      m = path.match(/^\/gateway\/captures\/([^/]+)$/);
      if (method === 'DELETE' && m) {
        const capture = captures.get(decodeURIComponent(m[1]));
        if (capture) capture.closed = true;
        return sendJson(res, 200, { closed: true });
      }

      // [Primitive 3] Approval Cards: send / decision / retire
      if (method === 'POST' && path === '/gateway/cards/approval') {
        const body = await readJsonBody(req);
        if (!cards.has(body.requestId)) {
          cards.set(body.requestId, {
            spec: body,
            decision: { state: 'pending', requestId: body.requestId },
            retired: false,
          });
        }
        return sendJson(res, 201, { requestId: body.requestId });
      }

      m = path.match(/^\/gateway\/cards\/([^/]+)\/decision$/);
      if (method === 'GET' && m) {
        const requestId = decodeURIComponent(m[1]);
        const card = cards.get(requestId);
        if (!card) return sendJson(res, 200, { state: 'pending', requestId });
        return sendJson(res, 200, card.decision);
      }

      m = path.match(/^\/gateway\/cards\/([^/]+)\/retire$/);
      if (method === 'POST' && m) {
        const card = cards.get(decodeURIComponent(m[1]));
        if (card) card.retired = true;
        return sendJson(res, 200, { retired: true });
      }

      // [Primitive 1] Role prompts sync & read-back
      m = path.match(/^\/gateway\/roles\/([^/]+)\/prompt$/);
      if (m) {
        const botId = decodeURIComponent(m[1]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          rolePrompts.set(botId, { botId, content: body.content, sha256: body.sha256, updatedAt: new Date().toISOString() });
          return sendJson(res, 200, rolePrompts.get(botId));
        }
        if (method === 'GET') {
          const entry = rolePrompts.get(botId);
          if (!entry) return sendJson(res, 404, { error: 'role_prompt_not_found' });
          return sendJson(res, 200, entry);
        }
      }

      // --- Mock Test & Demo Helpers ---
      m = path.match(/^\/mock\/cards\/([^/]+)\/decide$/);
      if (method === 'POST' && m) {
        const requestId = decodeURIComponent(m[1]);
        const body = await readJsonBody(req);
        const existing = cards.get(requestId) ?? { spec: {}, retired: false };
        existing.decision = {
          state: 'answered',
          requestId,
          subjectDigest: body.subjectDigest,
          actorId: body.actorId,
          receiptId: body.receiptId ?? `rcpt_${++seq}`,
          answer: body.answer ?? 'approve',
          ...(body.comment ? { comment: body.comment } : {}),
          ...(body.feedback ? { feedback: body.feedback } : {}),
        };
        cards.set(requestId, existing);
        return sendJson(res, 200, existing.decision);
      }

      m = path.match(/^\/mock\/captures\/([^/]+)\/inject$/);
      if (method === 'POST' && m) {
        const captureId = decodeURIComponent(m[1]);
        const body = await readJsonBody(req);
        if (!captures.has(captureId)) {
          captures.set(captureId, { spec: { captureId }, events: [], ackCursor: '0', closed: false });
        }
        const capture = captures.get(captureId);
        const cursor = String(capture.events.length + 1);
        const event = { eventId: `evt_${cursor}`, cursor, timestamp: new Date().toISOString(), ...body };
        capture.events.push(event);
        return sendJson(res, 201, event);
      }

      if (method === 'GET' && path === '/mock/state') {
        return sendJson(res, 200, {
          messages,
          closedSessions,
          captures: [...captures.entries()].map(([id, c]) => ({ id, closed: c.closed, ackCursor: c.ackCursor, eventCount: c.events.length })),
          cards: [...cards.entries()].map(([id, c]) => ({ id, retired: c.retired, state: c.decision.state })),
          rolePrompts: [...rolePrompts.keys()],
        });
      }

      return sendJson(res, 404, { error: 'not_found', path });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  });

  return {
    server,
    state: { messages, captures, cards, closedSessions, rolePrompts, turns },
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise(resolve => server.listen(port, host, resolve));
      const addr = server.address();
      return { port: addr.port, baseUrl: `http://${host}:${addr.port}` };
    },
    async close() {
      await new Promise(resolve => server.close(resolve));
    },
  };
}
