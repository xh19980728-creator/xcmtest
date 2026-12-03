import { audit } from './db.js'
import { problem } from './errors.js'
import { PACKAGE_LIMITS } from './validators.js'

const maxFile = Math.max(...Object.values(PACKAGE_LIMITS))
const maxMetadata = 8 * 1024
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu
const version = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u
const mediaType = { component: 'application/json', skill: 'application/zip' }
const actions = new Set(['submit', 'cancel', 'approve', 'reject', 'withdraw', 'delete'])

function invalid(field) {
  return problem(400, 'INVALID_REQUEST', '请求字段无效或缺失。', field)
}

function record(value, fields, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(field)
  for (const name of Object.keys(value)) {
    if (!fields.includes(name)) throw invalid(name)
  }
  return value
}

function idempotencyKey(request) {
  const key = request.headers['idempotency-key']
  if (typeof key !== 'string' || !uuid.test(key)) throw invalid('Idempotency-Key')
  return key.toLowerCase()
}

function readMetadata(value) {
  const data = record(value, ['kind', 'packageId', 'version', 'sizeBytes', 'sha256', 'releaseNotes'], 'metadata')
  const { kind, packageId, sizeBytes, sha256, releaseNotes } = data
  if (kind !== 'component' && kind !== 'skill') throw invalid('kind')
  if (packageId !== undefined && (typeof packageId !== 'string' || !uuid.test(packageId))) throw invalid('packageId')
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw invalid('sizeBytes')
  if (sizeBytes > PACKAGE_LIMITS[kind]) throw problem(413, 'PACKAGE_TOO_LARGE', '文件超出该类型的大小限制。', 'sizeBytes')
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) throw invalid('sha256')
  if (kind === 'skill' ? typeof data.version !== 'string' || data.version.length > 48 || !version.test(data.version) : Object.hasOwn(data, 'version')) {
    throw invalid('version')
  }
  if (releaseNotes !== undefined && (typeof releaseNotes !== 'string' || [...releaseNotes].length > 1000)) throw invalid('releaseNotes')
  return { kind, packageId: packageId?.toLowerCase(), version: data.version, sizeBytes, sha256, releaseNotes }
}

async function metadataPart(part) {
  if (part.mimetype !== 'application/json') throw problem(415, 'UNSUPPORTED_MEDIA', 'metadata 必须是 application/json。', 'metadata')
  // JSON 文本部件和浏览器 FormData 的 JSON Blob 都按原始字节检查 UTF-8 和大小。
  const chunks = []
  let bytes = 0
  for await (const chunk of part.file) {
    bytes += chunk.length
    if (bytes > maxMetadata) throw invalid('metadata')
    chunks.push(chunk)
  }
  let parsed
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw invalid('metadata')
  }
  return readMetadata(parsed)
}

function safeFilename(value) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 180 || /[\u0000-\u001f\u007f/\\]/u.test(value) || !value.isWellFormed()) {
    throw invalid('filename')
  }
  return value
}

function disposition(name) {
  const ascii = name.replace(/[^a-zA-Z0-9._-]/gu, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

async function receiveUpload(request, reply, { actor, registry, storage, jobs }) {
  const key = idempotencyKey(request)
  if (!request.isMultipart()) throw problem(415, 'UNSUPPORTED_MEDIA', '上传必须使用 multipart/form-data。')
  if (Number(request.headers['content-length']) > maxFile + 64 * 1024) throw problem(413, 'PACKAGE_TOO_LARGE', '上传请求体超出大小限制。')

  let staged
  let submitted = false
  let metadata
  let filename
  let mime
  const abort = new AbortController()
  const onAbort = () => abort.abort()
  request.raw.once('aborted', onAbort)
  try {
    const parts = request.parts({
      isPartAFile: (field, contentType, name) => field === 'metadata' || contentType === 'application/octet-stream' || name !== undefined,
      limits: { parts: 3, fields: 2, files: 2, fileSize: maxFile + 1, fieldSize: maxMetadata, headerPairs: 32 },
    })
    for await (const part of parts) {
      if (part.fieldname === 'metadata' && !metadata) {
        metadata = await metadataPart(part)
      } else if (part.fieldname === 'file' && part.type === 'file' && !staged) {
        filename = safeFilename(part.filename)
        mime = part.mimetype
        if (!Object.values(mediaType).includes(mime)) throw problem(415, 'UNSUPPORTED_MEDIA', '文件媒体类型不受支持。', 'file')
        const limit = mime === mediaType.skill ? PACKAGE_LIMITS.skill : PACKAGE_LIMITS.component
        staged = await storage.stage(part.file, limit, { signal: abort.signal })
      } else {
        throw invalid('multipart')
      }
    }
    if (!metadata || !staged) throw invalid(!metadata ? 'metadata' : 'file')
    if (mediaType[metadata.kind] !== mime) throw problem(415, 'UNSUPPORTED_MEDIA', '文件媒体类型与 kind 不匹配。', 'file')
    if (staged.sha256 !== metadata.sha256 || staged.sizeBytes !== metadata.sizeBytes) {
      throw problem(422, 'CHECKSUM_MISMATCH', '文件字节数或 SHA-256 不匹配。', 'file')
    }
    const { kind, packageId, version, releaseNotes } = metadata
    if (abort.signal.aborted) throw invalid('file')
    const currentActor = actor()
    const result = registry.submitUpload(currentActor, { metadata: { kind, packageId, version, releaseNotes }, filename,
      idempotencyKey: key, requestId: request.id, ...staged })
    submitted = result.created
    jobs.wake()
    return reply.code(submitted ? 202 : 200)
      .header('Location', `/api/v1/uploads/${result.receipt.uploadId}`)
      .send(receiptPayload(result.receipt))
  } finally {
    request.raw.off('aborted', onAbort)
    if (staged && !submitted) await storage.removeStage(staged.stagedName)
  }
}

function receiptPayload(receipt) {
  return receipt.status === 'validating' ? { ...receipt, pollAfterSeconds: 2 } : receipt
}

function listFilters(query, supported = []) {
  const { limit, cursor, kind, q, scope } = record(query, ['limit', 'cursor', ...supported], 'query')
  if (limit !== undefined && (typeof limit !== 'string' || !/^[1-9][0-9]{0,2}$/u.test(limit) || Number(limit) > 100)) throw invalid('limit')
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 1024)) throw invalid('cursor')
  if (kind !== undefined && kind !== 'component' && kind !== 'skill') throw invalid('kind')
  if (q !== undefined && (typeof q !== 'string' || [...q].length > 120)) throw invalid('q')
  if (scope !== undefined && scope !== 'mine' && scope !== 'shared') throw invalid('scope')
  return { cursor, limit: limit === undefined ? undefined : Number(limit), kind, q, scope }
}

