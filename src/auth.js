import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { SaxesParser } from 'saxes'
import { audit, transaction } from './db.js'
import { problem } from './errors.js'

const casNamespace = 'http://www.yale.edu/tp/cas'
const maxCasResponseBytes = 64 * 1024
const ticketReplayWindowMs = 15 * 60 * 1000
const casTicketPattern = /^ST-[A-Za-z0-9._~-]{1,1021}$/u
const bearerPattern = /^Bearer ([A-Za-z0-9_-]{43})$/iu
const controlCharacters = /[\p{Cc}\p{Cf}]/u
const identityFields = ['tenantId', 'issuer', 'subject']
const accountStatuses = new Set(['active', 'disabled'])

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function validText(value, max) {
  return typeof value === 'string' && value.trim() === value && value.length > 0
    && value.length <= max && !controlCharacters.test(value)
}

function identityKey(identity) {
  return JSON.stringify(identityFields.map(field => identity[field]))
}

function validIdentity(identity) {
  return identity && validText(identity.tenantId, 128) && validText(identity.issuer, 512)
    && validText(identity.subject, 256)
}

function optionalName(value) {
  return value === null || validText(value, 256) ? value : undefined
}

function optionalEmail(value) {
  if (value === null) return null
  if (validText(value, 254) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value)) return value
  return undefined
}

function displayName(row) {
  return row.nickname ?? row.iam_display_name ?? '工坊用户'
}

function actorFromRow(row) {
  return {
    userId: row.user_id,
    tenantId: row.tenant_id,
    role: row.role,
    displayName: displayName(row),
  }
}

function userView(row, self = false) {
  return {
    ...actorFromRow(row),
    ...(self ? { nickname: row.nickname, email: row.email } : {}),
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    lastLoginAt: row.last_login_at === null ? null : new Date(row.last_login_at).toISOString(),
  }
}

function inputProblem(detail) {
  return problem(400, 'INVALID_REQUEST', detail)
}

function authRequired() {
  return problem(401, 'AUTH_REQUIRED', '工坊会话无效或已过期。')
}

function oneField(body, field) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 1 || !Object.hasOwn(body, field)) {
    throw inputProblem(`请求必须仅包含 ${field} 字段。`)
  }
  return body[field]
}

function initialiseAuthTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workshop_users (
      user_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      nickname TEXT,
      iam_display_name TEXT,
      email TEXT,
      role TEXT NOT NULL CHECK (role IN ('member', 'admin')),
      status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_login_at INTEGER,
      UNIQUE (tenant_id, issuer, subject)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS workshop_users_tenant_list
      ON workshop_users (tenant_id, created_at DESC, user_id DESC);
    CREATE TABLE IF NOT EXISTS workshop_sessions (
      token_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES workshop_users (user_id),
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS workshop_sessions_user ON workshop_sessions (user_id);
    CREATE INDEX IF NOT EXISTS workshop_sessions_expiration ON workshop_sessions (expires_at);
    CREATE TABLE IF NOT EXISTS workshop_cas_replays (
      ticket_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS workshop_cas_replays_expiration ON workshop_cas_replays (expires_at);
  `)
}

function pageOptions(query, tenantId) {
  const { cursor, limit = '20', status } = query
  if (Object.keys(query).some(field => !['cursor', 'limit', 'status'].includes(field))
    || typeof limit !== 'string' || !/^(?:[1-9]|[1-9][0-9]|100)$/u.test(limit)
    || (status !== undefined && !accountStatuses.has(status))) {
    throw inputProblem('账号列表参数无效。')
  }
  if (cursor === undefined) return { limit: Number(limit), status }
  if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,768}$/u.test(cursor)) {
    throw inputProblem('账号列表游标无效。')
  }
  let position
  try {
    position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw inputProblem('账号列表游标无效。')
  }
  if (!Array.isArray(position) || position.length !== 4 || position[0] !== tenantId
    || position[1] !== (status ?? null) || !Number.isSafeInteger(position[2])
    || !validText(position[3], 36)) {
    throw inputProblem('账号列表游标无效。')
  }
  return { limit: Number(limit), status, position }
}

export function createAuth({ db, verifyTicket, adminSubjects = [], now = Date.now, sessionSeconds = 1800 }) {
  if (typeof verifyTicket !== 'function' || !Number.isSafeInteger(sessionSeconds) || sessionSeconds < 1
    || sessionSeconds > 86_400 || !Array.isArray(adminSubjects) || !adminSubjects.every(validIdentity)) {
    throw new Error('Invalid Workbench authentication configuration')
  }
  const adminKeys = new Set(adminSubjects.map(identityKey))
  initialiseAuthTables(db)

  const userById = db.prepare('SELECT * FROM workshop_users WHERE tenant_id = ? AND user_id = ?')
  const userByIdentity = db.prepare('SELECT * FROM workshop_users WHERE tenant_id = ? AND issuer = ? AND subject = ?')
  const findSession = db.prepare(`
    SELECT s.session_id, u.* FROM workshop_sessions s JOIN workshop_users u USING (user_id)
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'
  `)
  const removeSession = db.prepare('DELETE FROM workshop_sessions WHERE session_id = ?')
  const removeUserSessions = db.prepare('DELETE FROM workshop_sessions WHERE user_id = ?')
  const insertSession = db.prepare('INSERT INTO workshop_sessions VALUES (?, ?, ?, ?)')
  const expiredSessions = db.prepare('DELETE FROM workshop_sessions WHERE expires_at <= ?')
  const retiredTickets = db.prepare('DELETE FROM workshop_cas_replays WHERE expires_at <= ?')
  const findReplay = db.prepare('SELECT 1 FROM workshop_cas_replays WHERE ticket_hash = ? AND expires_at > ?')
  const consumeTicket = db.prepare('INSERT OR IGNORE INTO workshop_cas_replays VALUES (?, ?)')
  const insertUser = db.prepare(`
    INSERT INTO workshop_users (
      user_id, tenant_id, issuer, subject, iam_display_name, email, role, status, created_at, updated_at, last_login_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
  `)
  const updateLogin = db.prepare(`
    UPDATE workshop_users SET iam_display_name = ?, email = ?, updated_at = ?, last_login_at = ? WHERE user_id = ?
  `)
  const updateRole = db.prepare('UPDATE workshop_users SET role = ?, updated_at = ? WHERE user_id = ?')
  const updateNickname = db.prepare('UPDATE workshop_users SET nickname = ?, updated_at = ? WHERE user_id = ?')
  const updateStatus = db.prepare('UPDATE workshop_users SET status = ?, updated_at = ? WHERE user_id = ?')
  const activeAdmins = db.prepare("SELECT count(*) AS total FROM workshop_users WHERE tenant_id = ? AND role = 'admin' AND status = 'active'")

  function roleFor(identity) {
    return adminKeys.has(identityKey(identity)) ? 'admin' : 'member'
  }

  // Deployment configuration is authoritative for admin subjects, including after a restart.
  transaction(db, () => {
    const rows = db.prepare(`
      SELECT user_id, tenant_id AS tenantId, issuer, subject, role FROM workshop_users
    `).all()
    const changedAt = now()
    for (const row of rows) {
      const role = roleFor(row)
      if (row.role !== role) {
        updateRole.run(role, changedAt, row.user_id)
        removeUserSessions.run(row.user_id)
        audit(db, { requestId: randomUUID(), tenantId: row.tenantId, userId: null,
          action: 'auth.role.sync', resourceId: row.user_id, outcome: role })
      }
    }
  })

  function principal(request) {
    const header = request.headers.authorization
    const matched = typeof header === 'string' && bearerPattern.exec(header)
    const row = matched ? findSession.get(digest(matched[1]), now()) : undefined
    if (!row) throw authRequired()
    return { ...actorFromRow(row), sessionId: row.session_id }
  }

  function admin(request) {
    const actor = principal(request)
    if (actor.role !== 'admin') throw problem(403, 'FORBIDDEN', '需要本租户管理员权限。')
    return actor
  }

  function exchangeAudit(request, outcome, tenantId = null, userId = null) {
    audit(db, { requestId: request.id, tenantId, userId, action: 'auth.cas.exchange',
      resourceId: null, outcome })
  }

  async function exchange(request) {
    const ticket = oneField(request.body, 'serviceTicket')
    if (typeof ticket !== 'string' || !casTicketPattern.test(ticket)) {
      exchangeAudit(request, 'invalid')
      throw authRequired()
    }
    const fingerprint = digest(ticket)
    if (findReplay.get(fingerprint, now())) {
      exchangeAudit(request, 'invalid')
      throw authRequired()
    }
    let identity
    try {
      identity = await verifyTicket(ticket)
      if (identity !== null && !validIdentity(identity)) throw new Error('Invalid verified CAS subject')
    } catch {
      exchangeAudit(request, 'upstream_unavailable')
      throw problem(503, 'SERVICE_UNAVAILABLE', '企业身份服务暂时不可用，请稍后重新登录。', undefined, 5)
    }
    if (identity === null) {
      exchangeAudit(request, 'invalid')
      throw authRequired()
    }
    const { tenantId, issuer, subject } = identity
    const timestamp = now()
    const result = transaction(db, () => {
      retiredTickets.run(timestamp)
      if (consumeTicket.run(fingerprint, timestamp + ticketReplayWindowMs).changes !== 1) {
        exchangeAudit(request, 'invalid')
        return { outcome: 'invalid' }
      }
      const previous = userByIdentity.get(tenantId, issuer, subject)
      if (previous?.status === 'disabled') {
        exchangeAudit(request, 'disabled', tenantId, previous.user_id)
        return { outcome: 'disabled' }
      }
      const proposedName = optionalName(identity.displayName)
      const proposedEmail = optionalEmail(identity.email)
      const userId = previous?.user_id ?? randomUUID()
      if (previous) {
        updateLogin.run(proposedName === undefined ? previous.iam_display_name : proposedName,
          proposedEmail === undefined ? previous.email : proposedEmail, timestamp, timestamp, userId)
      } else {
        insertUser.run(userId, tenantId, issuer, subject, proposedName ?? null, proposedEmail ?? null,
          roleFor(identity), timestamp, timestamp, timestamp)
      }
      // The database stores only the hash, so session records cannot be used to authenticate.
      const accessToken = randomBytes(32).toString('base64url')
      expiredSessions.run(timestamp)
      insertSession.run(digest(accessToken), randomUUID(), userId, timestamp + sessionSeconds * 1000)
      exchangeAudit(request, 'success', tenantId, userId)
      return {
        outcome: 'success',
        response: { accessToken, tokenType: 'Bearer', expiresIn: sessionSeconds,
          user: userView(userById.get(tenantId, userId), true) },
      }
    })
    if (result.outcome === 'invalid') throw authRequired()
    if (result.outcome === 'disabled') throw problem(403, 'ACCOUNT_DISABLED', '工坊账号已停用。')
    return result.response
  }

  function me(request) {
    const { tenantId, userId } = principal(request)
    return userView(userById.get(tenantId, userId), true)
  }

  function setNickname(request) {
    const { tenantId, userId } = principal(request)
    const value = oneField(request.body, 'nickname')
    const nickname = typeof value === 'string' && !controlCharacters.test(value) ? value.trim() : value
    if (nickname !== null && (!validText(nickname, 80) || Array.from(nickname).length > 40)) {
      throw inputProblem('昵称须为 1–40 个字符，或使用 null 清除。')
    }
    const row = userById.get(tenantId, userId)
    if (row.nickname !== nickname) updateNickname.run(nickname, now(), userId)
    return userView(userById.get(tenantId, userId), true)
  }

  function logout(request) {
    const { tenantId, userId, sessionId } = principal(request)
    transaction(db, () => {
      removeSession.run(sessionId)
      audit(db, { requestId: request.id, tenantId, userId, action: 'auth.logout', resourceId: null, outcome: 'success' })
    })
  }

  function listUsers(request) {
    const { tenantId } = admin(request)
    const { limit, status, position } = pageOptions(request.query, tenantId)
    const bindings = [tenantId]
    let query = 'SELECT * FROM workshop_users WHERE tenant_id = ?'
    if (status !== undefined) {
      query += ' AND status = ?'
      bindings.push(status)
    }
    if (position) {
      query += ' AND (created_at, user_id) < (?, ?)'
      bindings.push(position[2], position[3])
    }
    const rows = db.prepare(`${query} ORDER BY created_at DESC, user_id DESC LIMIT ?`).all(...bindings, limit + 1)
    const items = rows.slice(0, limit).map(row => userView(row))
    const last = rows[limit - 1]
    const nextCursor = rows.length > limit
      ? Buffer.from(JSON.stringify([tenantId, status ?? null, last.created_at, last.user_id])).toString('base64url')
      : null
    return { items, nextCursor }
  }

  function setStatus(request) {
    const actor = admin(request)
    const targetId = request.params.userId
    const status = oneField(request.body, 'status')
    if (!accountStatuses.has(status)) throw inputProblem('账号状态必须为 active 或 disabled。')
    return transaction(db, () => {
      const target = userById.get(actor.tenantId, targetId)
      if (!target) throw problem(404, 'NOT_FOUND', '找不到账号。')
      if (target.status === status) return userView(target)
      if (status === 'disabled' && target.role === 'admin' && activeAdmins.get(actor.tenantId).total <= 1) {
        throw problem(409, 'INVALID_STATE', '租户须保留至少一名可用管理员。')
      }
      updateStatus.run(status, now(), targetId)
      if (status === 'disabled') removeUserSessions.run(targetId)
      audit(db, { requestId: request.id, tenantId: actor.tenantId, userId: actor.userId,
        action: 'account.status.update', resourceId: targetId, outcome: status })
      return userView(userById.get(actor.tenantId, targetId))
    })
  }

  function currentActor(tenantId, userId) {
    const row = userById.get(tenantId, userId)
    return row?.status === 'active' ? actorFromRow(row) : null
  }

  return { principal, currentActor, exchange, me, setNickname, logout, listUsers, setStatus }
}

export function registerAuthRoutes(app, auth, { authRate } = {}) {
  const exchangeOptions = authRate === undefined ? {} : { config: { rateLimit: { max: authRate } } }
  app.post('/auth/cas/exchange', exchangeOptions, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return auth.exchange(request)
  })
  app.get('/me', (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return auth.me(request)
  })
  app.patch('/me', (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return auth.setNickname(request)
  })
  app.post('/auth/logout', (request, reply) => {
    auth.logout(request)
    return reply.code(204).send()
  })
  app.get('/admin/users', (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return auth.listUsers(request)
  })
  app.patch('/admin/users/:userId', (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return auth.setStatus(request)
  })
}

function trustedHttpsUrl(value, allowQuery) {
  if (!validText(value, 2048)) throw new Error('CAS requires a configured HTTPS URL')
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (!allowQuery && url.search)) {
    throw new Error('CAS requires a configured HTTPS URL')
  }
  return url
}

async function readCasXml(response) {
  if (!response.body) throw new Error('CAS response body is missing')
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let xml = ''
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return xml + decoder.decode()
      bytes += value.byteLength
      if (bytes > maxCasResponseBytes) throw new Error('CAS response exceeds 64 KiB')
      xml += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

function parseCasResponse(xml, attributeNames) {
  const parser = new SaxesParser({ xmlns: true })
  const stack = []
  const attributes = new Map()
  let outcome
  let failureCode
  let foundAttributes = false
  let principal

  function invalidXml() { throw new Error('Invalid CAS XML response') }

  parser.on('doctype', invalidXml)
  parser.on('opentag', tag => {
    const parent = stack.at(-1)
    const depth = stack.length
    const local = tag.uri === casNamespace ? tag.local : undefined
    const frame = { name: local }
    if (depth === 0 && local !== 'serviceResponse') invalidXml()
    if (depth === 1) {
      if (outcome || !['authenticationSuccess', 'authenticationFailure'].includes(local)) invalidXml()
      outcome = local
      if (outcome === 'authenticationFailure') failureCode = tag.attributes.code?.value
    }
    if (depth === 2 && outcome === 'authenticationSuccess') {
      if (local === 'user') {
        if (principal !== undefined) invalidXml()
        frame.text = ''
      }
      if (local === 'attributes') {
        if (foundAttributes) invalidXml()
        foundAttributes = true
      }
    }
    if (depth === 3 && parent.name === 'attributes' && outcome === 'authenticationSuccess' && attributeNames.has(local)) {
      if (attributes.has(local)) invalidXml()
      frame.text = ''
    }
    if (parent?.text !== undefined || depth > 32) invalidXml()
    stack.push(frame)
  })
  function collectText(value) {
    const frame = stack.at(-1)
    if (frame?.text !== undefined) frame.text += value
  }
  parser.on('text', collectText)
  parser.on('cdata', collectText)
  parser.on('closetag', () => {
    const frame = stack.pop()
    if (frame.text === undefined) return
    const value = frame.text.trim()
    if (stack.length === 2) principal = value
    if (stack.length === 3) attributes.set(frame.name, value)
  })
  parser.write(xml).close()
  if (outcome === 'authenticationFailure' && ['INVALID_TICKET', 'INVALID_SERVICE'].includes(failureCode)) return null
  if (outcome !== 'authenticationSuccess' || !validText(principal, 256)) invalidXml()
  return { principal, attributes }
}

export function createCasVerifier({
  validationUrl, serviceUrl, issuer, tenantId, tenantAttribute, tenantMap, subjectAttribute,
  displayNameAttribute = 'displayName', emailAttribute = 'email', timeoutMs = 5000, fetchImpl = fetch,
}) {
  const validation = trustedHttpsUrl(validationUrl, false)
  // The wire value is the exact registered service string, including its trailing slash if present.
  trustedHttpsUrl(serviceUrl, true)
  const fixedTenant = tenantId !== undefined
  if (!validText(issuer, 512) || typeof fetchImpl !== 'function'
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000
    || (fixedTenant && (!validText(tenantId, 128) || tenantAttribute !== undefined || tenantMap !== undefined))
    || (!fixedTenant && (!validText(tenantAttribute, 128) || !tenantMap || typeof tenantMap !== 'object'
      || Array.isArray(tenantMap) || Object.keys(tenantMap).length === 0
      || !Object.values(tenantMap).every(value => validText(value, 128))))) {
    throw new Error('Invalid CAS verification configuration')
  }
  const names = [subjectAttribute, displayNameAttribute, emailAttribute, tenantAttribute]
    .filter(value => value !== undefined)
  if (!names.every(value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u.test(value))
    || new Set(names).size !== names.length) {
    throw new Error('Invalid CAS attribute names')
  }
  const attributeNames = new Set(names)
  const tenants = fixedTenant ? undefined : new Map(Object.entries(tenantMap))

  return async function verifyTicket(ticket) {
    if (typeof ticket !== 'string' || !casTicketPattern.test(ticket)) return null
    const url = new URL(validation)
    url.searchParams.set('service', serviceUrl)
    url.searchParams.set('ticket', ticket)
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/xml, text/xml' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error('CAS verification HTTP failure')
    }
    const parsed = parseCasResponse(await readCasXml(response), attributeNames)
    if (!parsed) return null
    const resolvedTenant = fixedTenant ? tenantId : tenants.get(parsed.attributes.get(tenantAttribute))
    if (!resolvedTenant) return null
    const subject = subjectAttribute ? parsed.attributes.get(subjectAttribute) : parsed.principal
    if (!validText(subject, 256)) throw new Error('CAS response is missing the configured stable subject')
    return {
      tenantId: resolvedTenant,
      issuer,
      subject,
      displayName: parsed.attributes.get(displayNameAttribute) === '' ? null : parsed.attributes.get(displayNameAttribute),
      email: parsed.attributes.get(emailAttribute) === '' ? null : parsed.attributes.get(emailAttribute),
    }
  }
}
