import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { componentFixture, skillZipFixture } from './support/package-fixtures.js'

const api = '/api/v1'
const author = { tenantId: 'demo', issuer: 'test', subject: 'author' }
const reviewer = { tenantId: 'demo', issuer: 'test', subject: 'reviewer' }
const reader = { tenantId: 'demo', issuer: 'test', subject: 'reader' }
const outsider = { tenantId: 'other', issuer: 'test', subject: 'outsider' }

async function setup(t, overrides = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'omni-workshop-http-'))
  const tickets = new Map([['ST-author', author], ['ST-reviewer', reviewer], ['ST-reader', reader], ['ST-outsider', outsider]])
  const options = { dataDir, verifyTicket: async ticket => tickets.get(ticket) ?? null,
    scanPackage: async () => {}, adminSubjects: [reviewer], workerIntervalMs: 15, ...overrides }
  let app = await buildApp(options)
  t.after(async () => {
    await app.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  return { get app() { return app }, dataDir, async restart() {
    await app.close()
    app = await buildApp(options)
  } }
}

function bearer(accessToken) {
  return { authorization: `Bearer ${accessToken}` }
}

async function login(app, serviceTicket) {
  const response = await app.inject({ method: 'POST', url: `${api}/auth/cas/exchange`, payload: { serviceTicket } })
  assert.equal(response.statusCode, 200, response.body)
  return response.json()
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function uploadRequest(bytes, { kind, version, packageId, key = randomUUID(), change = {}, metadataFile = false }) {
  const boundary = `workshop-${randomUUID()}`
  const extension = kind === 'component' ? 'component.json' : 'zip'
  const type = kind === 'component' ? 'application/json' : 'application/zip'
  const metadata = JSON.stringify({ kind, packageId, version, sha256: sha256(bytes), sizeBytes: bytes.length, ...change })
  const part = (name, mediaType, filename) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"` : ''}\r\nContent-Type: ${mediaType}\r\n\r\n`
  const payload = Buffer.concat([
    Buffer.from(part('metadata', 'application/json', metadataFile ? 'meta.json' : undefined) + metadata + '\r\n'),
    Buffer.from(part('file', type, `fixture.${extension}`)), bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { method: 'POST', url: `${api}/uploads`, payload,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'idempotency-key': key } }
}

function upload(app, token, bytes, options) {
  const request = uploadRequest(bytes, options)
  return app.inject({ ...request, headers: { ...request.headers, ...bearer(token) } })
}

async function finished(app, token, uploadId) {
  const timeout = Date.now() + 8000
  while (Date.now() < timeout) {
    const response = await app.inject({ url: `${api}/uploads/${uploadId}`, headers: bearer(token) })
    assert.equal(response.statusCode, 200, response.body)
    const receipt = response.json()
    if (receipt.status !== 'validating') return receipt
    await sleep(20)
  }
  assert.fail('upload did not reach a terminal status')
}

function act(app, token, versionId, action, expectedRevision, reason) {
  return app.inject({ url: `${api}/versions/${versionId}/actions`, method: 'POST',
    headers: { ...bearer(token), 'idempotency-key': randomUUID() }, payload: { action, expectedRevision, reason } })
}

test('real HTTP package lifecycle preserves bytes and limits visibility to approved same-tenant versions', async t => {
  const env = await setup(t)
  const { app } = env
  const owner = await login(app, 'ST-author')
  const admin = await login(app, 'ST-reviewer')
  const member = await login(app, 'ST-reader')
  const other = await login(app, 'ST-outsider')
  const bytes = Buffer.from(JSON.stringify(componentFixture()))
  const request = uploadRequest(bytes, { kind: 'component' })
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  const response = await fetch(address + request.url, { method: 'POST', body: request.payload,
    headers: { ...request.headers, ...bearer(owner.accessToken) } })
  assert.equal(response.status, 202)
  assert.equal(response.headers.get('x-request-id')?.length, 36)
  const submitted = await response.json()
  const receipt = await finished(app, owner.accessToken, submitted.uploadId)
  assert.equal(receipt.status, 'accepted', JSON.stringify(receipt))
  assert.equal(receipt.version, '1.0.0')
  const download = `${api}/versions/${receipt.versionId}/download`
  const get = (token, url) => app.inject({ url, headers: bearer(token) })

  assert.equal((await get(member.accessToken, download)).statusCode, 404)
  assert.equal((await get(admin.accessToken, download)).statusCode, 404)
  assert.equal((await get(admin.accessToken, `${api}/uploads/${receipt.uploadId}`)).statusCode, 404)
  assert.equal((await get(owner.accessToken, download)).statusCode, 200)
  const submit = await act(app, owner.accessToken, receipt.versionId, 'submit', 1)
  assert.equal(submit.statusCode, 200, submit.body)
  assert.equal(submit.json().status, 'pending_review')
  assert.equal((await get(admin.accessToken, `${api}/admin/reviews`)).json().items[0].versionId, receipt.versionId)
  assert.equal((await get(admin.accessToken, download)).statusCode, 200)
  assert.equal((await get(member.accessToken, download)).statusCode, 404)
  assert.equal((await act(app, owner.accessToken, receipt.versionId, 'approve', 2)).statusCode, 403)
  const publish = await act(app, admin.accessToken, receipt.versionId, 'approve', 2)
  assert.equal(publish.statusCode, 200, publish.body)

  const list = await get(member.accessToken, `${api}/packages?kind=component&scope=shared`)
  assert.equal(list.statusCode, 200, list.body)
  assert.equal(list.json().items[0].packageId, receipt.packageId)
  assert.equal(list.json().items[0].latestVersion.versionId, receipt.versionId)
  assert.equal((await get(other.accessToken, download)).statusCode, 404)
  const downloaded = await get(member.accessToken, download)
  assert.equal(downloaded.statusCode, 200)
  assert.equal(downloaded.headers.etag, `"${sha256(bytes)}"`)
  assert.deepEqual(downloaded.rawPayload, bytes)
  assert.equal((await act(app, admin.accessToken, receipt.versionId, 'withdraw', 3, '替换此版本')).statusCode, 200)
  assert.equal((await get(member.accessToken, download)).statusCode, 404)
  assert.deepEqual((await get(member.accessToken, `${api}/packages?scope=shared`)).json().items, [])

  const disable = await app.inject({ method: 'PATCH', url: `${api}/admin/users/${owner.user.userId}`,
    headers: bearer(admin.accessToken), payload: { status: 'disabled' } })
  assert.equal(disable.statusCode, 200)
  assert.equal((await get(owner.accessToken, `${api}/me`)).statusCode, 401)
})

test('Skill uploads check digests, replay immutable receipts and persist after restart', async t => {
  const env = await setup(t)
  const owner = await login(env.app, 'ST-author')
  const token = owner.accessToken
  const bytes = skillZipFixture()
  const key = randomUUID()
  const options = { kind: 'skill', version: '1.0.0', key, metadataFile: true }
  const bad = await upload(env.app, token, bytes, { ...options, change: { sha256: '0'.repeat(64) } })
  assert.equal(bad.statusCode, 422, bad.body)
  assert.equal(bad.json().code, 'CHECKSUM_MISMATCH')
  const first = await upload(env.app, token, bytes, options)
  assert.equal(first.statusCode, 202, first.body)
  const receipt = await finished(env.app, token, first.json().uploadId)
  assert.equal(receipt.status, 'accepted', JSON.stringify(receipt))
  const again = await upload(env.app, token, bytes, options)
  assert.equal(again.statusCode, 200, again.body)
  assert.equal(again.json().uploadId, receipt.uploadId)
  const change = await upload(env.app, token, bytes, { ...options, version: '2.0.0' })
  assert.equal(change.statusCode, 409, change.body)
  assert.equal(change.json().code, 'IDEMPOTENCY_CONFLICT')
  const invalid = await upload(env.app, token, Buffer.from('not a zip'), { ...options, key: randomUUID() })
  assert.equal(invalid.statusCode, 202, invalid.body)
  const rejected = await finished(env.app, token, invalid.json().uploadId)
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.error.code, 'PACKAGE_INVALID')

  await env.restart()
  const stored = await env.app.inject({ url: `${api}/versions/${receipt.versionId}/download`, headers: bearer(token) })
  assert.equal(stored.statusCode, 200, stored.body)
  assert.deepEqual(stored.rawPayload, bytes)
  assert.deepEqual(await readdir(join(env.dataDir, 'staging')), [])
})

test('production requires explicit scanner and CAS config, mock login stays loopback and databases are isolated', async t => {
  assert.throws(() => loadConfig({}), /SCAN_COMMAND/u)
  assert.throws(() => loadConfig({ WORKSHOP_MODE: 'development', WORKSHOP_HOST: '0.0.0.0' }), /loopback/u)
  const env = await setup(t, { mode: 'development' })
  await env.app.ready()
  await assert.rejects(buildApp({ mode: 'production', dataDir: env.dataDir, verifyTicket: async () => null,
    scanPackage: async () => {} }), /separate WORKSHOP_DATA_DIR/u)
})

test('unauthorized bodies, unknown fields, and rate limiting use stable problem responses', async t => {
  const { app } = await setup(t, { authRate: 1 })
  const anonymous = await app.inject(uploadRequest(skillZipFixture(), { kind: 'skill', version: '1.0.0' }))
  assert.equal(anonymous.statusCode, 401)
  assert.equal(anonymous.headers['www-authenticate'], 'Bearer')
  assert.equal(anonymous.json().requestId, anonymous.headers['x-request-id'])
  const owner = await login(app, 'ST-author')
  const extra = await upload(app, owner.accessToken, skillZipFixture(), {
    kind: 'skill', version: '1.0.0', change: { ownerId: 'spoofed' },
  })
  assert.equal(extra.statusCode, 400, extra.body)
  const badEncoding = uploadRequest(skillZipFixture(), { kind: 'skill', version: '1.0.0', change: { releaseNotes: 'marker' } })
  badEncoding.payload[badEncoding.payload.indexOf('marker')] = 0xff
  const rejected = await app.inject({ ...badEncoding, headers: { ...badEncoding.headers, ...bearer(owner.accessToken) } })
  assert.equal(rejected.statusCode, 400, rejected.body)
  assert.equal(rejected.json().field, 'metadata')
  const limited = await app.inject({ method: 'POST', url: `${api}/auth/cas/exchange`, payload: { serviceTicket: 'ST-reader' } })
  assert.equal(limited.statusCode, 429, limited.body)
  assert.equal(limited.json().code, 'RATE_LIMITED')
  assert.ok(Number(limited.headers['retry-after']) > 0)
})
