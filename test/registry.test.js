import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openDatabase } from '../src/db.js'
import { problem } from '../src/errors.js'
import { createRegistry } from '../src/registry.js'

const nowBase = Date.parse('2026-12-03T02:00:00Z')
const author = { tenantId: 'one', userId: 'author', displayName: '工坊作者', role: 'member' }
const member = { tenantId: 'one', userId: 'peer', displayName: '同组成员', role: 'member' }
const admin = { tenantId: 'one', userId: 'admin', displayName: '审核员', role: 'admin' }
const foreign = { ...admin, tenantId: 'two' }
const nativeKey = 'workshop-test-skill'
const metadata = { kind: 'skill', version: '1.0.0', releaseNotes: '原始说明' }
const validated = { nativeKey, title: '初版标题', description: '初版说明', version: metadata.version }

function setup(t, options) {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  let time = nowBase
  return {
    db,
    registry: createRegistry({ db, now: () => time, ...options }),
    advance: ms => { time += ms },
  }
}

function uploadInput(overrides = {}) {
  return {
    metadata, filename: 'project.zip', sha256: createHash('sha256').update('content').digest('hex'),
    sizeBytes: 256, stagedName: randomUUID(), idempotencyKey: randomUUID(), requestId: randomUUID(),
    ...overrides,
  }
}

function submitAndClaim(registry, actor = author, input = uploadInput()) {
  const submitted = registry.submitUpload(actor, input)
  assert.equal(submitted.receipt.status, 'validating')
  const job = registry.claimUpload()
  assert.equal(job.uploadId, submitted.receipt.uploadId)
  return job
}

function upload(registry, { actor = author, input = uploadInput(), parsed = validated } = {}) {
  const job = submitAndClaim(registry, actor, input)
  return registry.acceptUpload(job, parsed, { objectName: job.sha256 })
}

function actionInput(action, expectedRevision, attributes = {}) {
  return { action, expectedRevision, idempotencyKey: randomUUID(), requestId: randomUUID(), ...attributes }
}

function checkError(code, status) {
  return error => error.code === code && (status === undefined || error.status === status)
}

