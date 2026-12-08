import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'
import { callAgent, streamAgent } from './agent'
import type { EnvironmentConfig } from './types'

// Cloudflare Access regression coverage (see docs audit). These tests pin
// down the exact contract buildRequest()/callAgent()/streamAgent() must keep
// as Cloudflare Access support is rolled out environment-by-environment:
// the native HMAC auth (X-O24-Agent-Key/Signature/Timestamp) must never
// change shape, CF-Access headers must be all-or-nothing, and secrets must
// never leak into a thrown error or a log line.

const BASE_ENV: EnvironmentConfig = {
  code: 'PROD',
  name: 'Production',
  baseUrl: 'https://fake-agent.example.com',
  apiKey: 'fake-agent-key',
  apiSecret: 'fake-agent-secret-at-least-32-characters-long',
  order: 3,
  enabled: true,
}

type CapturedRequest = { url: string; headers: Record<string, string> }

function mockFetchCapture(response: () => Response): { capture: () => CapturedRequest; restore: () => void } {
  const originalFetch = globalThis.fetch
  let captured: CapturedRequest | undefined
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    captured = { url: String(url), headers: { ...(init?.headers as Record<string, string>) } }
    return response()
  }) as typeof fetch
  return {
    capture: () => {
      if (!captured) throw new Error('fetch was never called')
      return captured
    },
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

function okJson(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** Recomputes the expected HMAC signature the same way buildRequest() does, from the headers/body it actually sent. */
function expectedSignature(env: EnvironmentConfig, method: string, url: URL, timestamp: string, encodedBody: string): string {
  const bodyHash = createHash('sha256').update(encodedBody).digest('hex')
  const canonical = `${method}\n${url.pathname}${url.search}\n${timestamp}\n${bodyHash}`
  return createHmac('sha256', env.apiSecret).update(canonical).digest('hex')
}

// ---- CF-Access headers: all-or-nothing, never a substitute for HMAC ----

test('callAgent sends no CF-Access headers when the environment has no Cloudflare Access configuration (unchanged legacy behavior)', async () => {
  const { capture, restore } = mockFetchCapture(() => okJson({ ok: true }))
  try {
    await callAgent(BASE_ENV, '/api/status')
    const { headers } = capture()
    assert.equal('CF-Access-Client-Id' in headers, false)
    assert.equal('CF-Access-Client-Secret' in headers, false)
    assert.equal(headers['X-O24-Agent-Key'], BASE_ENV.apiKey)
    assert.ok(headers['X-O24-Signature'])
    assert.ok(headers['X-O24-Timestamp'])
  } finally {
    restore()
  }
})

test('callAgent sends both CF-Access headers when both client id and secret are configured', async () => {
  const env: EnvironmentConfig = { ...BASE_ENV, cfAccessClientId: 'cid-prod', cfAccessClientSecret: 'csecret-prod' }
  const { capture, restore } = mockFetchCapture(() => okJson({ ok: true }))
  try {
    await callAgent(env, '/api/status')
    const { headers } = capture()
    assert.equal(headers['CF-Access-Client-Id'], 'cid-prod')
    assert.equal(headers['CF-Access-Client-Secret'], 'csecret-prod')
  } finally {
    restore()
  }
})

for (const partial of [
  { cfAccessClientId: 'cid-only' },
  { cfAccessClientSecret: 'secret-only' },
] as const) {
  test(`callAgent sends neither CF-Access header when only one credential is configured (${Object.keys(partial)[0]} alone) — current behavior is all-or-nothing, never a partial/incomplete header pair`, async () => {
    const env: EnvironmentConfig = { ...BASE_ENV, ...partial }
    const { capture, restore } = mockFetchCapture(() => okJson({ ok: true }))
    try {
      await callAgent(env, '/api/status')
      const { headers } = capture()
      assert.equal('CF-Access-Client-Id' in headers, false)
      assert.equal('CF-Access-Client-Secret' in headers, false)
    } finally {
      restore()
    }
  })
}

test('streamAgent follows the exact same CF-Access header contract as callAgent', async () => {
  const noCf = mockFetchCapture(() => new Response('data: ok\n\n', { status: 200 }))
  try {
    await streamAgent(BASE_ENV, '/api/operations/1/stream')
    const { headers } = noCf.capture()
    assert.equal('CF-Access-Client-Id' in headers, false)
    assert.equal('CF-Access-Client-Secret' in headers, false)
  } finally {
    noCf.restore()
  }

  const withCf = mockFetchCapture(() => new Response('data: ok\n\n', { status: 200 }))
  try {
    const env: EnvironmentConfig = { ...BASE_ENV, cfAccessClientId: 'cid-prod', cfAccessClientSecret: 'csecret-prod' }
    await streamAgent(env, '/api/operations/1/stream')
    const { headers } = withCf.capture()
    assert.equal(headers['CF-Access-Client-Id'], 'cid-prod')
    assert.equal(headers['CF-Access-Client-Secret'], 'csecret-prod')
  } finally {
    withCf.restore()
  }
})

test('CF-Access credentials never override or alter the native HMAC signature — same canonical formula with or without them', async () => {
  const withoutCf = mockFetchCapture(() => okJson({ ok: true }))
  let withoutCfRequest: CapturedRequest
  try {
    await callAgent(BASE_ENV, '/api/status?x=1')
    withoutCfRequest = withoutCf.capture()
  } finally {
    withoutCf.restore()
  }

  const withCf = mockFetchCapture(() => okJson({ ok: true }))
  let withCfRequest: CapturedRequest
  try {
    const env: EnvironmentConfig = { ...BASE_ENV, cfAccessClientId: 'cid-prod', cfAccessClientSecret: 'csecret-prod' }
    await callAgent(env, '/api/status?x=1')
    withCfRequest = withCf.capture()
  } finally {
    withCf.restore()
  }

  for (const request of [withoutCfRequest, withCfRequest]) {
    const url = new URL(request.url)
    const timestamp = request.headers['X-O24-Timestamp']
    const expected = expectedSignature(BASE_ENV, 'GET', url, timestamp, '')
    assert.equal(request.headers['X-O24-Signature'], expected)
    assert.equal(request.headers['X-O24-Agent-Key'], BASE_ENV.apiKey)
  }
})

// ---- No secret ever reaches an error message or a log line ----

function withCapturedConsoleError<T>(fn: () => Promise<T>): Promise<{ result?: T; error?: unknown; logs: unknown[][] }> {
  const original = console.error
  const logs: unknown[][] = []
  console.error = (...args: unknown[]) => {
    logs.push(args)
  }
  return fn()
    .then((result) => ({ result, logs }))
    .catch((error) => ({ error, logs }))
    .finally(() => {
      console.error = original
    }) as Promise<{ result?: T; error?: unknown; logs: unknown[][] }>
}

test('an invalid-JSON agent response never leaks the CF-Access or HMAC secret into the thrown error or console.error', async () => {
  const env: EnvironmentConfig = { ...BASE_ENV, cfAccessClientId: 'cid-prod', cfAccessClientSecret: 'super-secret-cf-value' }
  const { restore } = mockFetchCapture(() => new Response('not json at all', { status: 200, headers: { 'content-type': 'application/json' } }))
  try {
    const outcome = await withCapturedConsoleError(() => callAgent(env, '/api/status'))
    assert.ok(outcome.error instanceof Error)
    const serializedLogs = JSON.stringify(outcome.logs)
    for (const secret of [env.apiSecret, env.cfAccessClientSecret, env.cfAccessClientId]) {
      assert.equal((outcome.error as Error).message.includes(secret as string), false)
      assert.equal(serializedLogs.includes(secret as string), false)
    }
  } finally {
    restore()
  }
})

test('an empty-body agent response never leaks the CF-Access or HMAC secret into the thrown error or console.error', async () => {
  const env: EnvironmentConfig = { ...BASE_ENV, cfAccessClientId: 'cid-prod', cfAccessClientSecret: 'super-secret-cf-value' }
  const { restore } = mockFetchCapture(() => new Response('', { status: 200 }))
  try {
    const outcome = await withCapturedConsoleError(() => callAgent(env, '/api/status'))
    assert.ok(outcome.error instanceof Error)
    const serializedLogs = JSON.stringify(outcome.logs)
    for (const secret of [env.apiSecret, env.cfAccessClientSecret, env.cfAccessClientId]) {
      assert.equal((outcome.error as Error).message.includes(secret as string), false)
      assert.equal(serializedLogs.includes(secret as string), false)
    }
  } finally {
    restore()
  }
})

/** Captures the actual rejection from an async call — fails the test (via rethrow) if it resolves instead. */
async function captureRejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn()
  } catch (error) {
    return error
  }
  throw new Error('expected fn() to reject, but it resolved')
}

