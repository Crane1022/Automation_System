import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSafeHttpClient, SsrfError, type SafeHttpClient } from '../src/http/safe-http.js';

/**
 * P0 Issue 2 — credential / sensitive-header leakage through redirects.
 *
 * Two local HTTP servers stand in for "the allowed API" (origin A) and "some other
 * host" (origin B) a malicious or misconfigured redirect could point at. No real
 * external service or real credential is used anywhere in this file.
 */

function startEchoServer(router: (req: IncomingMessage, res: ServerResponse, port: () => number) => void, host = '127.0.0.1'): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => router(req, res, () => (server.address() as AddressInfo).port));
    server.listen(0, host, () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

// Throwaway self-signed cert for 127.0.0.1 (10-year validity, generated for this test suite
// only — not used anywhere else, not a real service's certificate).
const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEuwIBADANBgkqhkiG9w0BAQEFAASCBKUwggShAgEAAoIBAQC/QwPrcSYTNXaP
AuqOaid0xzgz7YYNGQrZVLU8mcv4vp6VFspMKsmoDDXqU+w/a+qkpRmcv9Mhk1GE
5+GSS42FEZiSdk8/xBuTgYmDlFp7nbSJ5CJprRezSGTNt9g68tL6l7mLB5UoOi3R
WGgSJbF7AATS2MQPYSEWFfXJMIjVzl7obvqripOU3K/6Ly7F+B3p6T4OrTWzzruw
pWMGcdFpmZojIxjbNl0f1qYD1rPj8gRI0Cy2e+vIMzxVqDfNHjhEeSE56dDyDLEI
IPuwLHxhLI+v/BuhS6Zi1kDoarZDQ/PHl61akIs48ipR3m/6n8IzB7bPMaLaql58
0o1PTX3RAgMBAAECgf9J+pyZhQ/lKNjNmE3W/YMleFQU7IWIAMJhgz0Bo7txth7r
gVUzq5k0lwSDuX0NSwCyOT90PKkTDkM0f+c7CbOZCk/+1s7wgI+UuUDSKZ/rZfoJ
xrmeMTA++Hwv1jHycITgHlp2RwiP9sZMzeqd76vRQmtF4vJzFcQRIY1gX0A48l67
zuhAFri3NluApUTn9pf0hBCCXcDOunzzHpeH38sY1IUvVwm4az9rlPI0uDxU93MH
iLCtv2ldJ+1imrOWJWeN+kFvPf89zrTKw/fGf0nSBcv5Zhnfhd3mcg19iGUNQrHe
38rk5iZNN84XRllAfbNSxx89XxG6dZAcn8wRxaECgYEA5n6PYswC7Y2RoeiwZXpC
LCQL+ATwX3dNkQXkP+tvsQptiX0wLNcFB/PwOuVIYv8XyPS7dyo4Wfr0Ahf3UlCT
9MRhhwKClRxTmlMnsKeWLuTvf2uqYhYZlyPzH93T7A8vuWamhgzbmClIzD2oBFuX
HuGQxwFeiWvCdtoZQ+VdM6ECgYEA1G0TNGcNx9HtM8EFAUj0ldQEHDslPaFu5c2l
uOF3By+CXrURbF84lB6bMoWYABPH5GhSZ4vi0VaUKsjJEjx2d1WGIWsrTVP+RgI6
tU2C6Nw44fRsPr0E80Z7aE2j2hbO6wanlr9zO+aVwXYWJwqTxonOHerRma/lX9Sn
UTUxHDECgYAz0dROs+scmS1ap0OxLNFftyLxubqI2/uWVSrBrB7KQLvrozeHfTfm
V9N0ikPB7fPc/BiBa/6LTD47kkPKP89jwhrjDY9qEppBIdzUfHjpRhMKJJyDvNA4
CJ8KVQbmFWv3VLqvfIiKJw30zQ/PGwBYswGnnAkzAAUST2pKt3BCwQKBgDHNhNQj
WRrA//DDTy4W8ajy9Se9QiTp5TshdLocujBIFjOoFfaneHdZmZ9FrPZPrOzC/Jbk
OABGYSSKwIFzBX9C4NiS7KsLhzDYsvTwwEFh6EApcvtei3uRybsRgNnPwSFfBQmV
xymDDRc3XUg39Z91jYp8FDoJACjwjW2/n8zxAoGBAL7o+WQpKg3KuJ3STAWRRHje
LKD6umBw0kKT1dnQolw57gajCepnrXHNXhAn+hj/60pk2A15evOSVZbyhx/pdCjP
Tc9n22lRsfKHSQBZHG3irjiJ0LJDe4Ehqam9syJ6JTrHtQHpfGK/awE/+uYtVzB4
nP9SNIo/Q4xplmIBI3O4
-----END PRIVATE KEY-----`;
const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDGjCCAgKgAwIBAgIUSpKRwL6sBxk9g1g6gbhnyZMbckQwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIwNzAyMjIyNFoXDTM2MTIw
NDAyMjIyNFowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAv0MD63EmEzV2jwLqjmondMc4M+2GDRkK2VS1PJnL+L6e
lRbKTCrJqAw16lPsP2vqpKUZnL/TIZNRhOfhkkuNhRGYknZPP8Qbk4GJg5Rae520
ieQiaa0Xs0hkzbfYOvLS+pe5iweVKDot0VhoEiWxewAE0tjED2EhFhX1yTCI1c5e
6G76q4qTlNyv+i8uxfgd6ek+Dq01s867sKVjBnHRaZmaIyMY2zZdH9amA9az4/IE
SNAstnvryDM8Vag3zR44RHkhOenQ8gyxCCD7sCx8YSyPr/wboUumYtZA6Gq2Q0Pz
x5etWpCLOPIqUd5v+p/CMwe2zzGi2qpefNKNT0190QIDAQABo2QwYjAdBgNVHQ4E
FgQUBctbRDv6Xj+xuSHZA9Gn20blXY8wHwYDVR0jBBgwFoAUBctbRDv6Xj+xuSHZ
A9Gn20blXY8wDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMA0GCSqG
SIb3DQEBCwUAA4IBAQBxGVTu3fWWTPVXuuLXxOaAfSYyi4PCb+Na4VCujXuFSM9S
ceK6Knk9yeZg7x32H1hUjir5UDswB8kgb5uLjTXruSBQts0qq48SRHuLI2VepTo2
EW/9rXkpyl1feu4Gmpdapmoo/8nj05aGSwhc8l54/A5i06zWMYlhDCriSbqecyZS
bi6qYqTMY34WE/qLwU3+03G9D8mikR/p1TXPUQ45FmIHvYnObHmF4SeTkn56Pvxq
IN/St5qwYo3Npd74fbEdUsDWRyeqTIaJsgwpz0dYnP3Ggleu98KvJLLZ9SkdufPK
wTs/LC7KkZuhyvYWTyYBF39Q25Pzh8DPyXy5rAgi
-----END CERTIFICATE-----`;

function startEchoHttpsServer(router: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, router);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

function echoHeaders(res: ServerResponse, req: IncomingMessage) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ headers: req.headers }));
}

