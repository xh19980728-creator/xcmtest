import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import { createAuth, createCasVerifier, registerAuthRoutes } from '../src/auth.js'
import { openDatabase } from '../src/db.js'
import { errorHandler } from '../src/errors.js'

const issuer = 'https://iam.example.test'
const tenantId = 'engineering'
const identity = (subject, fields = {}) => ({ tenantId, issuer, subject, ...fields })
const adminIdentity = identity('ops-admin')

async function setup(t, options = {}) {
  const db = openDatabase(':memory:')
  const app = Fastify()
  const tickets = new Map()
  let clock = Date.UTC(2026, 11, 3)
  const auth = createAuth({
    db,
    verifyTicket: async ticket => {
      const result = tickets.get(ticket)
      if (result instanceof Error) throw result
      return result ?? null
    },
    adminSubjects: [adminIdentity],
    now: () => clock,
    ...options,
  })
  app.setErrorHandler(errorHandler)
  await app.register(async scope => registerAuthRoutes(scope, auth), { prefix: '/api/v1' })
  t.after(async () => {
    await app.close()
    db.close()
  })

  const call = (method, path, { payload, token } = {}) => app.inject({
    method,
    url: `/api/v1${path}`,
    payload,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })

  async function login(ticket, user) {
    tickets.set(ticket, user)
    const response = await call('POST', '/auth/cas/exchange', { payload: { serviceTicket: ticket } })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.headers['cache-control'], 'no-store')
    return response.json()
  }

  return { call, login, tickets, db, auth, advance: ms => { clock += ms } }
}

test('verified identity owns its stable account and only the nickname is writable', async t => {
  const { call, login, db, advance } = await setup(t)
  const forbidden = await call('POST', '/auth/cas/exchange', {
    payload: { serviceTicket: 'ST-client-claims', userId: 'spoof', tenantId: 'other', role: 'admin' },
  })
  assert.equal(forbidden.statusCode, 400)

  const original = await login('ST-initial', identity('member-1', {
    displayName: 'Original', email: 'one@example.test',
  }))
  assert.equal(original.tokenType, 'Bearer')
  assert.equal(original.expiresIn, 1800)
  assert.equal(original.user.role, 'member')
  assert.equal(original.user.email, 'one@example.test')
  assert.equal(original.user.nickname, null)
  assert.equal(original.user.displayName, 'Original')
  assert.equal(original.user.issuer, undefined)
  assert.equal(original.user.subject, undefined)

  advance(1000)
  const changed = await login('ST-changed', identity('member-1', { email: 'two@example.test' }))
  assert.equal(changed.user.userId, original.user.userId)
  assert.equal(changed.user.displayName, 'Original')
  assert.equal(changed.user.email, 'two@example.test')
  assert.equal(changed.user.createdAt, original.user.createdAt)
  assert.ok(changed.user.lastLoginAt > original.user.lastLoginAt)
  const token = changed.accessToken
  const invalid = await call('PATCH', '/me', { token, payload: { nickname: 'x', email: 'fake@example.test' } })
  assert.equal(invalid.statusCode, 400)
  const edited = await call('PATCH', '/me', { token, payload: { nickname: '  林同学  ' } })
  assert.equal(edited.statusCode, 200)
  assert.equal(edited.json().nickname, '林同学')
  assert.equal(edited.json().displayName, '林同学')
  const cleared = await call('PATCH', '/me', { token, payload: { nickname: null } })
  assert.equal(cleared.json().displayName, 'Original')
  const directoryClear = await login('ST-iam-clear', identity('member-1', { displayName: null, email: null }))
  assert.equal(directoryClear.user.displayName, '工坊用户')
  assert.equal(directoryClear.user.email, null)
  const audit = JSON.stringify(db.prepare('SELECT * FROM audit_events').all())
  assert.doesNotMatch(audit, /one@example|ST-initial|member-1/u)
  assert.ok(!audit.includes(token))
  assert.equal(db.prepare('SELECT count(*) AS count FROM workshop_users').get().count, 1)
})