test('a non-ok agent response error message never includes the CF-Access or HMAC secret', async () => {
  const env: EnvironmentConfig = { ...BASE_ENV, cfAccessClientId: 'cid-prod', cfAccessClientSecret: 'super-secret-cf-value' }
  const { restore } = mockFetchCapture(() => new Response(JSON.stringify({ details: 'agent rejected the request' }), { status: 403, headers: { 'content-type': 'application/json' } }))
  try {
    const error = await captureRejection(() => callAgent(env, '/api/status'))
    assert.ok(error instanceof Error)
    for (const secret of [env.apiSecret, env.cfAccessClientSecret, env.cfAccessClientId]) {
      assert.equal((error as Error).message.includes(secret as string), false)
    }
  } finally {
    restore()
  }
})

// ---- Cross-origin credential leakage (Security Hardening) — REAL two-server
// integration tests. These intentionally do NOT mock fetch: they start two
// genuine local HTTP servers and prove, by counting actual requests received,
// that the redirect target is never contacted at all — not just that fetch
// was *called* with the right options. ----

type CapturingServer = {
  port: number
  requestCount: () => number
  close: () => Promise<void>
}

function startCapturingServer(respond: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<CapturingServer> {
  let count = 0
  const server = http.createServer((req, res) => {
    count += 1
    respond(req, res)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      resolve({
        port,
        requestCount: () => count,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

function respondOk(res: http.ServerResponse, body: unknown = { ok: true }): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function respondRedirect(res: http.ServerResponse, status: number, location: string): void {
  res.writeHead(status, { Location: location })
  res.end()
}

for (const status of [301, 302, 303, 307, 308]) {
  test(`HTTP ${status} redirect: the redirect target (a real, separate server) receives ZERO requests, and callAgent rejects with a clear, credential-free error`, async () => {
    const target = await startCapturingServer((_req, res) => respondOk(res))
    const origin = await startCapturingServer((_req, res) => respondRedirect(res, status, `http://127.0.0.1:${target.port}/elsewhere`))
    try {
      const env: EnvironmentConfig = { ...BASE_ENV, baseUrl: `http://127.0.0.1:${origin.port}`, cfAccessClientId: 'cid', cfAccessClientSecret: `secret-for-${status}` }
      const error = await captureRejection(() => callAgent(env, '/api/status'))
      assert.ok(error instanceof Error)
      assert.match((error as Error).message, /redirect/i)
      assert.equal((error as Error).message.includes(env.cfAccessClientSecret as string), false)
      assert.equal(origin.requestCount(), 1, `status ${status}: the agent origin itself must see exactly one request — never retried`)
      assert.equal(target.requestCount(), 0, `status ${status}: the redirect target must receive ZERO requests`)
    } finally {
      await origin.close()
      await target.close()
    }
  })
}

test('a same-origin redirect (the agent redirecting back to itself) is blocked too — never a second request, even to the same server', async () => {
  const origin = await startCapturingServer((req, res) => {
    if (req.url === '/api/status') {
      respondRedirect(res, 302, '/api/status-v2')
    } else {
      respondOk(res)
    }
  })
  try {
    const env: EnvironmentConfig = { ...BASE_ENV, baseUrl: `http://127.0.0.1:${origin.port}` }
    await assert.rejects(() => callAgent(env, '/api/status'))
    assert.equal(origin.requestCount(), 1, 'a same-origin redirect must never cause a second request, not even to the same server')
  } finally {
    await origin.close()
  }
})

test('a redirect from an https:// agent URL to an http:// target (protocol downgrade) is refused the same as any other redirect — the block is scheme-agnostic, so no local TLS cert is needed to prove the target is never contacted', async () => {
  const httpTarget = await startCapturingServer((_req, res) => respondOk(res))
  // The agent origin itself runs over plain HTTP in this test (no local TLS
  // available); what's under test is that a Location header pointing at an
  // http:// target is refused exactly like any other redirect, since
  // `redirect: 'error'` rejects on the 3xx status alone, before ever
  // inspecting (or needing to care about) either side's scheme.
  const origin = await startCapturingServer((_req, res) => respondRedirect(res, 302, `http://127.0.0.1:${httpTarget.port}/elsewhere`))
  try {
    const env: EnvironmentConfig = { ...BASE_ENV, baseUrl: `http://127.0.0.1:${origin.port}` }
    await assert.rejects(() => callAgent(env, '/api/status'))
    assert.equal(httpTarget.requestCount(), 0)
  } finally {
    await origin.close()
    await httpTarget.close()
  }
})

test('a redirect on a POST deployment request: the redirect target never receives the POST body, the deployment payload, or any credential header', async () => {
  const target = await startCapturingServer((_req, res) => respondOk(res))
  const origin = await startCapturingServer((_req, res) => respondRedirect(res, 307, `http://127.0.0.1:${target.port}/elsewhere`))
  try {
    const env: EnvironmentConfig = { ...BASE_ENV, baseUrl: `http://127.0.0.1:${origin.port}`, cfAccessClientId: 'cid', cfAccessClientSecret: 'deploy-post-secret' }
    await assert.rejects(() =>
      callAgent(env, '/api/deploy', { method: 'POST', body: { service: 'CMS', image: 'repo@sha256:deadbeef' } }),
    )
    assert.equal(origin.requestCount(), 1, 'never retried')
    assert.equal(target.requestCount(), 0, 'the redirect target must never receive the deployment POST body or any credential header')
  } finally {
    await origin.close()
    await target.close()
  }
})

test('a redirect on an SSE stream request (streamAgent) is blocked the same way — the redirect target never receives the stream request', async () => {
  const target = await startCapturingServer((_req, res) => respondOk(res))
  const origin = await startCapturingServer((_req, res) => respondRedirect(res, 302, `http://127.0.0.1:${target.port}/elsewhere`))
  try {
    const env: EnvironmentConfig = { ...BASE_ENV, baseUrl: `http://127.0.0.1:${origin.port}`, cfAccessClientId: 'cid', cfAccessClientSecret: 'sse-secret' }
    const error = await captureRejection(() => streamAgent(env, '/api/operations/1/stream'))
    assert.ok(error instanceof Error)
    assert.equal((error as Error).message.includes('sse-secret'), false)
    assert.equal(target.requestCount(), 0)
  } finally {
    await origin.close()
    await target.close()
  }
})

test('Cloudflare Access returning a redirect for invalid/expired authentication is blocked exactly like any other redirect — the Access login/challenge page never receives the service token', async () => {
  const accessLoginPage = await startCapturingServer((_req, res) => respondOk(res, { html: 'login' }))
  const agentBehindAccess = await startCapturingServer((_req, res) =>
    respondRedirect(res, 302, `http://127.0.0.1:${accessLoginPage.port}/cdn-cgi/access/login`),
  )
  try {
    const env: EnvironmentConfig = {
      ...BASE_ENV,
      baseUrl: `http://127.0.0.1:${agentBehindAccess.port}`,
      cfAccessClientId: 'expired-cid',
      cfAccessClientSecret: 'expired-secret-token',
    }
    const error = await captureRejection(() => callAgent(env, '/api/status'))
    assert.ok(error instanceof Error)
    assert.equal((error as Error).message.includes('expired-secret-token'), false)
    assert.equal(accessLoginPage.requestCount(), 0, 'the Cloudflare Access login/challenge page must never receive the service token')
  } finally {
    await agentBehindAccess.close()
    await accessLoginPage.close()
  }
})

test('a slow agent that never responds still times out via AbortController exactly as before — never misclassified as a blocked redirect', async () => {
  const slowServer = await startCapturingServer(() => {
    // Deliberately never respond — callAgent's own AbortController timeout
    // must fire, not the redirect-blocking path.
  })
  try {
    const env: EnvironmentConfig = { ...BASE_ENV, baseUrl: `http://127.0.0.1:${slowServer.port}` }
    const error = await captureRejection(() => callAgent(env, '/api/status', { timeoutMs: 150 }))
    assert.ok(error instanceof Error)
    assert.equal(/HTTP redirect/i.test((error as Error).message), false, 'a timeout must surface as the normal abort error, not our redirect-specific message')
  } finally {
    await slowServer.close()
  }
})

test('a normal (non-redirect) response still round-trips exactly as before, with a real server — the redirect guard never interferes with a successful call', async () => {
  const origin = await startCapturingServer((_req, res) => respondOk(res, { environment: 'PROD', ok: true }))
  try {
    const env: EnvironmentConfig = { ...BASE_ENV, baseUrl: `http://127.0.0.1:${origin.port}`, cfAccessClientId: 'cid', cfAccessClientSecret: 'secret' }
    const result = await callAgent(env, '/api/status')
    assert.deepEqual(result, { environment: 'PROD', ok: true })
  } finally {
    await origin.close()
  }
})
