import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { CloudflareAccessConfigError, loadControlConfig, resolveControlConfigPath } from './config'

// Directory holding the real, shipped config files (environments.ips.json,
// environments.w4s.json, environments.json) — resolved from this test
// file's own location so it doesn't depend on the test runner's cwd.
const CONFIG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config')

const FAKE_SECRET = 'x'.repeat(32)

/** Sets env vars for the duration of fn(), then restores whatever was there before (including "unset"). */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const previous: Record<string, string | undefined> = {}
  for (const key of Object.keys(vars)) previous[key] = process.env[key]
  Object.assign(process.env, vars)
  try {
    return await fn()
  } finally {
    for (const key of Object.keys(vars)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

/** Captures every console.error(...args) call made during fn(), then restores console.error. */
async function withCapturedConsoleError<T>(fn: () => Promise<T>): Promise<{ result: T; logs: unknown[][] }> {
  const original = console.error
  const logs: unknown[][] = []
  console.error = (...args: unknown[]) => {
    logs.push(args)
  }
  try {
    const result = await fn()
    return { result, logs }
  } finally {
    console.error = original
  }
}

test('resolveControlConfigPath prefers an explicit absolute path', () => {
  const cwd = path.resolve('test-workspace')
  const explicitPath = path.resolve('etc', 'o24', 'environments.json')

  assert.equal(
    resolveControlConfigPath(cwd, explicitPath),
    explicitPath,
  )
})

test('resolveControlConfigPath resolves an explicit relative path from cwd', () => {
  const cwd = path.resolve('test-workspace')
  const explicitPath = path.join('custom', 'environments.json')

  assert.equal(
    resolveControlConfigPath(cwd, explicitPath),
    path.resolve(cwd, explicitPath),
  )
})

// ---- Cloudflare Access regression coverage (see docs audit): every shipped
// config file must resolve cfAccessClientId/cfAccessClientSecret the same
// way it already resolves apiKey/apiSecret — per environment, per project —
// and must keep working unchanged when those two vars are left unset. ----

test('environments.ips.json resolves cfAccessClientId/cfAccessClientSecret per environment (DEV/UAT/PROD) from their own env vars', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.ips.json'),
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
      DEV_CF_ACCESS_CLIENT_ID: 'dev-cid',
      DEV_CF_ACCESS_CLIENT_SECRET: 'dev-csecret',
      UAT_CF_ACCESS_CLIENT_ID: 'uat-cid',
      UAT_CF_ACCESS_CLIENT_SECRET: 'uat-csecret',
      PROD_CF_ACCESS_CLIENT_ID: 'prod-cid',
      PROD_CF_ACCESS_CLIENT_SECRET: 'prod-csecret',
    },
    async () => {
      const config = await loadControlConfig()
      const byCode = Object.fromEntries(config.environments.map((e) => [e.code, e]))
      assert.equal(byCode.DEV.cfAccessClientId, 'dev-cid')
      assert.equal(byCode.DEV.cfAccessClientSecret, 'dev-csecret')
      assert.equal(byCode.UAT.cfAccessClientId, 'uat-cid')
      assert.equal(byCode.UAT.cfAccessClientSecret, 'uat-csecret')
      assert.equal(byCode.PROD.cfAccessClientId, 'prod-cid')
      assert.equal(byCode.PROD.cfAccessClientSecret, 'prod-csecret')
    },
  ))

test('environments.w4s.json resolves cfAccessClientId/cfAccessClientSecret per environment, independently of the IPS config', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.w4s.json'),
      W4S_DEV_AGENT_URL: 'https://deploy-dev-w4s.example.com',
      W4S_UAT_AGENT_URL: 'https://deploy-uat-w4s.example.com',
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      DEV_CF_ACCESS_CLIENT_ID: 'w4s-dev-cid',
      DEV_CF_ACCESS_CLIENT_SECRET: 'w4s-dev-csecret',
      UAT_CF_ACCESS_CLIENT_ID: 'w4s-uat-cid',
      UAT_CF_ACCESS_CLIENT_SECRET: 'w4s-uat-csecret',
    },
    async () => {
      const config = await loadControlConfig()
      // PROD stays disabled in environments.w4s.json (unrelated to this
      // change) — only DEV/UAT come back from loadControlConfig().
      const byCode = Object.fromEntries(config.environments.map((e) => [e.code, e]))
      assert.equal(Object.keys(byCode).sort().join(','), 'DEV,UAT')
      assert.equal(byCode.DEV.cfAccessClientId, 'w4s-dev-cid')
      assert.equal(byCode.DEV.cfAccessClientSecret, 'w4s-dev-csecret')
      assert.equal(byCode.UAT.cfAccessClientId, 'w4s-uat-cid')
      assert.equal(byCode.UAT.cfAccessClientSecret, 'w4s-uat-csecret')
    },
  ))

