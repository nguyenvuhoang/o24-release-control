
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ControlConfig, EnvironmentConfig } from './types'
import { getProjectProfile, resolveProjectCode, type ProjectCode } from './projectProfile'

const envPattern = /\$\{([A-Z0-9_]+)\}/g

function resolveEnvironmentVariables(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(envPattern, (_, name: string) => process.env[name] ?? '')
  }

  if (Array.isArray(value)) {
    return value.map(resolveEnvironmentVariables)
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        resolveEnvironmentVariables(child),
      ]),
    )
  }

  return value
}

/**
 * Thrown only for a Cloudflare Access configuration mistake (exactly one of
 * cfAccessClientId/cfAccessClientSecret set) on one specific environment —
 * never for a missing required field (code/name/baseUrl/apiKey/apiSecret),
 * which stays fatal for the whole config load, same as before this class
 * existed. Callers use this to isolate the failure to that one environment
 * instead of taking the rest of Control Center offline over it.
 */
export class CloudflareAccessConfigError extends Error {
  constructor(
    public readonly environmentCode: string,
    message: string,
  ) {
    super(message)
    this.name = 'CloudflareAccessConfigError'
  }
}

export async function loadControlConfig(): Promise<ControlConfig> {
  const configPath = resolveControlConfigPath(
    process.cwd(),
    process.env.CONTROL_CONFIG_PATH,
    resolveProjectCode(process.env.RELEASE_PROJECT),
  )

  const raw = await fs.readFile(configPath, 'utf8')
  const parsed = resolveEnvironmentVariables(JSON.parse(raw)) as ControlConfig

  if (!Array.isArray(parsed.environments) || parsed.environments.length === 0) {
    throw new Error('No environments are configured')
  }

  const candidates = parsed.environments
    .filter((environment) => environment.enabled !== false)
    .sort((a, b) => a.order - b.order)

  if (candidates.length === 0) {
    throw new Error('No enabled environments are configured')
  }

  const seen = new Set<string>()
  const environments: EnvironmentConfig[] = []

  for (const environment of candidates) {
    // Required fields — a failure here is fatal for the whole config load,
    // exactly as before this change.
    validateEnvironment(environment)

    if (seen.has(environment.code)) {
      throw new Error(`Duplicate environment code: ${environment.code}`)
    }
    seen.add(environment.code)

    try {
      normalizeCloudflareAccessCredentials(environment)
    } catch (error) {
      if (!(error instanceof CloudflareAccessConfigError)) throw error
      // Fail closed for THIS environment only: never run with a
      // half-configured Cloudflare Access header pair, and never let one
      // environment's credential typo take every other environment
      // offline. The thrown message carries only the environment code and
      // the missing field's name — never a credential value.
      console.error('[config] excluding environment: Cloudflare Access credentials are incomplete', {
        environment: error.environmentCode,
        reason: error.message,
      })
      continue
    }

    environments.push(environment)
  }

  if (environments.length === 0) {
    throw new Error('No enabled environments are configured')
  }

  parsed.environments = environments
  return parsed
}

export function resolveControlConfigPath(
  cwd: string,
  explicitPath?: string,
  projectCode: ProjectCode = 'ips',
): string {
  if (explicitPath?.trim()) {
    return path.resolve(cwd, explicitPath.trim())
  }

  return path.join(cwd, 'config', getProjectProfile(projectCode).configFile)
}

function validateEnvironment(environment: EnvironmentConfig): void {
  if (!environment.code || !environment.name || !environment.baseUrl) {
    throw new Error('Each environment requires code, name and baseUrl')
  }

  if (!environment.apiKey || !environment.apiSecret || environment.apiSecret.length < 32) {
    throw new Error(`Environment ${environment.code} is missing a valid API key/secret`)
  }

  const url = new URL(environment.baseUrl)

  if (url.protocol !== 'https:' && process.env.ALLOW_HTTP_AGENTS !== 'true') {
    throw new Error(`Environment ${environment.code} must use HTTPS`)
  }
}

/**
 * Cloudflare Access is optional per environment: neither credential set is
 * the unchanged legacy behavior, both set enables it. Exactly one set is a
 * configuration mistake — it must fail closed (reject this environment)
 * rather than either silently send an incomplete header pair or silently
 * skip Access when Cloudflare's edge may already be enforcing it.
 *
 * Also normalizes both fields in place to either a trimmed non-empty string
 * or `undefined`, so a whitespace-only value (e.g. a stray " ") can never
 * satisfy agent.ts's `if (cfAccessClientId && cfAccessClientSecret)` check
 * on its own, and an unset `${VAR}` placeholder (which resolves to `''`)
 * reads the same as "not configured" everywhere downstream.
 */
function normalizeCloudflareAccessCredentials(environment: EnvironmentConfig): void {
  const clientId = (environment.cfAccessClientId ?? '').trim()
  const clientSecret = (environment.cfAccessClientSecret ?? '').trim()
  const hasId = clientId.length > 0
  const hasSecret = clientSecret.length > 0

  if (hasId !== hasSecret) {
    const missingField = hasId ? 'cfAccessClientSecret' : 'cfAccessClientId'
    throw new CloudflareAccessConfigError(
      environment.code,
      `Environment ${environment.code}: Cloudflare Access is partially configured (missing "${missingField}") — set both cfAccessClientId and cfAccessClientSecret, or neither.`,
    )
  }

  environment.cfAccessClientId = clientId || undefined
  environment.cfAccessClientSecret = clientSecret || undefined
}

export async function getEnvironment(code: string): Promise<EnvironmentConfig> {
  const config = await loadControlConfig()

  const environment = config.environments.find((item) => item.code === code)

  if (!environment) {
    throw new Error(`Unknown environment: ${code}`)
  }

  return environment
}

export function getDataPath(fileName: string): string {
  const dataDir = process.env.CONTROL_DATA_DIR ?? '/data'
  return path.join(dataDir, fileName)
}
