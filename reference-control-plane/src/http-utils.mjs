import { timingSafeEqual } from 'node:crypto';

export const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB safety limit

export function safeFileToken(raw) {
  return String(raw ?? 'evt').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'evt';
}

export function timingSafeBearerMatch(header, expectedToken) {
  const actual = Buffer.from(String(header ?? ''), 'utf8');
  const expected = Buffer.from(`Bearer ${expectedToken}`, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    let overflowed = false;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        overflowed = true;
        req.destroy();
        const err = new Error('request_body_too_large');
        err.status = 413;
        return rejectBody(err);
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overflowed) return;
      if (chunks.length === 0) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        err.status = 400;
        rejectBody(err);
      }
    });
    req.on('error', err => {
      if (!overflowed) rejectBody(err);
    });
  });
}

export function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}
