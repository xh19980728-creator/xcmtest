import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import Fastify, { LogController } from 'fastify'
import multipart from '@fastify/multipart'
import rateLimit from '@fastify/rate-limit'
import { createAuth, registerAuthRoutes } from './auth.js'
import { openDatabase, requireDatabaseMode } from './db.js'
import { errorHandler, problem, sendProblem } from './errors.js'
import { createJobs } from './jobs.js'
import { createRegistry } from './registry.js'
import { registerPackageRoutes } from './routes.js'
import { createStorage } from './storage.js'

export async function buildApp({ dataDir, mode, verifyTicket, scanPackage, adminSubjects, logger = false,
  quotaBytes = 2 * 1024 ** 3, retentionDays = 180, sessionSeconds = 1800,
  globalRate = 300, authRate = 20, uploadRate = 10, uploadConcurrency = 8, trustProxy = false,
  workerIntervalMs = 1000, startJobsOnReady = true, now = Date.now }) {
  if (!dataDir || typeof verifyTicket !== 'function' || typeof scanPackage !== 'function') {
    throw new Error('dataDir, verifyTicket and scanPackage are required')
  }
  const app = Fastify({
    logger, trustProxy, logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(), requestIdHeader: false,
    bodyLimit: 16 * 1024, requestTimeout: 5 * 60 * 1000,
    ajv: { customOptions: { removeAdditional: false } },
  })
  const db = openDatabase(join(dataDir, 'workshop.sqlite'))
  let jobs
  app.addHook('onClose', async () => {
    try { await jobs?.stop() } finally { db.close() }
  })
  try {
    if (mode) requireDatabaseMode(db, mode)
    const storage = await createStorage(dataDir)
    const auth = createAuth({ db, verifyTicket, adminSubjects, now, sessionSeconds })
    const registry = createRegistry({ db, now, quotaBytes })
    jobs = createJobs({ db, registry, storage, auth, scanPackage, log: app.log, retentionDays, workerIntervalMs, now })

    app.addHook('onRequest', async (request, reply) => {
      reply.header('X-Request-Id', request.id).header('Cache-Control', 'no-store')
    })
    app.setErrorHandler(errorHandler)
    app.setNotFoundHandler((request, reply) => sendProblem(reply, request, problem(404, 'NOT_FOUND', '资源不存在。')))
    await app.register(rateLimit, {
      max: globalRate, timeWindow: '1 minute', cache: 5000,
      errorResponseBuilder: (_request, context) => problem(429, 'RATE_LIMITED', '请求过于频繁。', undefined,
        Math.max(1, Math.ceil(context.ttl / 1000))),
    })
    await app.register(multipart, { throwFileSizeLimit: true })
    app.get('/healthz', { config: { rateLimit: false } }, async () => {
      db.prepare('SELECT 1').get()
      return { status: 'ok' }
    })
    await app.register(async api => {
      registerAuthRoutes(api, auth, { authRate })
      registerPackageRoutes(api, { auth, registry, storage, jobs, db, uploadRate, uploadConcurrency })
    }, { prefix: '/api/v1' })
    app.decorate('startJobs', jobs.start)
    if (startJobsOnReady) app.addHook('onReady', () => jobs.start())
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}
