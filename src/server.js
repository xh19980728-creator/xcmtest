import { buildApp } from './app.js'
import { loadConfig } from './config.js'
import { logFields } from './errors.js'

let app
try {
  const config = loadConfig()
  app = await buildApp({ ...config, logger: { level: 'info' }, startJobsOnReady: false })
  await app.listen({ host: config.host, port: config.port })
  // 确认端口成功绑定后再恢复旧任务，避免重复启动时抢占现有进程的队列。
  app.startJobs()
  app.log.info({ mode: config.mode }, 'Workshop API ready')
} catch (error) {
  console.error(app ? logFields(error) : error.message, 'Workshop API failed to start')
  await app?.close()
  process.exitCode = 1
}

if (app?.server.listening) {
  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    try { await app.close() } catch (error) {
      app.log.error(logFields(error), 'Workshop API failed to stop cleanly')
      process.exitCode = 1
    }
  }
  process.on('SIGINT', close)
  process.on('SIGTERM', close)
}