export function registerPackageRoutes(app, { auth, registry, storage, jobs, db, uploadRate, uploadConcurrency }) {
  let receiving = 0
  app.post('/uploads', { config: { rateLimit: { max: uploadRate } } }, async (request, reply) => {
    // 在读入附件前验权。上传期间账号可能停用，在接收成功写入队列前再次验权。
    const actor = () => auth.principal(request)
    actor()
    if (receiving >= uploadConcurrency) throw problem(503, 'SERVICE_UNAVAILABLE', '当前接收的上传过多，请稍后重试。', undefined, 5)
    receiving++
    try {
      return await receiveUpload(request, reply, { actor, registry, storage, jobs })
    } finally {
      receiving--
    }
  })
  app.get('/uploads/:uploadId', async request => receiptPayload(registry.getUpload(auth.principal(request), request.params.uploadId)))
  app.get('/packages', async request => registry.listPackages(auth.principal(request), listFilters(request.query, ['kind', 'q', 'scope'])))
  app.get('/packages/:packageId/versions', async request => registry.listVersions(auth.principal(request), request.params.packageId, listFilters(request.query)))
  app.get('/admin/reviews', async request => registry.listReviews(auth.principal(request), listFilters(request.query)))
  app.post('/versions/:versionId/actions', async request => {
    const actor = auth.principal(request)
    const { action, expectedRevision, reason } = record(request.body, ['action', 'expectedRevision', 'reason'], 'body')
    if (!actions.has(action)) throw invalid('action')
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw invalid('expectedRevision')
    if (action === 'reject' || action === 'withdraw') {
      if (typeof reason !== 'string' || !reason.trim() || [...reason.trim()].length > 500) throw invalid('reason')
    } else if (reason !== undefined) throw invalid('reason')
    return registry.act(actor, request.params.versionId, {
      action, expectedRevision, reason: reason?.trim(), idempotencyKey: idempotencyKey(request), requestId: request.id,
    })
  })
  app.get('/versions/:versionId/download', { exposeHeadRoute: false }, async (request, reply) => {
    const actor = auth.principal(request)
    const versionId = request.params.versionId
    const file = registry.download(actor, versionId)
    const stream = await storage.readObject(file.objectName, file.sizeBytes).catch(() => {
      throw problem(503, 'SERVICE_UNAVAILABLE', '包文件暂时不可用，请稍后重试。', undefined, 5)
    })
    try {
      // 文件打开期间，其他请求可能已下架该版本或撤销会话。发送前重验可见性。
      registry.download(auth.principal(request), versionId)
      audit(db, { ...actor, requestId: request.id, action: 'version.download', resourceId: versionId, outcome: 'success' })
      return reply.type(mediaType[file.kind]).headers({
        'Content-Length': file.sizeBytes,
        'Content-Disposition': disposition(file.filename),
        'Cache-Control': 'private, no-store',
        ETag: `"${file.sha256}"`,
      }).send(stream)
    } catch (error) {
      stream.destroy()
      throw error
    }
  })
}
