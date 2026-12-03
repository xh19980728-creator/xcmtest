import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { copyFile, link, mkdir, open, readdir, stat, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { problem } from './errors.js'

const storageName = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u

async function syncDirectory(dir) {
  // Node 的 Windows 文件 API 不支持打开目录进行 fsync。
  if (process.platform === 'win32') return
  const handle = await open(dir, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

export async function createStorage(dataDir) {
  const staging = resolve(dataDir, 'staging')
  const objects = resolve(dataDir, 'objects')
  await Promise.all([mkdir(staging, { recursive: true, mode: 0o700 }), mkdir(objects, { recursive: true, mode: 0o700 })])

  function filePath(dir, name) {
    if (!storageName.test(name)) throw new Error('Invalid internal storage name')
    return join(dir, name)
  }

  async function remove(dir, name) {
    await unlink(filePath(dir, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
  }

  async function stage(stream, limit, { signal } = {}) {
    const name = randomUUID()
    const path = filePath(staging, name)
    const digest = createHash('sha256')
    let sizeBytes = 0
    const hashing = new Transform({ transform(chunk, _encoding, done) {
      sizeBytes += chunk.length
      if (sizeBytes > limit) return done(problem(413, 'PACKAGE_TOO_LARGE', '文件超出大小限制。', 'file'))
      digest.update(chunk)
      done(null, chunk)
    } })
    try {
      await pipeline(stream, hashing, createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true }), { signal })
      if (stream.truncated) throw problem(413, 'PACKAGE_TOO_LARGE', '文件超出大小限制。', 'file')
      await syncDirectory(staging)
      return { stagedName: name, sha256: digest.digest('hex'), sizeBytes }
    } catch (error) {
      await remove(staging, name)
      throw error
    }
  }

  async function promote(stagedName) {
    const name = randomUUID()
    const source = filePath(staging, stagedName)
    const destination = filePath(objects, name)
    // 保留暂存文件直至数据库提交。进程中断可重做，孤立对象由清理任务释放。
    try {
      await link(source, destination)
    } catch (error) {
      if (!['EXDEV', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error
      await copyFile(source, destination, constants.COPYFILE_EXCL)
      const file = await open(destination, 'r+')
      try { await file.sync() } finally { await file.close() }
    }
    await syncDirectory(objects)
    return name
  }

  async function readObject(name, expectedBytes) {
    const file = await open(filePath(objects, name), 'r')
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size !== expectedBytes) throw new Error('Object metadata mismatch')
      return file.createReadStream()
    } catch (error) {
      await file.close()
      throw error
    }
  }

  async function verifyObject(name, expectedBytes, expectedHash) {
    const digest = createHash('sha256')
    const stream = await readObject(name, expectedBytes)
    for await (const chunk of stream) digest.update(chunk)
    if (digest.digest('hex') !== expectedHash) {
      throw problem(422, 'CHECKSUM_MISMATCH', '暂存对象的 SHA-256 与原始文件不一致。', 'file')
    }
  }

  async function sweep(dir, keep, cutoff) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !storageName.test(entry.name) || keep.has(entry.name)) continue
      const info = await stat(filePath(dir, entry.name)).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (info && info.mtimeMs < cutoff) await remove(dir, entry.name)
    }
  }

  return {
    stage, promote, readObject, verifyObject,
    stagingPath: name => filePath(staging, name),
    removeStage: name => remove(staging, name),
    removeObject: name => remove(objects, name),
    async sweep({ staged, stored, cutoff }) {
      await Promise.all([sweep(staging, staged, cutoff), sweep(objects, stored, cutoff)])
    },
  }
}
