import { createHash, randomUUID } from 'node:crypto'
import { audit, transaction } from './db.js'
import { Problem, problem } from './errors.js'

const retryDelaysMs = [1_000, 5_000, 15_000]
const defaultRetentionMinutes = 7 * 24 * 60
const reviewStates = new Set(['pending_review', 'published', 'withdrawn'])
const states = new Set(['ready', 'pending_review', 'published', 'review_rejected', 'withdrawn', 'deleted'])
const actions = Object.freeze({
  submit: { from: ['ready'], to: 'pending_review', actor: 'owner' },
  cancel: { from: ['pending_review'], to: 'ready', actor: 'owner' },
  approve: { from: ['pending_review'], to: 'published', actor: 'reviewer' },
  reject: { from: ['pending_review'], to: 'review_rejected', actor: 'reviewer', reason: true },
  withdraw: { from: ['published'], to: 'withdrawn', actor: 'owner-or-admin', reason: true },
  delete: { from: ['ready', 'review_rejected', 'withdrawn'], to: 'deleted', actor: 'owner' },
})

const schema = /* sql */ `
  CREATE TABLE IF NOT EXISTS workshop_packages (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('component', 'skill')),
    native_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (tenant_id, owner_id, kind, native_key)
  );

  CREATE TABLE IF NOT EXISTS workshop_versions (
    id TEXT PRIMARY KEY,
    package_id TEXT NOT NULL REFERENCES workshop_packages(id),
    version TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    filename TEXT NOT NULL,
    release_notes TEXT,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    object_name TEXT,
    status TEXT NOT NULL CHECK (status IN (
      'ready', 'pending_review', 'published', 'review_rejected', 'withdrawn', 'deleted'
    )),
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    submitted_at INTEGER,
    published_at INTEGER,
    publisher_name TEXT,
    reason TEXT,
    UNIQUE (package_id, version),
    CHECK ((status = 'deleted') = (object_name IS NULL))
  );

  CREATE TABLE IF NOT EXISTS workshop_uploads (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    metadata TEXT NOT NULL,
    filename TEXT NOT NULL,
    staged_name TEXT UNIQUE,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    status TEXT NOT NULL CHECK (status IN ('validating', 'accepted', 'rejected')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    job_token TEXT,
    version_id TEXT REFERENCES workshop_versions(id),
    error TEXT,
    request_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    UNIQUE (tenant_id, user_id, key),
    CHECK ((status = 'validating') = (staged_name IS NOT NULL)),
    CHECK ((status = 'accepted') = (version_id IS NOT NULL))
  );

  CREATE TABLE IF NOT EXISTS workshop_actions (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    version_id TEXT NOT NULL REFERENCES workshop_versions(id),
    key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    response TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, user_id, version_id, key)
  );

  CREATE INDEX IF NOT EXISTS workshop_upload_queue
    ON workshop_uploads (status, job_token, next_attempt_at);
  CREATE INDEX IF NOT EXISTS workshop_upload_expiry ON workshop_uploads (expires_at);
  CREATE INDEX IF NOT EXISTS workshop_action_expiry ON workshop_actions (expires_at);
  CREATE INDEX IF NOT EXISTS workshop_package_tenant_kind
    ON workshop_packages (tenant_id, kind, id);
  CREATE INDEX IF NOT EXISTS workshop_version_package_created
    ON workshop_versions (package_id, created_at);
  CREATE INDEX IF NOT EXISTS workshop_version_object
    ON workshop_versions (object_name) WHERE object_name IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workshop_review_queue
    ON workshop_versions (status, submitted_at);
`

const versionSelect = `
  SELECT v.*, v.rowid AS sequence, p.tenant_id, p.owner_id, p.kind, p.native_key
  FROM workshop_versions v JOIN workshop_packages p ON p.id = v.package_id
`

function iso(value) {
  return value == null ? null : new Date(value).toISOString()
}

