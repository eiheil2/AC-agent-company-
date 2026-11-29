import { createServer } from 'node:https';

const id = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}';
const projectRoute = new RegExp(`^/ac/v1/projects/(${id})/tasks(?:/(${id}))?$`);
const emptyBody = Buffer.alloc(0);
const downloadRoute = /^\/ac\/v1\/artifacts\/download\/[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/;
const accountCookie = '__Host-ac_account';
const cookieAttributes = 'Path=/; Secure; HttpOnly; SameSite=Strict';
const sessionTokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const browserEndpoints = new Set(['/ac/account/login', '/ac/account/logout', '/ac/device/enrollment',
  '/ac/device/challenge', '/ac/device/session', '/ac/device/session/rotate']);

function accountSession(req) {
  const matches = (req.headers.cookie ?? '').split(';').map(pair => pair.trim()).filter(pair => pair.startsWith(`${accountCookie}=`));
  if (matches.length !== 1) return undefined;
  const value = matches[0].slice(accountCookie.length + 1);
  return sessionTokenPattern.test(value) ? value : undefined;
}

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
export function createDeviceGateway({ tls, devices, console, issueActor, identifyEnrollment, ingressFor, accounts, browserOrigin, downloadArtifact }) {
  if (!tls?.key || !tls.cert || !devices || !console || typeof issueActor !== 'function' || typeof ingressFor !== 'function' ||
      (!accounts && typeof identifyEnrollment !== 'function') ||
      (accounts && ['login', 'authenticate', 'revokeSession'].some(method => typeof accounts[method] !== 'function')) ||
      (downloadArtifact !== undefined && (!accounts || typeof downloadArtifact !== 'function'))) {
    throw new TypeError('Gateway configuration is incomplete');
  }
  let browserHost;
  if (browserOrigin !== undefined) {
    const url = new URL(browserOrigin);
    if (url.protocol !== 'https:' || url.origin !== browserOrigin) throw new TypeError('An exact HTTPS browser origin is required');
    browserHost = url.host;
  }

  function send(res, status, body, headers = {}) {
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'", 'referrer-policy': 'no-referrer', ...headers });
    res.end(JSON.stringify(body));
  }
  function proof(req) {
    const issuedAt = req.headers['x-ac-request-time'];
    if (typeof issuedAt !== 'string' || !/^\d{1,16}$/.test(issuedAt)) throw new TypeError('Invalid request time');
    return { sessionId: req.headers['x-ac-session'], requestId: req.headers['x-ac-request-id'],
      issuedAt: Number(issuedAt), method: req.method, target: req.url, body: emptyBody, signature: req.headers['x-ac-signature'] };
  }
  const expectedError = new Set(['DENIED', 'AUTH_DENIED', 'UNAVAILABLE', 'NOT_FOUND', 'DEVICE_DENIED', 'DEVICE_AUTH_DENIED', 'DOWNLOAD_UNAVAILABLE']);
  return createServer({ ...tls, minVersion: 'TLSv1.2', requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 }, async (req, res) => {
    const target = req.url;
    const accountRoute = target === '/ac/account/login' || target === '/ac/account/logout';
    const fromBrowser = req.headers.origin !== undefined;
    const originAllowed = !fromBrowser || (accounts && browserEndpoints.has(target) &&
      browserOrigin !== undefined && req.headers.origin === browserOrigin);
    if (req.socket.encrypted !== true || typeof target !== 'string' || target.length > 512 || !originAllowed ||
        (browserHost !== undefined && req.headers.host !== browserHost)) {
      return send(res, 400, { error: 'invalid_request' });
    }
    try {
      if (accounts && accountRoute && req.method === 'POST') {
        if (target === '/ac/account/logout') {
          if (Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) {
            return send(res, 400, { error: 'invalid_request' });
          }
          const sessionToken = accountSession(req);
          try {
            if (sessionToken) accounts.revokeSession({ sessionToken });
          } catch (error) {
            if (error?.code !== 'DENIED') throw error;
          }
          return send(res, 200, { signedOut: true }, { 'set-cookie': `${accountCookie}=; ${cookieAttributes}; Max-Age=0` });
        }
        const input = await readJson(req);
        if (Object.keys(input).some(key => !['accountId', 'password'].includes(key)) ||
            typeof input.accountId !== 'string' || typeof input.password !== 'string') throw new TypeError('Invalid login arguments');
        const account = await accounts.login({ accountId: input.accountId, password: input.password, source: req.socket.remoteAddress });
        const lifetime = Math.floor((account.expiresAt - account.authenticatedAt) / 1000);
        if (!sessionTokenPattern.test(account.sessionToken) || !Number.isSafeInteger(lifetime) || lifetime < 1) {
          return send(res, 500, { error: 'service_unavailable' });
        }
        return send(res, 200, { accountId: account.accountId, expiresAt: account.expiresAt }, {
          'set-cookie': `${accountCookie}=${account.sessionToken}; ${cookieAttributes}; Max-Age=${lifetime}`,
        });
      }
      if (req.method === 'POST' && target === '/ac/device/session/rotate') {
        if (Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) return send(res, 400, { error: 'invalid_request' });
        const account = accounts ? accounts.authenticate({ sessionToken: accountSession(req) }) : null;
        const result = devices.rotateSession(ingressFor(req.socket, account?.accountId), proof(req));
        if (account && result.accountId !== account.accountId) return send(res, 404, { error: 'unavailable' });
        return send(res, 200, result);
      }
      if (req.method === 'POST' && ['/ac/device/enrollment', '/ac/device/challenge', '/ac/device/session'].includes(target)) {
        const input = await readJson(req);
        const account = accounts ? accounts.authenticate({ sessionToken: accountSession(req) }) : null;
        let accountId = account?.accountId;
        if (!accounts && target === '/ac/device/enrollment') accountId = await identifyEnrollment(req);
        if (account && Object.hasOwn(input, 'accountId') && input.accountId !== accountId) {
          return send(res, 404, { error: 'unavailable' });
        }
        const ingress = ingressFor(req.socket, accountId);
        let result;
        if (target === '/ac/device/enrollment') result = devices.requestEnrollment(ingress, input);
        if (target === '/ac/device/challenge') result = devices.requestChallenge(ingress, input);
        if (target === '/ac/device/session') result = devices.authenticate(ingress, input);
        return send(res, 200, result);
      }
      if (downloadArtifact && req.method === 'GET' && downloadRoute.test(target)) {
        if (Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) {
          return send(res, 400, { error: 'invalid_request' });
        }
        const account = accounts.authenticate({ sessionToken: accountSession(req) });
        const device = devices.authorizeRequest(ingressFor(req.socket, account.accountId), proof(req), {
          requiredScope: 'artifact.download',
        });
        if (device.accountId !== account.accountId) return send(res, 404, { error: 'unavailable' });
        const artifact = downloadArtifact({ account, device, path: target });
        if (!Buffer.isBuffer(artifact?.data) || artifact.data.length > 16 * 1024 * 1024) {
          return send(res, 404, { error: 'unavailable' });
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store',
          'content-disposition': 'attachment; filename="artifact.bin"', 'content-length': artifact.data.length,
          'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
          'referrer-policy': 'no-referrer' });
        return res.end(artifact.data);
      }
      const matched = projectRoute.exec(target);
      if (!matched) return send(res, 404, { error: 'unavailable' });
      if (req.method !== 'GET' || Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) {
        return send(res, 405, { error: 'read_only' });
      }
      const [, projectId, taskId] = matched;
      const account = accounts ? accounts.authenticate({ sessionToken: accountSession(req) }) : null;
      const verified = devices.authorizeRequest(ingressFor(req.socket, account?.accountId), proof(req), { requiredScope: 'console.read' });
      if (account && verified.accountId !== account.accountId) return send(res, 404, { error: 'unavailable' });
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