test('environments.json (default/legacy config) also resolves cfAccessClientId/cfAccessClientSecret per environment', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.json'),
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
      PROD_CF_ACCESS_CLIENT_ID: 'prod-cid',
      PROD_CF_ACCESS_CLIENT_SECRET: 'prod-csecret',
    },
    async () => {
      const config = await loadControlConfig()
      const byCode = Object.fromEntries(config.environments.map((e) => [e.code, e]))
      assert.equal(byCode.PROD.cfAccessClientId, 'prod-cid')
      assert.equal(byCode.PROD.cfAccessClientSecret, 'prod-csecret')
      // DEV/UAT never had their CF vars set in this run — they must resolve
      // to undefined (never throw, never a stray ''), the same "not
      // configured" shape normalizeCloudflareAccessCredentials() always
      // produces, so an environment with no Cloudflare Access configured
      // keeps loading exactly like before this change.
      assert.equal(byCode.DEV.cfAccessClientId, undefined)
      assert.equal(byCode.DEV.cfAccessClientSecret, undefined)
      assert.equal(byCode.UAT.cfAccessClientId, undefined)
      assert.equal(byCode.UAT.cfAccessClientSecret, undefined)
    },
  ))

test('loadControlConfig never throws when Cloudflare Access env vars are entirely unset — a fully-unconfigured environment still loads', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.ips.json'),
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
    },
    async () => {
      const config = await loadControlConfig()
      assert.equal(config.environments.length, 3)
      for (const environment of config.environments) {
        assert.equal(environment.cfAccessClientId, undefined)
        assert.equal(environment.cfAccessClientSecret, undefined)
      }
    },
  ))

// ---- Partial-credential fail-closed validation (Security Hardening) ----

test('CloudflareAccessConfigError exposes the environment code and a message naming only the missing field, never a credential value', () => {
  const error = new CloudflareAccessConfigError(
    'PROD',
    'Environment PROD: Cloudflare Access is partially configured (missing "cfAccessClientSecret") — set both cfAccessClientId and cfAccessClientSecret, or neither.',
  )
  assert.equal(error.name, 'CloudflareAccessConfigError')
  assert.equal(error.environmentCode, 'PROD')
  assert.match(error.message, /cfAccessClientSecret/)
})

test('a missing Client Secret (Client Id set alone) excludes only that environment — DEV/UAT keep working, PROD does not come back', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.ips.json'),
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
      PROD_CF_ACCESS_CLIENT_ID: 'prod-cid-only',
      // PROD_CF_ACCESS_CLIENT_SECRET intentionally left unset
    },
    async () => {
      const { result: config, logs } = await withCapturedConsoleError(() => loadControlConfig())
      const byCode = Object.fromEntries(config.environments.map((e) => [e.code, e]))
      assert.equal(Object.keys(byCode).sort().join(','), 'DEV,UAT', 'PROD must be excluded, DEV/UAT must still load')

      const serializedLogs = JSON.stringify(logs)
      assert.match(serializedLogs, /PROD/)
      assert.match(serializedLogs, /cfAccessClientSecret/)
      assert.equal(serializedLogs.includes('prod-cid-only'), false, 'the configured client id value must never appear in the log')
    },
  ))

test('a missing Client Id (Client Secret set alone) excludes only that environment', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.ips.json'),
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
      PROD_CF_ACCESS_CLIENT_SECRET: 'prod-secret-only',
      // PROD_CF_ACCESS_CLIENT_ID intentionally left unset
    },
    async () => {
      const { result: config, logs } = await withCapturedConsoleError(() => loadControlConfig())
      const byCode = Object.fromEntries(config.environments.map((e) => [e.code, e]))
      assert.equal(Object.keys(byCode).sort().join(','), 'DEV,UAT')

      const serializedLogs = JSON.stringify(logs)
      assert.match(serializedLogs, /cfAccessClientId/)
      assert.equal(serializedLogs.includes('prod-secret-only'), false, 'the configured client secret value must never appear in the log')
    },
  ))

