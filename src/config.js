import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { createCasVerifier } from './auth.js'
import { createScanner } from './jobs.js'

function json(env, name, fallback) {
  if (!env[name]) return fallback
  try { return JSON.parse(env[name]) } catch { throw new Error(`${name} must be valid JSON`) }
}

function integer(env, name, fallback, min, max) {
  if (env[name] === undefined || env[name] === '') return fallback
  const result = Number(env[name])
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error(`${name} must be an integer in ${min}..${max}`)
  return result
}

function bootstrapSubjects(env) {
  const value = json(env, 'WORKSHOP_ADMIN_SUBJECTS_JSON', [])
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' ||
    !['tenantId', 'issuer', 'subject'].every(name => typeof row[name] === 'string' && row[name].trim()))) {
    throw new Error('WORKSHOP_ADMIN_SUBJECTS_JSON must contain tenantId/issuer/subject records')
  }
  return value
}

function mockVerifier(env) {
  const value = json(env, 'WORKSHOP_MOCK_TICKETS_JSON', {})
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('WORKSHOP_MOCK_TICKETS_JSON must be a ticket map')
  const tickets = new Map(Object.entries(value))
  return async ticket => {
    const identity = tickets.get(ticket) ?? null
    tickets.delete(ticket)
    return identity
  }
}

function parseProxy(env) {
  if (!env.WORKSHOP_TRUST_PROXY) return false
  const networks = env.WORKSHOP_TRUST_PROXY.split(',').map(item => item.trim())
  for (const network of networks) {
    const [address, bits, extra] = network.split('/')
    const family = isIP(address)
    if (!family || extra !== undefined || (bits !== undefined && (!/^[0-9]{1,3}$/u.test(bits) || Number(bits) < 1 || Number(bits) > (family === 4 ? 32 : 128)))) {
      throw new Error('WORKSHOP_TRUST_PROXY must be a comma-separated list of trusted proxy IPs or CIDRs')
    }
  }
  return networks
}

export function loadConfig(env = process.env) {
  const mode = env.WORKSHOP_MODE || 'production'
  if (mode !== 'production' && mode !== 'development') throw new Error('WORKSHOP_MODE must be production or development')
  const host = env.WORKSHOP_HOST || '127.0.0.1'
  const port = integer(env, 'WORKSHOP_PORT', 3100, 1, 65535)
  const development = mode === 'development'
  const dataDir = resolve(env.WORKSHOP_DATA_DIR || (development ? 'data/development' : 'data/production'))
  const trustProxy = parseProxy(env)
  if (development && (!['127.0.0.1', '::1'].includes(host) || trustProxy)) {
    throw new Error('Development mode requires a loopback IP and no trusted proxy')
  }
  const command = env.WORKSHOP_SCAN_COMMAND
  if (!development && !command) throw new Error('WORKSHOP_SCAN_COMMAND is required in production')
  if (!development && !env.CAS_ISSUER) throw new Error('CAS_ISSUER is required in production')
  const args = json(env, 'WORKSHOP_SCAN_ARGS_JSON', [])
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('WORKSHOP_SCAN_ARGS_JSON must be a JSON array of strings')
  const scanPackage = command ? createScanner({ command, args,
    timeoutMs: integer(env, 'WORKSHOP_SCAN_TIMEOUT_MS', 30_000, 100, 120_000) }) : async () => {}
  const verifyTicket = development ? mockVerifier(env) : createCasVerifier({
    validationUrl: env.CAS_VALIDATION_URL, serviceUrl: env.CAS_SERVICE_URL, issuer: env.CAS_ISSUER,
    tenantId: env.CAS_TENANT_ID, tenantAttribute: env.CAS_TENANT_ATTRIBUTE,
    tenantMap: json(env, 'CAS_TENANT_MAP_JSON', undefined), subjectAttribute: env.CAS_SUBJECT_ATTRIBUTE,
    displayNameAttribute: env.CAS_DISPLAY_NAME_ATTRIBUTE, emailAttribute: env.CAS_EMAIL_ATTRIBUTE,
    timeoutMs: integer(env, 'CAS_TIMEOUT_MS', 5000, 100, 30_000),
  })
  return { mode, host, port, dataDir, verifyTicket, scanPackage, adminSubjects: bootstrapSubjects(env), trustProxy,
    quotaBytes: integer(env, 'WORKSHOP_TENANT_QUOTA_BYTES', 2 * 1024 ** 3, 1, Number.MAX_SAFE_INTEGER),
    retentionDays: integer(env, 'WORKSHOP_AUDIT_RETENTION_DAYS', 180, 1, 3650),
    sessionSeconds: integer(env, 'WORKSHOP_SESSION_SECONDS', 1800, 60, 86_400),
    globalRate: integer(env, 'WORKSHOP_RATE_PER_MINUTE', 300, 1, 100_000),
    authRate: integer(env, 'WORKSHOP_AUTH_RATE_PER_MINUTE', 20, 1, 100_000),
    uploadRate: integer(env, 'WORKSHOP_UPLOAD_RATE_PER_MINUTE', 10, 1, 100_000),
    uploadConcurrency: integer(env, 'WORKSHOP_UPLOAD_CONCURRENCY', 8, 1, 100),
  }
}
