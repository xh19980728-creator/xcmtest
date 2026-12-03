import { parentPort, workerData } from 'node:worker_threads'
import { Problem } from './errors.js'
import { validatePackage } from './validators.js'

try {
  const { kind, filename, version } = workerData
  parentPort.postMessage({ metadata: await validatePackage(kind, filename, version) })
} catch (error) {
  parentPort.postMessage(error instanceof Problem ? {
    problem: { status: error.status, code: error.code, detail: error.detail, field: error.field },
  } : { failed: true })
}