function fingerprint(fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function invalid(detail) {
  return problem(400, 'INVALID_REQUEST', detail)
}

function notFound() {
  return problem(404, 'NOT_FOUND', '资源不存在或当前账号无权查看。')
}

function conflict(code, detail) {
  return problem(409, code, detail)
}

function forbidden() {
  return problem(403, 'FORBIDDEN', '当前账号无权执行此操作。')
}

function isOwner(actor, row) {
  return actor.userId === row.owner_id
}

function canSee(actor, row) {
  return isOwner(actor, row) || row.status === 'published'
    || (actor.role === 'admin' && reviewStates.has(row.status))
}

function canDownload(actor, row) {
  return row.status === 'published'
    || (row.status === 'pending_review' && (actor.role === 'admin' || isOwner(actor, row)))
    || (isOwner(actor, row) && ['ready', 'review_rejected'].includes(row.status))
}

function allowedToAct(actor, row, rule) {
  const owner = isOwner(actor, row)
  if (rule.actor === 'owner') return owner
  if (rule.actor === 'reviewer') return !owner && actor.role === 'admin'
  return owner || actor.role === 'admin'
}

function versionView(row, actor) {
  return {
    versionId: row.id,
    version: row.version,
    status: row.status,
    revision: row.revision,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    releaseNotes: row.release_notes,
    createdAt: iso(row.created_at),
    publishedAt: iso(row.published_at),
    ...((isOwner(actor, row) || actor.role === 'admin') && row.reason !== null ? { reason: row.reason } : {}),
  }
}

function actorDisplayName(actor) {
  return actor.displayName || '工坊用户'
}

function publicError(error, fallback) {
  if (!(error instanceof Problem)) return fallback
  const detail = typeof error.detail === 'string' ? error.detail : fallback.detail
  return {
    code: error.code,
    detail,
    ...(typeof error.field === 'string' ? { field: error.field } : {}),
  }
}

function pageFilter(actor, purpose, filters, criteria) {
  const limit = filters.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit 必须为 1 至 100 的整数。')
  const key = fingerprint([actor.tenantId, actor.userId, actor.role, purpose, ...criteria])
  let cursor = null
  if (filters.cursor !== undefined) {
    try {
      if (typeof filters.cursor !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/u.test(filters.cursor)) throw Error()
      const decoded = JSON.parse(Buffer.from(filters.cursor, 'base64url').toString('utf8'))
      if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== key
        || !Number.isSafeInteger(decoded[1]) || !Number.isSafeInteger(decoded[2]) || decoded[2] < 1) throw Error()
      cursor = decoded.slice(1)
    } catch {
      throw invalid('cursor 不适用于当前列表。')
    }
  }
  return { key, limit, cursor }
}

function pageResult(rows, page, time, view) {
  const items = rows.slice(0, page.limit)
  const last = items.at(-1)
  const nextCursor = rows.length > page.limit
    ? Buffer.from(JSON.stringify([page.key, last[time], last.sequence])).toString('base64url')
    : null
  return { items: items.map(view), nextCursor }
}