test('concurrent exchange rejects a repeated ticket and concurrent valid tickets share one account', async t => {
  const { call, tickets, db } = await setup(t)
  const user = identity('racing')
  tickets.set('ST-race-1', user)
  tickets.set('ST-race-2', user)
  const exchange = serviceTicket => call('POST', '/auth/cas/exchange', { payload: { serviceTicket } })
  const responses = await Promise.all([exchange('ST-race-1'), exchange('ST-race-1'), exchange('ST-race-2')])
  assert.deepEqual(responses.map(result => result.statusCode).sort(), [200, 200, 401])
  const accounts = responses.filter(result => result.statusCode === 200).map(result => result.json().user.userId)
  assert.equal(accounts[0], accounts[1])
  assert.deepEqual(db.prepare('SELECT ticket_hash FROM workshop_cas_replays').all().map(row => row.ticket_hash.length), [64, 64])
  assert.equal((await exchange('ST-nonexistent')).statusCode, 401)
  assert.equal((await exchange('TGT-wrong-kind')).statusCode, 401)
  tickets.set('ST-iam-down', new Error('upstream private detail'))
  const unavailable = await exchange('ST-iam-down')
  assert.equal(unavailable.statusCode, 503)
  assert.equal(unavailable.headers['retry-after'], '5')
  assert.doesNotMatch(unavailable.body, /upstream private detail/u)
})

test('admin assignment is exact and tenant scoped with immediate disable and revocation', async t => {
  const { auth, call, login, tickets } = await setup(t)
  const { accessToken: token, user: admin } = await login('ST-admin', adminIdentity)
  const member = await login('ST-member', identity('ordinary', { email: 'private@example.test' }))
  const memberSecondSession = await login('ST-member-other-device', identity('ordinary'))
  const otherTenant = await login('ST-cross-tenant', { ...adminIdentity, tenantId: 'other-tenant' })
  const otherIssuer = await login('ST-different-issuer', { ...adminIdentity, issuer: 'https://different.example.test' })
  assert.equal(admin.role, 'admin')
  assert.equal(otherTenant.user.role, 'member')
  assert.equal(otherIssuer.user.role, 'member')
  assert.equal((await call('GET', '/admin/users', { token: member.accessToken })).statusCode, 403)

  const firstPage = await call('GET', '/admin/users?status=active&limit=1', { token })
  assert.equal(firstPage.statusCode, 200)
  assert.ok(firstPage.json().nextCursor)
  const secondPage = await call('GET', `/admin/users?status=active&limit=1&cursor=${firstPage.json().nextCursor}`, { token })
  assert.equal(secondPage.statusCode, 200)
  assert.notEqual(firstPage.json().items[0].userId, secondPage.json().items[0].userId)
  const list = await call('GET', '/admin/users', { token })
  assert.equal(list.json().items.length, 3)
  assert.ok(list.json().items.every(row => row.tenantId === tenantId && !Object.hasOwn(row, 'email')))
  assert.equal((await call('GET', '/admin/users?status=active&status=disabled', { token })).statusCode, 400)

  const disable = userId => call('PATCH', `/admin/users/${userId}`, { token, payload: { status: 'disabled' } })
  assert.equal((await disable(otherTenant.user.userId)).statusCode, 404)
  assert.equal((await disable(admin.userId)).statusCode, 409)
  assert.equal((await disable(member.user.userId)).json().status, 'disabled')
  for (const session of [member, memberSecondSession]) {
    assert.equal((await call('GET', '/me', { token: session.accessToken })).statusCode, 401)
  }
  assert.equal(auth.currentActor(tenantId, member.user.userId), null)
  tickets.set('ST-disabled-login', identity('ordinary'))
  const blocked = await call('POST', '/auth/cas/exchange', { payload: { serviceTicket: 'ST-disabled-login' } })
  assert.equal(blocked.statusCode, 403)
  assert.equal(blocked.json().code, 'ACCOUNT_DISABLED')

  const restored = await call('PATCH', `/admin/users/${member.user.userId}`, { token, payload: { status: 'active' } })
  assert.equal(restored.json().status, 'active')
  assert.equal(auth.currentActor(tenantId, member.user.userId).userId, member.user.userId)
  assert.equal((await call('GET', '/me', { token: member.accessToken })).statusCode, 401)
  assert.equal((await login('ST-restored-login', identity('ordinary'))).user.userId, member.user.userId)
})

