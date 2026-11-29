import { createServer } from 'node:https';

const id = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}';
const projectRoute = new RegExp(`^/ac/v1/projects/(${id})/tasks(?:/(${id}))?$`);
const emptyBody = Buffer.alloc(0);

async function readJson(req) {
  if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') throw new TypeError('Expected JSON');
  const chunks = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > 4096) throw new RangeError('Body exceeds limit');
    chunks.push(part);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new TypeError('Expected JSON object');
  return result;
}

/** Serve the signed read-only API over TLS. Binding a public address requires host configuration. */
export function createDeviceGateway({ tls, devices, console, issueActor, identifyEnrollment, ingressFor }) {
  if (!tls?.key || !tls.cert || !devices || !console || typeof issueActor !== 'function' ||
      typeof ingressFor !== 'function' || typeof identifyEnrollment !== 'function') throw new TypeError('Gateway configuration is incomplete');

  function send(res, status, body) {
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'", 'referrer-policy': 'no-referrer' });
    res.end(JSON.stringify(body));
  }
  function proof(req) {
    const issuedAt = req.headers['x-ac-request-time'];
    if (typeof issuedAt !== 'string' || !/^\d{1,16}$/.test(issuedAt)) throw new TypeError('Invalid request time');
    return { sessionId: req.headers['x-ac-session'], requestId: req.headers['x-ac-request-id'],
      issuedAt: Number(issuedAt), method: req.method, target: req.url, body: emptyBody, signature: req.headers['x-ac-signature'] };
  }
  const expectedError = new Set(['DENIED', 'AUTH_DENIED', 'UNAVAILABLE', 'NOT_FOUND', 'DEVICE_DENIED', 'DEVICE_AUTH_DENIED']);
  return createServer({ ...tls, minVersion: 'TLSv1.2', requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 }, async (req, res) => {
    const target = req.url;
    if (req.socket.encrypted !== true || typeof target !== 'string' || target.length > 512 || req.headers.origin) {
      return send(res, 400, { error: 'invalid_request' });
    }
    try {
      if (req.method === 'POST' && target === '/ac/device/session/rotate') {
        if (Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) return send(res, 400, { error: 'invalid_request' });
        const result = devices.rotateSession(ingressFor(req.socket), proof(req));
        return send(res, 200, result);
      }
      if (req.method === 'POST' && ['/ac/device/enrollment', '/ac/device/challenge', '/ac/device/session'].includes(target)) {
        const input = await readJson(req);
        const accountId = target === '/ac/device/enrollment' ? await identifyEnrollment(req) : undefined;
        const ingress = ingressFor(req.socket, accountId);
        let result;
        if (target === '/ac/device/enrollment') result = devices.requestEnrollment(ingress, input);
        if (target === '/ac/device/challenge') result = devices.requestChallenge(ingress, input);
        if (target === '/ac/device/session') result = devices.authenticate(ingress, input);
        return send(res, 200, result);
      }
      const matched = projectRoute.exec(target);
      if (!matched) return send(res, 404, { error: 'unavailable' });
      if (req.method !== 'GET' || Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) {
        return send(res, 405, { error: 'read_only' });
      }
      const [, projectId, taskId] = matched;
      const verified = devices.authorizeRequest(ingressFor(req.socket), proof(req), { requiredScope: 'console.read' });
      const actor = issueActor(verified);
      if (!actor) return send(res, 404, { error: 'unavailable' });
      const result = taskId ? console.getTaskDetail(actor, { projectId, taskId }) : console.listTasks(actor, { projectId });
      return send(res, 200, result);
    } catch (error) {
      if (error?.code === 'RATE_LIMIT') return send(res, 429, { error: 'retry_later' });
      if (expectedError.has(error?.code)) return send(res, 404, { error: 'unavailable' });
      if (['INVALID'].includes(error?.code) || error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) {
        return send(res, 400, { error: 'invalid_request' });
      }
      return send(res, 500, { error: 'service_unavailable' });
    }
  });
}