export function createRegistry({ db, now = Date.now, retentionMinutes = defaultRetentionMinutes, quotaBytes = Infinity }) {
  if (!Number.isFinite(retentionMinutes) || retentionMinutes <= 0) throw TypeError('retentionMinutes must be positive')
  db.exec(schema)
  const retentionMs = Math.ceil(retentionMinutes * 60_000)
  const uploadById = db.prepare('SELECT * FROM workshop_uploads WHERE id = ?')
  const versionById = db.prepare(versionSelect + ' WHERE p.tenant_id = ? AND v.id = ?')
  const packageById = db.prepare('SELECT * FROM workshop_packages WHERE tenant_id = ? AND id = ?')
  const packageByNative = db.prepare(`
    SELECT * FROM workshop_packages WHERE tenant_id = ? AND owner_id = ? AND kind = ? AND native_key = ?
  `)
  const versionByLabel = db.prepare('SELECT * FROM workshop_versions WHERE package_id = ? AND version = ?')

  function receipt(row) {
    const result = {
      uploadId: row.id,
      status: row.status,
      kind: JSON.parse(row.metadata).kind,
      sha256: row.sha256,
      sizeBytes: row.size_bytes,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    }
    if (row.status === 'validating') result.pollAfterSeconds = 2
    if (row.version_id) {
      const version = versionById.get(row.tenant_id, row.version_id)
      Object.assign(result, { packageId: version.package_id, versionId: version.id, version: version.version })
    }
    if (row.error) result.error = JSON.parse(row.error)
    return result
  }

  function storageUsage(tenantId) {
    const { size } = db.prepare(`
      SELECT COALESCE(SUM(size_bytes), 0) AS size FROM (
        SELECT u.size_bytes FROM workshop_uploads u WHERE u.tenant_id = ? AND u.status = 'validating'
        UNION ALL
        SELECT MAX(v.size_bytes) AS size_bytes
        FROM workshop_versions v JOIN workshop_packages p ON p.id = v.package_id
        WHERE p.tenant_id = ? AND v.object_name IS NOT NULL GROUP BY v.object_name
      )
    `).get(tenantId, tenantId)
    return size
  }

  function record(actor, requestId, action, resourceId, outcome) {
    if (requestId) audit(db, { requestId, tenantId: actor.tenantId, userId: actor.userId, action, resourceId, outcome })
  }

  function submitUpload(actor, { metadata, filename, stagedName, idempotencyKey, sha256, sizeBytes, requestId }) {
    const signature = fingerprint([metadata.kind, metadata.packageId ?? null, metadata.version ?? null,
      metadata.releaseNotes ?? null, sizeBytes, sha256])

    return transaction(db, () => {
      const time = now()
      const prior = db.prepare(`
        SELECT * FROM workshop_uploads WHERE tenant_id = ? AND user_id = ? AND key = ?
      `).get(actor.tenantId, actor.userId, idempotencyKey)
      if (prior && (prior.status === 'validating' || prior.expires_at > time)) {
        if (prior.fingerprint !== signature) throw conflict('IDEMPOTENCY_CONFLICT', '该幂等键已用于另一项上传。')
        return { created: false, receipt: receipt(prior) }
      }
      if (prior) db.prepare('DELETE FROM workshop_uploads WHERE id = ?').run(prior.id)
      if (metadata.packageId) {
        const item = packageById.get(actor.tenantId, metadata.packageId)
        if (!item || !isOwner(actor, item)) throw notFound()
        if (item.kind !== metadata.kind) throw problem(422, 'PACKAGE_INVALID', '包类型与已有条目不一致。', 'metadata.kind')
      }

      const quota = typeof quotaBytes === 'function' ? quotaBytes(actor.tenantId) : quotaBytes
      if (storageUsage(actor.tenantId) + sizeBytes > quota) {
        throw problem(413, 'PACKAGE_TOO_LARGE', '上传将超过当前租户的存储配额。')
      }

      const id = randomUUID()
      db.prepare(`
        INSERT INTO workshop_uploads (
          id, tenant_id, user_id, key, fingerprint, metadata, filename, staged_name, sha256, size_bytes,
          status, next_attempt_at, request_id, created_at, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'validating', ?, ?, ?, ?, ?)
      `).run(id, actor.tenantId, actor.userId, idempotencyKey, signature, JSON.stringify(metadata), filename, stagedName,
        sha256, sizeBytes, time, requestId ?? null, time, time, time + retentionMs)
      record(actor, requestId, 'upload.submit', id, 'accepted')
      return { created: true, receipt: receipt(uploadById.get(id)) }
    })
  }

  function getUpload(actor, uploadId) {
    const row = uploadById.get(uploadId)
    if (!row || row.tenant_id !== actor.tenantId || row.user_id !== actor.userId
      || (row.status !== 'validating' && row.expires_at <= now())) throw notFound()
    return receipt(row)
  }

  function claimUpload() {
    const time = now()
    const jobToken = randomUUID()
    const row = db.prepare(`
      UPDATE workshop_uploads SET job_token = ?, attempts = attempts + 1, updated_at = ?
      WHERE id = (
        SELECT id FROM workshop_uploads
        WHERE status = 'validating' AND job_token IS NULL AND next_attempt_at <= ?
        ORDER BY next_attempt_at, created_at, rowid LIMIT 1
      ) RETURNING *
    `).get(jobToken, time, time)
    if (!row) return null
    return {
      uploadId: row.id, tenantId: row.tenant_id, userId: row.user_id, metadata: JSON.parse(row.metadata),
      stagedName: row.staged_name, sha256: row.sha256, sizeBytes: row.size_bytes, filename: row.filename,
      attempts: row.attempts, jobToken,
    }
  }

  function currentJob(job) {
    const row = uploadById.get(job.uploadId)
    if (!row || row.tenant_id !== job.tenantId || row.user_id !== job.userId) throw notFound()
    return row
  }

  function complete(row, { versionId = null, error = null }) {
    const time = now()
    const status = error ? 'rejected' : 'accepted'
    db.prepare(`
      UPDATE workshop_uploads SET status = ?, staged_name = NULL, job_token = NULL,
        version_id = ?, error = ?, updated_at = ?, expires_at = MAX(expires_at, ?)
      WHERE id = ?
    `).run(status, versionId, error ? JSON.stringify(error) : null, time, time + retentionMs, row.id)
    record({ tenantId: row.tenant_id, userId: row.user_id }, row.request_id, 'upload.validate', row.id, status)
    return receipt(uploadById.get(row.id))
  }

  function reject(row, error) {
    return complete(row, { error: publicError(error, { code: 'PACKAGE_INVALID', detail: '包文件未通过校验。' }) })
  }

  function resolveVersion(row, { nativeKey, title, description, version }, objectName) {
    const metadata = JSON.parse(row.metadata)
    const existingPackage = packageByNative.get(row.tenant_id, row.user_id, metadata.kind, nativeKey)
    if (metadata.packageId && existingPackage?.id !== metadata.packageId) {
      return reject(row, problem(422, 'PACKAGE_INVALID', '包内安装标识与已有条目不一致。', 'metadata.packageId'))
    }

    if (existingPackage) {
      const existingVersion = versionByLabel.get(existingPackage.id, version)
      if (existingVersion) {
        if (existingVersion.sha256 === row.sha256 && existingVersion.size_bytes === row.size_bytes
          && existingVersion.status !== 'deleted') {
          return complete(row, { versionId: existingVersion.id })
        }
        return reject(row, conflict('VERSION_CONFLICT', '此版本号已经使用，请指定新版本号。'))
      }
      if (!metadata.packageId) return reject(row, conflict('PACKAGE_EXISTS', '请指定已有条目 ID 后上传新版本。'))
    }

    const time = now()
    const packageId = existingPackage?.id ?? randomUUID()
    if (!existingPackage) {
      db.prepare(`
        INSERT INTO workshop_packages (id, tenant_id, owner_id, kind, native_key, created_at) VALUES (?, ?, ?, ?, ?, ?)
      `).run(packageId, row.tenant_id, row.user_id, metadata.kind, nativeKey, time)
    }
    const versionId = randomUUID()
    db.prepare(`
      INSERT INTO workshop_versions (
        id, package_id, version, title, description, filename, release_notes, sha256,
        size_bytes, object_name, status, revision, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', 1, ?)
    `).run(versionId, packageId, version, title, description, row.filename, metadata.releaseNotes ?? null,
      row.sha256, row.size_bytes, objectName, time)
    return complete(row, { versionId })
  }

  function acceptUpload(job, validated, { objectName }) {
    return transaction(db, () => {
      const row = currentJob(job)
      if (row.status !== 'validating' || !job.jobToken || row.job_token !== job.jobToken) return receipt(row)
      return resolveVersion(row, validated, objectName)
    })
  }

  function rejectUpload(job, error) {
    return transaction(db, () => {
      const row = currentJob(job)
      if (row.status !== 'validating' || !job.jobToken || row.job_token !== job.jobToken) return receipt(row)
      return reject(row, error)
    })
  }

  function retryUpload(job, error) {
    return transaction(db, () => {
      const row = currentJob(job)
      if (row.status !== 'validating' || !job.jobToken || row.job_token !== job.jobToken) return receipt(row)
      const delay = retryDelaysMs[row.attempts - 1]
      if (delay === undefined) {
        return complete(row, { error: publicError(error, { code: 'SERVICE_UNAVAILABLE', detail: '暂时无法校验包，请稍后重试。' }) })
      }
      const time = now()
      db.prepare(`
        UPDATE workshop_uploads SET job_token = NULL, next_attempt_at = ?, updated_at = ? WHERE id = ?
      `).run(time + delay, time, row.id)
      return receipt(uploadById.get(row.id))
    })
  }

  function recoverUploads() {
    return db.prepare(`
      UPDATE workshop_uploads SET job_token = NULL, next_attempt_at = ?, attempts = MAX(0, attempts - 1)
      WHERE status = 'validating' AND job_token IS NOT NULL
    `).run(now()).changes
  }

  function listPackages(actor, filters = {}) {
    const scope = filters.scope ?? 'shared'
    const kind = filters.kind ?? null
    const q = filters.q ?? null
    if (scope !== 'mine' && scope !== 'shared') throw invalid('scope 必须为 mine 或 shared。')
    if (kind !== null && kind !== 'component' && kind !== 'skill') throw invalid('kind 必须为 component 或 skill。')
    if (q !== null && (typeof q !== 'string' || [...q].length > 120)) throw invalid('q 必须为最多 120 字的字符串。')
    const page = pageFilter(actor, 'packages', filters, [scope, kind, q])
    const shared = scope === 'shared'
    const dateColumn = shared ? 'v.published_at' : 'v.created_at'
    const statusClause = shared ? "v.status = 'published'" : 'p.owner_id = ?'
    // A deleted-only package remains discoverable by its owner for the next upload.
    const preferLive = shared ? '' : "(v.status = 'deleted'), "
    const parameters = [actor.tenantId, ...(shared ? [] : [actor.userId]), kind, kind]
    const cursorClause = page.cursor ? 'AND (sort_at, sequence) < (?, ?)' : ''

    const rows = db.prepare(`
      WITH ranked AS (
        SELECT v.*, p.kind, p.native_key, p.owner_id, ${dateColumn} AS sort_at, v.rowid AS sequence,
          ROW_NUMBER() OVER (
            PARTITION BY p.id ORDER BY ${preferLive}${dateColumn} DESC, v.rowid DESC
          ) AS rank
        FROM workshop_packages p JOIN workshop_versions v ON v.package_id = p.id
        WHERE p.tenant_id = ? AND ${statusClause} AND (? IS NULL OR p.kind = ?)
      )
      SELECT * FROM ranked WHERE rank = 1 AND (
        ? IS NULL OR INSTR(LOWER(title), LOWER(?)) > 0
        OR INSTR(LOWER(description), LOWER(?)) > 0 OR INSTR(LOWER(native_key), LOWER(?)) > 0
      ) ${cursorClause}
      ORDER BY sort_at DESC, sequence DESC LIMIT ?
    `).all(...parameters, q, q, q, q, ...(page.cursor ?? []), page.limit + 1)

    return pageResult(rows, page, 'sort_at', row => ({
      packageId: row.package_id,
      kind: row.kind,
      nativeKey: row.native_key,
      title: row.title,
      description: row.description,
      publisherName: (shared || ['pending_review', 'published'].includes(row.status))
        ? row.publisher_name : actorDisplayName(actor),
      latestVersion: versionView(row, actor),
    }))
  }

  function listVersions(actor, packageId, filters = {}) {
    const item = packageById.get(actor.tenantId, packageId)
    if (!item) throw notFound()
    const status = filters.status ?? null
    if (status !== null && !states.has(status)) throw invalid('版本状态无效。')
    const page = pageFilter(actor, 'versions', filters, [packageId, status])
    const owner = isOwner(actor, item)
    const statusClause = owner ? '' : actor.role === 'admin'
      ? "AND v.status IN ('pending_review', 'published', 'withdrawn')" : "AND v.status = 'published'"
    if (!db.prepare('SELECT 1 FROM workshop_versions v WHERE v.package_id = ? ' + statusClause + ' LIMIT 1').get(item.id)) {
      throw notFound()
    }
    const cursorClause = page.cursor ? 'AND (v.created_at, v.rowid) < (?, ?)' : ''
    const rows = db.prepare(versionSelect + `
      WHERE p.tenant_id = ? AND v.package_id = ? ${statusClause}
        AND (? IS NULL OR v.status = ?) ${cursorClause}
      ORDER BY v.created_at DESC, v.rowid DESC LIMIT ?
    `).all(actor.tenantId, item.id, status, status, ...(page.cursor ?? []), page.limit + 1)

    return pageResult(rows, page, 'created_at', row => versionView(row, actor))
  }

  function listReviews(actor, filters = {}) {
    if (actor.role !== 'admin') throw forbidden()
    const page = pageFilter(actor, 'reviews', filters, [])
    const cursorClause = page.cursor ? 'AND (v.submitted_at, v.rowid) > (?, ?)' : ''
    const rows = db.prepare(versionSelect + `
      WHERE p.tenant_id = ? AND v.status = 'pending_review' ${cursorClause}
      ORDER BY v.submitted_at, v.rowid LIMIT ?
    `).all(actor.tenantId, ...(page.cursor ?? []), page.limit + 1)

    return pageResult(rows, page, 'submitted_at', row => ({
      ...versionView(row, actor), packageId: row.package_id, kind: row.kind, nativeKey: row.native_key,
      title: row.title, description: row.description, publisherName: row.publisher_name, submittedAt: iso(row.submitted_at),
    }))
  }

  function act(actor, versionId, { action, expectedRevision, reason, idempotencyKey, requestId }) {
    if (!Object.hasOwn(actions, action)) throw invalid('未知的版本操作。')
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw invalid('expectedRevision 必须为正整数。')
    const rule = actions[action]
    const note = typeof reason === 'string' ? reason.trim() : null
    if (rule.reason && (!note || [...note].length > 500)) throw invalid('reason 必须包含 1 至 500 字。')
    if (!rule.reason && reason !== undefined) throw invalid('当前操作不需要 reason。')
    const signature = fingerprint([action, expectedRevision, note])

    return transaction(db, () => {
      const time = now()
      const key = [actor.tenantId, actor.userId, versionId, idempotencyKey]
      const prior = db.prepare(`
        SELECT * FROM workshop_actions WHERE tenant_id = ? AND user_id = ? AND version_id = ? AND key = ?
      `).get(...key)
      if (prior && prior.expires_at > time) {
        if (prior.fingerprint !== signature) throw conflict('IDEMPOTENCY_CONFLICT', '该幂等键已用于另一项版本操作。')
        return JSON.parse(prior.response)
      }

      const row = versionById.get(actor.tenantId, versionId)
      if (!row || !canSee(actor, row)) throw notFound()
      if (!allowedToAct(actor, row, rule)) throw forbidden()
      if (row.revision !== expectedRevision || !rule.from.includes(row.status)) {
        throw conflict('INVALID_STATE', '版本已经变化或当前状态不支持此操作。')
      }

      let { submitted_at: submittedAt, published_at: publishedAt, publisher_name: publisherName } = row
      if (action === 'submit') {
        submittedAt = time
        publisherName = actorDisplayName(actor)
      }
      if (action === 'cancel') {
        submittedAt = null
        publisherName = null
      }
      if (action === 'approve') publishedAt = time
      const objectName = action === 'delete' ? null : row.object_name
      const result = db.prepare(`
        UPDATE workshop_versions SET status = ?, revision = revision + 1, submitted_at = ?, published_at = ?,
          publisher_name = ?, reason = ?, object_name = ? WHERE id = ? AND revision = ?
      `).run(rule.to, submittedAt, publishedAt, publisherName, rule.reason ? note : row.reason,
        objectName, row.id, expectedRevision)
      if (result.changes !== 1) throw conflict('INVALID_STATE', '版本已经变化。')
      const view = versionView(versionById.get(actor.tenantId, versionId), actor)
      db.prepare(`
        INSERT INTO workshop_actions (tenant_id, user_id, version_id, key, fingerprint, response, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tenant_id, user_id, version_id, key) DO UPDATE SET
          fingerprint = excluded.fingerprint, response = excluded.response, expires_at = excluded.expires_at
      `).run(...key, signature, JSON.stringify(view), time + retentionMs)
      record(actor, requestId, 'version.' + action, versionId, 'success')
      return view
    })
  }

  function download(actor, versionId) {
    const row = versionById.get(actor.tenantId, versionId)
    if (!row || !row.object_name || !canDownload(actor, row)) throw notFound()
    return { objectName: row.object_name, filename: row.filename, sha256: row.sha256, sizeBytes: row.size_bytes, kind: row.kind }
  }

  const findObjectReference = db.prepare('SELECT 1 FROM workshop_versions WHERE object_name = ? LIMIT 1')
  const findStagingReference = db.prepare('SELECT 1 FROM workshop_uploads WHERE staged_name = ?')

  function isObjectReferenced(name) {
    return Boolean(findObjectReference.get(name))
  }

  function isStagingReferenced(name) {
    return Boolean(findStagingReference.get(name))
  }

  function referencedObjects() {
    return new Set(db.prepare('SELECT DISTINCT object_name FROM workshop_versions WHERE object_name IS NOT NULL')
      .all().map(row => row.object_name))
  }

  function referencedStaging() {
    return new Set(db.prepare('SELECT staged_name FROM workshop_uploads WHERE staged_name IS NOT NULL')
      .all().map(row => row.staged_name))
  }

  function prune() {
    return transaction(db, () => {
      const time = now()
      const uploads = db.prepare("DELETE FROM workshop_uploads WHERE status <> 'validating' AND expires_at <= ?").run(time)
      const actionKeys = db.prepare('DELETE FROM workshop_actions WHERE expires_at <= ?').run(time)
      return uploads.changes + actionKeys.changes
    })
  }

  return {
    submitUpload, getUpload, claimUpload, acceptUpload, rejectUpload, retryUpload, recoverUploads,
    listPackages, listVersions, listReviews, act, download, storageUsage, prune,
    isObjectReferenced, isStagingReferenced, referencedObjects, referencedStaging,
  }
}
