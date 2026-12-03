import { execFile } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { pruneAudit } from './db.js'
import { Problem, logFields, problem } from './errors.js'

const dayMs = 24 * 60 * 60 * 1000

export function validateInWorker(kind, filename, version) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./validation-thread.js', import.meta.url), {
      workerData: { kind, filename, version },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    })
    const timeout = setTimeout(() => {
      reject(new Error('Static package validation timed out'))
      void worker.terminate()
    }, 90_000).unref()
    worker.once('message', result => {
      if (result.problem) {
        const { status, code, detail, field } = result.problem
        reject(problem(status, code, detail, field))
      } else if (result.failed) reject(new Error('Static package validator failed'))
      else resolve(result.metadata)
    })
    worker.once('error', reject)
    worker.once('exit', () => {
      clearTimeout(timeout)
      reject(new Error('Validator exited without a result'))
    })
  })
}

export function createScanner({ command, args = [], timeoutMs = 30_000 }) {
  // 命令必须是部署方提供的扫描器。以文件路径为参数调用，从不通过 shell 打开包内文件。
  return filename => new Promise((resolve, reject) => {
    execFile(command, [...args, filename], { timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true }, error => {
      if (!error) return resolve()
      if (error.code === 1) return reject(problem(422, 'PACKAGE_INVALID', '安全扫描未通过。', 'file'))
      reject(new Error('Package scanner unavailable'))
    })
  })
}

export function createJobs({ db, registry, storage, auth, scanPackage, validate = validateInWorker, log,
  retentionDays = 180, sweepIntervalMs = 60 * 60 * 1000, workerIntervalMs = 1000, now = Date.now }) {
  let stopping = false
  let active = null
  let schedule = null
  let nextSweep = 0

  async function processJob(job) {
    let objectName
    try {
      const getActor = () => auth.currentActor(job.tenantId, job.userId)
      if (!getActor()) throw problem(403, 'ACCOUNT_DISABLED', '上传账号已停用。')
      const filename = storage.stagingPath(job.stagedName)
      const metadata = await validate(job.metadata.kind, filename, job.metadata.version)
      await scanPackage(filename)
      objectName = await storage.promote(job.stagedName)
      await storage.verifyObject(objectName, job.sizeBytes, job.sha256)
      const actor = getActor()
      if (!actor) throw problem(403, 'ACCOUNT_DISABLED', '上传账号已停用。')
      registry.acceptUpload(job, metadata, { objectName, displayName: actor.displayName })
    } catch (error) {
      if (error instanceof Problem) registry.rejectUpload(job, error)
      else {
        log.warn({ ...logFields(error), uploadId: job.uploadId }, 'upload job will retry')
        registry.retryUpload(job, problem(503, 'SERVICE_UNAVAILABLE', '校验或存储暂时不可用，请重新上传。'))
      }
    } finally {
      if (objectName && !registry.isObjectReferenced(objectName)) await storage.removeObject(objectName)
      if (!registry.isStagingReferenced(job.stagedName)) await storage.removeStage(job.stagedName)
    }
  }

  async function tick() {
    if (now() >= nextSweep) {
      nextSweep = now() + sweepIntervalMs
      registry.prune()
      pruneAudit(db, now() - retentionDays * dayMs)
      await storage.sweep({ staged: registry.referencedStaging(), stored: registry.referencedObjects(), cutoff: now() - dayMs })
    }
    while (!stopping) {
      const job = registry.claimUpload()
      if (!job) break
      await processJob(job)
    }
  }

  function wake() {
    if (!schedule || active || stopping) return
    active = tick().catch(error => {
      log.error(logFields(error), 'background job failed')
    }).finally(() => { active = null })
  }

  return {
    start() {
      if (schedule || stopping) return
      registry.recoverUploads()
      schedule = setInterval(wake, workerIntervalMs).unref()
      wake()
    },
    wake,
    async stop() {
      stopping = true
      clearInterval(schedule)
      await active
    },
  }
}