test('idempotent upload resumes safely and version content remains immutable', t => {
  const dir = mkdtempSync(join(tmpdir(), 'workshop-registry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filename = join(dir, 'registry.sqlite')
  const input = uploadInput()
  const db = openDatabase(filename)
  let first
  try {
    const registry = createRegistry({ db })
    first = registry.submitUpload(author, input).receipt
    assert.equal(registry.claimUpload().attempts, 1)
  } finally {
    db.close()
  }

  const reopened = openDatabase(filename)
  try {
    const registry = createRegistry({ db: reopened })
    assert.equal(registry.recoverUploads(), 1)
    const { created, receipt } = registry.submitUpload(author, { ...input, stagedName: 'unused-staging' })
    assert.equal(created, false)
    assert.equal(receipt.uploadId, first.uploadId)
    assert.throws(() => registry.submitUpload(author, {
      ...input, metadata: { ...metadata, releaseNotes: '其他说明' },
    }), checkError('IDEMPOTENCY_CONFLICT', 409))
    assert.throws(() => registry.getUpload(admin, first.uploadId), checkError('NOT_FOUND', 404))
    assert.throws(() => registry.getUpload({ ...author, tenantId: 'two' }, first.uploadId), checkError('NOT_FOUND', 404))

    const job = registry.claimUpload()
    assert.equal(job.attempts, 1)
    assert.equal(job.stagedName, input.stagedName)
    assert.equal(registry.isStagingReferenced(job.stagedName), true)
    const original = registry.acceptUpload(job, validated, { objectName: job.sha256 })
    assert.equal(original.status, 'accepted')
    assert.deepEqual(registry.referencedStaging(), new Set())
    assert.equal(registry.isStagingReferenced(job.stagedName), false)
    assert.equal(registry.isObjectReferenced(job.sha256), true)
    assert.deepEqual(registry.referencedObjects(), new Set([input.sha256]))

    const replayWithNewKey = upload(registry, { input: uploadInput({
      metadata: { ...metadata, releaseNotes: '不可覆盖的说明' },
    }) })
    assert.equal(replayWithNewKey.versionId, original.versionId)
    const version = registry.listVersions(author, original.packageId).items[0]
    assert.equal(version.releaseNotes, metadata.releaseNotes)

    const differentBytes = upload(registry, { input: uploadInput({
      sha256: 'b'.repeat(64), metadata: { ...metadata, packageId: original.packageId },
    }) })
    assert.equal(differentBytes.status, 'rejected')
    assert.equal(differentBytes.error.code, 'VERSION_CONFLICT')

    const anotherAuthor = upload(registry, { actor: member })
    assert.equal(anotherAuthor.status, 'accepted')
    assert.notEqual(anotherAuthor.packageId, original.packageId)
    assert.throws(() => registry.submitUpload(member, uploadInput({
      metadata: { ...metadata, packageId: original.packageId },
    })), checkError('NOT_FOUND'))
  } finally {
    reopened.close()
  }
})

test('sharing moderates version-specific access and preserves the original action replay', t => {
  const { registry, db } = setup(t)
  const original = upload(registry)
  const id = original.versionId
  assert.equal(registry.listPackages(member).items.length, 0)
  assert.throws(() => registry.download(member, id), checkError('NOT_FOUND'))
  assert.throws(() => registry.download(admin, id), checkError('NOT_FOUND'))
  assert.throws(() => registry.listVersions(foreign, original.packageId), checkError('NOT_FOUND'))
  assert.equal(registry.download(author, id).sha256, original.sha256)

  const submit = actionInput('submit', 1)
  const pending = registry.act(author, id, submit)
  assert.equal(pending.status, 'pending_review')
  assert.equal(registry.listReviews(admin).items[0].publisherName, author.displayName)
  assert.equal(registry.listReviews(foreign).items.length, 0)
  assert.throws(() => registry.listReviews(member), checkError('FORBIDDEN'))
  assert.equal(registry.download(admin, id).filename, 'project.zip')
  assert.throws(() => registry.download(member, id), checkError('NOT_FOUND'))
  assert.throws(() => registry.act({ ...author, role: 'admin' }, id, actionInput('approve', 2)), checkError('FORBIDDEN'))
  assert.throws(() => registry.act(admin, id, actionInput('approve', 1)), checkError('INVALID_STATE'))
  assert.throws(() => registry.act(foreign, id, actionInput('approve', 2)), checkError('NOT_FOUND'))

  const approve = actionInput('approve', 2)
  const published = registry.act(admin, id, approve)
  assert.equal(published.status, 'published')
  assert.equal(registry.listPackages(member).items[0].packageId, original.packageId)
  assert.equal(registry.download(member, id).sha256, original.sha256)
  assert.throws(() => registry.download(foreign, id), checkError('NOT_FOUND'))

  assert.throws(() => registry.act(author, id, actionInput('withdraw', 3)), checkError('INVALID_REQUEST'))
  const reason = '📌'.repeat(500)
  const withdrawn = registry.act(author, id, actionInput('withdraw', 3, { reason }))
  assert.equal(withdrawn.status, 'withdrawn')
  assert.equal(registry.listPackages(member).items.length, 0)
  assert.equal(registry.listVersions(admin, original.packageId).items[0].reason, reason)
  assert.throws(() => registry.download(author, id), checkError('NOT_FOUND'))
  assert.throws(() => registry.listVersions(member, original.packageId), checkError('NOT_FOUND'))
  assert.deepEqual(registry.act(admin, id, approve), published)
  assert.throws(() => registry.act(admin, id, { ...approve, expectedRevision: 4 }), checkError('IDEMPOTENCY_CONFLICT'))

  const deleted = registry.act(author, id, actionInput('delete', 4))
  assert.equal(deleted.status, 'deleted')
  assert.deepEqual(registry.referencedObjects(), new Set())
  assert.equal(registry.isObjectReferenced(original.sha256), false)
  const duplicate = upload(registry)
  assert.equal(duplicate.error.code, 'VERSION_CONFLICT')
  assert.equal(registry.listVersions(author, original.packageId).items[0].status, 'deleted')
  const tombstone = registry.listPackages(author, { scope: 'mine' }).items[0]
  assert.equal(tombstone.packageId, original.packageId)
  assert.equal(tombstone.latestVersion.status, 'deleted')
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action = 'version.approve'").get().count, 1)
})

test('catalog search and time cursors use the latest visible version', t => {
  const { registry, advance } = setup(t)
  const initial = upload(registry)
  const priorId = initial.versionId
  registry.act(author, priorId, actionInput('submit', 1))
  advance(1)
  registry.act(admin, priorId, actionInput('approve', 2))
  const newerMetadata = { ...metadata, version: '2.0.0' }
  const missingPackageId = upload(registry, {
    input: uploadInput({ metadata: newerMetadata }),
    parsed: { ...validated, version: newerMetadata.version },
  })
  assert.equal(missingPackageId.error.code, 'PACKAGE_EXISTS')
  const newer = upload(registry, {
    input: uploadInput({ metadata: { ...newerMetadata, packageId: initial.packageId } }),
    parsed: { ...validated, title: '内部更新标题', version: newerMetadata.version },
  })
  assert.equal(newer.status, 'accepted')
  assert.equal(registry.listPackages(member, { q: '内部更新' }).items.length, 0)
  assert.equal(registry.listPackages(member, { q: '📌'.repeat(120) }).items.length, 0)
  assert.throws(() => registry.listPackages(member, { q: '📌'.repeat(121) }), checkError('INVALID_REQUEST'))
  assert.equal(registry.listPackages(member, { q: '初版' }).items[0].latestVersion.version, '1.0.0')
  assert.equal(registry.listPackages(author, { scope: 'mine', q: '内部更新' }).items[0].latestVersion.version, '2.0.0')
  assert.equal(registry.listVersions(member, initial.packageId).items.length, 1)

  const other = upload(registry, { actor: member, parsed: { ...validated, title: '另一条目' } })
  registry.act(member, other.versionId, actionInput('submit', 1))
  advance(1)
  registry.act(admin, other.versionId, actionInput('approve', 2))
  const firstPage = registry.listPackages(member, { limit: 1 })
  assert.equal(firstPage.items[0].packageId, other.packageId)
  assert.ok(firstPage.nextCursor)
  const secondPage = registry.listPackages(member, { limit: 1, cursor: firstPage.nextCursor })
  assert.equal(secondPage.items[0].packageId, initial.packageId)
  assert.equal(secondPage.nextCursor, null)
  assert.throws(() => registry.listPackages(author, { cursor: firstPage.nextCursor }), checkError('INVALID_REQUEST'))

  registry.act(author, newer.versionId, actionInput('submit', 1))
  const rejected = registry.act(admin, newer.versionId, actionInput('reject', 2, { reason: '内容不完整' }))
  assert.equal(rejected.status, 'review_rejected')
  assert.equal(registry.listVersions(author, initial.packageId).items[0].reason, '内容不完整')
  assert.equal(registry.download(author, newer.versionId).sizeBytes, newer.sizeBytes)
  assert.throws(() => registry.download(admin, newer.versionId), checkError('NOT_FOUND'))
})

test('temporary outages release quota after bounded retries and expire terminal receipts', t => {
  const { registry, advance } = setup(t, { retentionMinutes: 1, quotaBytes: 400 })
  const first = submitAndClaim(registry)
  assert.equal(registry.storageUsage('one'), 256)
  assert.equal(registry.storageUsage('two'), 0)
  assert.throws(() => registry.submitUpload(member, uploadInput()), checkError('PACKAGE_TOO_LARGE', 413))
  const error = problem(503, 'SERVICE_UNAVAILABLE', '校验服务暂时不可用。')

  let job = first
  for (const delay of [1_000, 5_000, 15_000]) {
    assert.equal(registry.retryUpload(job, error).status, 'validating')
    assert.equal(registry.claimUpload(), null)
    advance(delay)
    job = registry.claimUpload()
  }
  assert.equal(job.attempts, 4)
  assert.equal(registry.retryUpload(job, error).error.code, 'SERVICE_UNAVAILABLE')
  assert.equal(registry.storageUsage('one'), 0)
  assert.deepEqual(registry.referencedStaging(), new Set())
  advance(60_001)
  assert.equal(registry.prune(), 1)
  assert.throws(() => registry.getUpload(author, first.uploadId), checkError('NOT_FOUND'))
})