test('logout only revokes the current session and expiration is enforced at the boundary', async t => {
  const { call, login, advance } = await setup(t, { sessionSeconds: 2 })
  const first = await login('ST-first-device', identity('session-test'))
  const second = await login('ST-second-device', identity('session-test'))
  assert.equal((await call('POST', '/auth/logout', { token: first.accessToken })).statusCode, 204)
  assert.equal((await call('GET', '/me', { token: first.accessToken })).statusCode, 401)
  advance(1999)
  assert.equal((await call('GET', '/me', { token: second.accessToken })).statusCode, 200)
  advance(1)
  assert.equal((await call('GET', '/me', { token: second.accessToken })).statusCode, 401)
})

const validationUrl = 'https://iam.example.test/cas/p3/serviceValidate'
const serviceUrl = 'https://workshop.example.test/registered/'
const wrap = child => `<idp:serviceResponse xmlns:idp="http://www.yale.edu/tp/cas">${child}</idp:serviceResponse>`
const attributes = (tenant = 'engineeringGroup') => `<idp:attributes>
  <idp:org>${tenant}</idp:org><idp:personKey>id_9</idp:personKey>
  <idp:displayName>云与风</idp:displayName><idp:email>user@example.test</idp:email>
</idp:attributes>`
const success = details => wrap(`<idp:authenticationSuccess><idp:user>login-name</idp:user>${details}</idp:authenticationSuccess>`)

test('CAS verifier sends the exact configured HTTPS service and maps only configured trusted attributes', async () => {
  let outbound
  const verify = createCasVerifier({
    validationUrl, serviceUrl, issuer,
    tenantAttribute: 'org', tenantMap: { engineeringGroup: tenantId }, subjectAttribute: 'personKey',
    fetchImpl: async (url, options) => {
      outbound = { url, options }
      return new Response(success(attributes()))
    },
  })
  assert.deepEqual(await verify('ST-valid-one'), {
    subject: 'id_9', tenantId, issuer, displayName: '云与风', email: 'user@example.test',
  })
  assert.equal(outbound.url.origin + outbound.url.pathname, validationUrl)
  assert.equal(outbound.url.searchParams.get('service'), serviceUrl)
  assert.equal(outbound.url.searchParams.get('ticket'), 'ST-valid-one')
  assert.equal(outbound.options.redirect, 'error')
  assert.ok(outbound.options.signal instanceof AbortSignal)
  assert.equal(await verify('TGT-not-allowed'), null)
})

test('CAS verifier distinguishes invalid tickets from unavailable or malformed IAM results', async () => {
  const verifyFrom = body => createCasVerifier({
    validationUrl, serviceUrl, issuer, tenantId, fetchImpl: async () => new Response(body),
  })
  for (const code of ['INVALID_TICKET', 'INVALID_SERVICE']) {
    assert.equal(await verifyFrom(wrap(`<idp:authenticationFailure code="${code}" />`))('ST-denied'), null)
  }
  for (const body of [
    wrap('<idp:authenticationFailure code="INTERNAL_ERROR" />'),
    `<!DOCTYPE idp:serviceResponse [<!ENTITY name "unauthorized">]>${success('')}`,
    success('<idp:user>other</idp:user>'),
    success('<idp:attributes><idp:email>a@example.test</idp:email><idp:email>b@example.test</idp:email></idp:attributes>'),
    success('').replace('http://www.yale.edu/tp/cas', 'https://other.example.test'),
    'x'.repeat(64 * 1024 + 1),
  ]) {
    await assert.rejects(verifyFrom(body)('ST-malformed'))
  }
  const verifyUnmapped = createCasVerifier({
    validationUrl, serviceUrl, issuer, tenantAttribute: 'org', tenantMap: { engineeringGroup: tenantId },
    fetchImpl: async () => new Response(success(attributes('unmapped'))),
  })
  assert.equal(await verifyUnmapped('ST-unmapped'), null)
  assert.throws(() => createCasVerifier({ validationUrl: 'http://iam.example.test', serviceUrl, tenantId, issuer }), /HTTPS/u)
})