test('whitespace-only credentials on BOTH sides count as "not configured" — valid, normalized to undefined, environment keeps loading', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.ips.json'),
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
      PROD_CF_ACCESS_CLIENT_ID: '   ',
      PROD_CF_ACCESS_CLIENT_SECRET: '\t\t',
    },
    async () => {
      const config = await loadControlConfig()
      const byCode = Object.fromEntries(config.environments.map((e) => [e.code, e]))
      assert.equal(Object.keys(byCode).sort().join(','), 'DEV,PROD,UAT', 'whitespace-only on both sides must not exclude the environment')
      assert.equal(byCode.PROD.cfAccessClientId, undefined)
      assert.equal(byCode.PROD.cfAccessClientSecret, undefined)
    },
  ))

test('a whitespace-only credential on only ONE side is treated as missing, not as a real value — fails closed like any other partial pair', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.ips.json'),
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
      PROD_CF_ACCESS_CLIENT_ID: '   ',
      PROD_CF_ACCESS_CLIENT_SECRET: 'a-real-secret-value',
    },
    async () => {
      const config = await loadControlConfig()
      const byCode = Object.fromEntries(config.environments.map((e) => [e.code, e]))
      assert.equal(Object.keys(byCode).sort().join(','), 'DEV,UAT', 'a whitespace-only id with a real secret must fail closed and exclude PROD')
    },
  ))

test('a credential value with surrounding whitespace is trimmed, not rejected, when the OTHER side is also real', () =>
  withEnv(
    {
      CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.ips.json'),
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
      PROD_CF_ACCESS_CLIENT_ID: '  padded-cid  ',
      PROD_CF_ACCESS_CLIENT_SECRET: '  padded-secret  ',
    },
    async () => {
      const config = await loadControlConfig()
      const byCode = Object.fromEntries(config.environments.map((e) => [e.code, e]))
      assert.equal(byCode.PROD.cfAccessClientId, 'padded-cid')
      assert.equal(byCode.PROD.cfAccessClientSecret, 'padded-secret')
    },
  ))

test('IPS and W4S credential isolation at runtime: the SAME env var names (DEV_CF_ACCESS_CLIENT_ID, etc.) feed both config files — isolation between the two projects comes from running them as separate deployments/processes with different env var VALUES, not from any code-level separation', () =>
  withEnv(
    {
      // Simulates what a single Vercel project's env actually looks like for
      // ONE RELEASE_PROJECT at a time: there is only one value per var name,
      // regardless of which config file (ips vs w4s) reads it.
      DEV_AGENT_KEY: 'dev-key',
      DEV_AGENT_SECRET: FAKE_SECRET,
      UAT_AGENT_KEY: 'uat-key',
      UAT_AGENT_SECRET: FAKE_SECRET,
      PROD_AGENT_KEY: 'prod-key',
      PROD_AGENT_SECRET: FAKE_SECRET,
      DEV_CF_ACCESS_CLIENT_ID: 'shared-var-name-value',
      DEV_CF_ACCESS_CLIENT_SECRET: 'shared-var-name-secret',
      W4S_DEV_AGENT_URL: 'https://deploy-dev-w4s.example.com',
      W4S_UAT_AGENT_URL: 'https://deploy-uat-w4s.example.com',
      UAT_CF_ACCESS_CLIENT_ID: 'uat-cid',
      UAT_CF_ACCESS_CLIENT_SECRET: 'uat-csecret',
    },
    async () => {
      const ipsConfig = await withEnv({ CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.ips.json') }, () => loadControlConfig())
      const w4sConfig = await withEnv({ CONTROL_CONFIG_PATH: path.join(CONFIG_DIR, 'environments.w4s.json') }, () => loadControlConfig())
      const ipsDev = ipsConfig.environments.find((e) => e.code === 'DEV')!
      const w4sDev = w4sConfig.environments.find((e) => e.code === 'DEV')!
      // This is the expected (and only) behavior in-process: both resolve to
      // the identical value, because DEV_CF_ACCESS_CLIENT_ID has exactly one
      // value in this process's env. Real isolation between the IPS and W4S
      // deployments is NOT enforced by this code — see the written report's
      // "Additional Security Review" section for the operational control
      // this depends on instead (two separate Vercel projects/environments).
      assert.equal(ipsDev.cfAccessClientId, 'shared-var-name-value')
      assert.equal(w4sDev.cfAccessClientId, 'shared-var-name-value')
    },
  ))