describe('createSafeHttpClient — P0 Issue 2 (redirect header/credential leakage)', () => {
  let portA: number;
  let portB: number;
  let closeA: () => Promise<void>;
  let closeB: () => Promise<void>;
  let client: SafeHttpClient; // allows private/loopback — these are local test servers
  let strictClient: SafeHttpClient; // real SSRF posture: no private networks allowed

  beforeAll(async () => {
    const a = await startEchoServer((req, res, port) => {
      if (req.url === '/same-origin-redirect') {
        res.writeHead(302, { Location: '/same-origin-target' });
        return res.end();
      }
      if (req.url === '/same-origin-target') return echoHeaders(res, req);
      if (req.url === '/cross-origin-redirect') {
        res.writeHead(302, { Location: `http://127.0.0.1:${portB}/echo` });
        return res.end();
      }
      if (req.url === '/redirect-to-private-v4') {
        res.writeHead(302, { Location: 'http://10.0.0.5/' });
        return res.end();
      }
      if (req.url === '/redirect-to-private-v6') {
        res.writeHead(302, { Location: 'http://[fc00::1]/' });
        return res.end();
      }
      if (req.url === '/redirect-to-metadata') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        return res.end();
      }
      res.writeHead(404).end();
    });
    portA = a.port;
    closeA = a.close;

    const b = await startEchoServer((req, res) => {
      if (req.url === '/echo') return echoHeaders(res, req);
      res.writeHead(404).end();
    });
    portB = b.port;
    closeB = b.close;

    client = createSafeHttpClient({
      allowPrivateNetworks: false,
      allowedPrivateHosts: ['127.0.0.1'], // reach our two local test servers only
      maxResponseBytes: 1_000_000,
      maxRedirects: 5,
      defaultTimeoutMs: 5000,
    });
    strictClient = createSafeHttpClient({
      allowPrivateNetworks: false,
      allowedPrivateHosts: ['127.0.0.1'], // same allowance for the *initial* hop only
      maxResponseBytes: 1_000_000,
      maxRedirects: 5,
      defaultTimeoutMs: 5000,
    });
  });

  afterAll(async () => {
    await closeA();
    await closeB();
  });

  it('preserves headers across a same-origin redirect', async () => {
    const res = await client.request({
      method: 'GET',
      url: `http://127.0.0.1:${portA}/same-origin-redirect`,
      headers: { Authorization: 'Bearer same-origin-secret', 'X-Custom': 'keep-me' },
    });
    const body = JSON.parse(res.body);
    expect(body.headers['authorization']).toBe('Bearer same-origin-secret');
    expect(body.headers['x-custom']).toBe('keep-me');
  });

  it('strips Authorization and Cookie on a cross-origin redirect, keeps ordinary headers', async () => {
    const res = await client.request({
      method: 'GET',
      url: `http://127.0.0.1:${portA}/cross-origin-redirect`,
      headers: { Authorization: 'Bearer secret', Cookie: 'session=abc', 'X-Custom': 'keep-me' },
    });
    const body = JSON.parse(res.body);
    expect(body.headers['authorization']).toBeUndefined();
    expect(body.headers['cookie']).toBeUndefined();
    expect(body.headers['x-custom']).toBe('keep-me');
  });

  it('strips a custom X-Api-Key header on a cross-origin redirect (the reported bypass)', async () => {
    const res = await client.request({
      method: 'GET',
      url: `http://127.0.0.1:${portA}/cross-origin-redirect`,
      headers: { 'X-Api-Key': 'topsecret-api-key' },
    });
    const body = JSON.parse(res.body);
    expect(body.headers['x-api-key']).toBeUndefined();
  });

  it('strips X-Auth-Token on a cross-origin redirect', async () => {
    const res = await client.request({
      method: 'GET',
      url: `http://127.0.0.1:${portA}/cross-origin-redirect`,
      headers: { 'X-Auth-Token': 'topsecret-token' },
    });
    const body = JSON.parse(res.body);
    expect(body.headers['x-auth-token']).toBeUndefined();
  });

  it('strips a credential header on cross-origin redirect by name, even if that name is not on the known-sensitive list', async () => {
    // This is what makes the fix robust rather than just a longer hardcoded list:
    // the HTTP Request node tells the client exactly which header it attached from
    // a credential, and that header is dropped on any origin change — whatever it's called.
    const res = await client.request({
      method: 'GET',
      url: `http://127.0.0.1:${portA}/cross-origin-redirect`,
      headers: { 'X-Totally-Custom-Credential-Header': 'topsecret', 'X-Custom': 'keep-me' },
      credentialHeaderNames: ['X-Totally-Custom-Credential-Header'],
    });
    const body = JSON.parse(res.body);
    expect(body.headers['x-totally-custom-credential-header']).toBeUndefined();
    expect(body.headers['x-custom']).toBe('keep-me'); // ordinary headers still survive
  });

  it('strips a custom credential-shaped header name on cross-origin redirect by pattern alone (no credentialHeaderNames hint needed)', async () => {
    // "X-Partner-Credential" is not on the exact SENSITIVE_HEADER_NAMES list and the caller
    // didn't flag it via credentialHeaderNames either — isSensitiveHeaderName's token-based
    // classifier is what catches it (second-round Finding 1).
    const res = await client.request({
      method: 'GET',
      url: `http://127.0.0.1:${portA}/cross-origin-redirect`,
      headers: { 'X-Partner-Credential': 'topsecret', 'X-Custom': 'keep-me' },
    });
    const body = JSON.parse(res.body);
    expect(body.headers['x-partner-credential']).toBeUndefined();
    expect(body.headers['x-custom']).toBe('keep-me');
  });

  it('keeps a header that merely contains a risky substring (X-Idempotency-Key) across a cross-origin redirect', async () => {
    const res = await client.request({
      method: 'GET',
      url: `http://127.0.0.1:${portA}/cross-origin-redirect`,
      headers: { 'X-Idempotency-Key': 'idem-123' },
    });
    const body = JSON.parse(res.body);
    expect(body.headers['x-idempotency-key']).toBe('idem-123');
  });

  it('blocks a redirect to a private IPv4 address even when the first hop was allowed', async () => {
    await expect(
      strictClient.request({ method: 'GET', url: `http://127.0.0.1:${portA}/redirect-to-private-v4` }),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it('blocks a redirect to a private IPv6 address even when the first hop was allowed', async () => {
    await expect(
      strictClient.request({ method: 'GET', url: `http://127.0.0.1:${portA}/redirect-to-private-v6` }),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it('blocks a redirect to the cloud metadata address even when the first hop was allowed', async () => {
    await expect(
      strictClient.request({ method: 'GET', url: `http://127.0.0.1:${portA}/redirect-to-metadata` }),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it('(primitive check) scheme-downgrade on the same hostname is a different origin', () => {
    // The fix compares url.origin (scheme+host+port), not url.host (host+port only),
    // specifically so an https→http downgrade on the same hostname is treated as
    // crossing an origin boundary and strips credentials. This documents the
    // underlying WHATWG URL behaviour the fix relies on, without needing a live TLS
    // server in this test run.
    const secure = new URL('https://example.com/a');
    const plain = new URL('http://example.com/a');
    expect(secure.host).toBe(plain.host); // the old, insufficient check
    expect(secure.origin).not.toBe(plain.origin); // the new, correct check
  });
});

describe('createSafeHttpClient — second-round Finding 2 (hostname, scheme and multi-hop redirect behavior)', () => {
  // A dedicated client per test block, matching the main describe block's posture:
  // private/loopback allowed only for 127.0.0.1 (our own test servers).
  const client = createSafeHttpClient({
    allowPrivateNetworks: false,
    allowedPrivateHosts: ['127.0.0.1', '127.0.0.2'],
    maxResponseBytes: 1_000_000,
    maxRedirects: 5,
    defaultTimeoutMs: 5000,
  });

  describe('different hostname (not just a different port)', () => {
    let hostA: { port: number; close: () => Promise<void> };
    let hostB: { port: number; close: () => Promise<void> };

    beforeAll(async () => {
      // 127.0.0.1 and 127.0.0.2 are both loopback (no real DNS/network involved) but are
      // genuinely different hostnames in the URL, not merely different ports on one host —
      // this is deliberately distinct from the existing portA/portB (same host) coverage.
      hostB = await startEchoServer((req, res) => (req.url === '/echo' ? echoHeaders(res, req) : res.writeHead(404).end()), '127.0.0.2');
      hostA = await startEchoServer((req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: `http://127.0.0.2:${hostB.port}/echo` });
          return res.end();
        }
        res.writeHead(404).end();
      }, '127.0.0.1');
    });
    afterAll(async () => {
      await hostA.close();
      await hostB.close();
    });

    it('strips credentials when the redirect target is a different hostname', async () => {
      const res = await client.request({
        method: 'GET',
        url: `http://127.0.0.1:${hostA.port}/redirect`,
        headers: { Authorization: 'Bearer secret', 'X-Custom': 'keep-me' },
      });
      const body = JSON.parse(res.body);
      expect(body.headers['authorization']).toBeUndefined();
      expect(body.headers['x-custom']).toBe('keep-me');
    });
  });

  describe('different port, same hostname', () => {
    let hostA: { port: number; close: () => Promise<void> };
    let hostB: { port: number; close: () => Promise<void> };

    beforeAll(async () => {
      hostB = await startEchoServer((req, res) => (req.url === '/echo' ? echoHeaders(res, req) : res.writeHead(404).end()));
      hostA = await startEchoServer((req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: `http://127.0.0.1:${hostB.port}/echo` }); // same host, different port
          return res.end();
        }
        res.writeHead(404).end();
      });
    });
    afterAll(async () => {
      await hostA.close();
      await hostB.close();
    });

    it('strips credentials when only the port changes', async () => {
      const res = await client.request({
        method: 'GET',
        url: `http://127.0.0.1:${hostA.port}/redirect`,
        headers: { Authorization: 'Bearer secret' },
      });
      expect(JSON.parse(res.body).headers['authorization']).toBeUndefined();
    });
  });

  describe('scheme changes (real TLS, not just a URL-string comparison)', () => {
    let httpServer: { port: number; close: () => Promise<void> };
    let httpsServer: { port: number; close: () => Promise<void> };
    let originalRejectUnauthorized: string | undefined;

    beforeAll(async () => {
      // The self-signed test cert above isn't in any trust store, so TLS verification must be
      // relaxed for this block only — scoped tightly and restored in afterAll, never left on.
      originalRejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

      httpsServer = await startEchoHttpsServer((req, res) => {
        if (req.url === '/echo') return echoHeaders(res, req);
        res.writeHead(404).end();
      });
      httpServer = await startEchoServer((req, res) => {
        if (req.url === '/echo') return echoHeaders(res, req);
        res.writeHead(404).end();
      });
    });
    afterAll(async () => {
      await httpServer.close();
      await httpsServer.close();
      if (originalRejectUnauthorized === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = originalRejectUnauthorized;
    });

    it('strips credentials on an http → https upgrade redirect, and the upgrade actually completes over real TLS', async () => {
      const redirector = await startEchoServer((req, res) => {
        if (req.url === '/upgrade') {
          res.writeHead(302, { Location: `https://127.0.0.1:${httpsServer.port}/echo` });
          return res.end();
        }
        res.writeHead(404).end();
      });
      try {
        const res = await client.request({
          method: 'GET',
          url: `http://127.0.0.1:${redirector.port}/upgrade`,
          headers: { Authorization: 'Bearer secret', 'X-Custom': 'keep-me' },
        });
        expect(res.url).toMatch(/^https:/); // actually fetched over TLS, not just redirected in name
        const body = JSON.parse(res.body);
        expect(body.headers['authorization']).toBeUndefined();
        expect(body.headers['x-custom']).toBe('keep-me');
      } finally {
        await redirector.close();
      }
    });

    it('strips credentials on an https → http downgrade redirect', async () => {
      const redirector = await startEchoHttpsServer((req, res) => {
        if (req.url === '/downgrade') {
          res.writeHead(302, { Location: `http://127.0.0.1:${httpServer.port}/echo` });
          return res.end();
        }
        res.writeHead(404).end();
      });
      try {
        const res = await client.request({
          method: 'GET',
          url: `https://127.0.0.1:${redirector.port}/downgrade`,
          headers: { Authorization: 'Bearer secret', 'X-Custom': 'keep-me' },
        });
        expect(res.url).toMatch(/^http:/);
        const body = JSON.parse(res.body);
        expect(body.headers['authorization']).toBeUndefined();
        expect(body.headers['x-custom']).toBe('keep-me');
      } finally {
        await redirector.close();
      }
    });
  });

  describe('multiple redirect hops', () => {
    let hopA: { port: number; close: () => Promise<void> };
    let hopB: { port: number; close: () => Promise<void> };
    let hopC: { port: number; close: () => Promise<void> };

    beforeAll(async () => {
      hopC = await startEchoServer((req, res) => (req.url === '/final' ? echoHeaders(res, req) : res.writeHead(404).end()));
      hopB = await startEchoServer((req, res) => {
        if (req.url === '/hop2') {
          res.writeHead(302, { Location: `http://127.0.0.1:${hopC.port}/final` }); // cross-origin (different port) again
          return res.end();
        }
        res.writeHead(404).end();
      });
      hopA = await startEchoServer((req, res) => {
        if (req.url === '/hop1') {
          res.writeHead(302, { Location: `http://127.0.0.1:${hopB.port}/hop2` }); // cross-origin: first strip happens here
          return res.end();
        }
        res.writeHead(404).end();
      });
    });
    afterAll(async () => {
      await hopA.close();
      await hopB.close();
      await hopC.close();
    });

    it('strips credentials at the first cross-origin hop and they stay stripped through later hops (A → B → C, all different origins)', async () => {
      const res = await client.request({
        method: 'GET',
        url: `http://127.0.0.1:${hopA.port}/hop1`,
        headers: { Authorization: 'Bearer secret', 'X-Custom': 'keep-me' },
      });
      const body = JSON.parse(res.body);
      expect(res.url).toBe(`http://127.0.0.1:${hopC.port}/final`); // actually reached the final hop
      expect(body.headers['authorization']).toBeUndefined();
      expect(body.headers['x-custom']).toBe('keep-me'); // ordinary headers survive every hop
    });

    it('enforces maxRedirects across a chain, independent of per-hop origin checks', async () => {
      const shortClient = createSafeHttpClient({ allowPrivateNetworks: false, allowedPrivateHosts: ['127.0.0.1'], maxResponseBytes: 1_000_000, maxRedirects: 1, defaultTimeoutMs: 5000 });
      await expect(shortClient.request({ method: 'GET', url: `http://127.0.0.1:${hopA.port}/hop1` })).rejects.toThrow(/Too many redirects/);
    });
  });
});
