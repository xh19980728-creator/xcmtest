import { STATUS_CODES } from 'node:http'

export class Problem extends Error {
  constructor(status, code, detail, field, retryAfter) {
    super(detail ?? code)
    this.name = 'Problem'
    this.status = status
    this.code = code
    this.detail = detail
    this.field = field
    this.retryAfter = retryAfter
  }
}

export const problem = (status, code, detail, field, retryAfter) =>
  new Problem(status, code, detail, field, retryAfter)

export function sendProblem(reply, request, error) {
  if (error.status === 401) reply.header('WWW-Authenticate', 'Bearer')
  if (error.retryAfter) reply.header('Retry-After', error.retryAfter)
  return reply.code(error.status).type('application/problem+json').send({
    type: 'about:blank', title: STATUS_CODES[error.status], status: error.status,
    code: error.code, requestId: request.id, detail: error.detail, field: error.field,
  })
}

export function errorHandler(error, request, reply) {
  if (error instanceof Problem) return sendProblem(reply, request, error)
  if (error.code === 'FST_REQ_FILE_TOO_LARGE' || error.statusCode === 413) {
    return sendProblem(reply, request, problem(413, 'PACKAGE_TOO_LARGE', '请求或附件超出大小限制。'))
  }
  if (error.statusCode === 429) {
    return sendProblem(reply, request, problem(429, 'RATE_LIMITED', '请求过于频繁，请稍后重试。', undefined, reply.getHeader('Retry-After') ?? 60))
  }
  if (error.statusCode === 415) {
    return sendProblem(reply, request, problem(415, 'UNSUPPORTED_MEDIA', '请求媒体类型不受支持。'))
  }
  if (error.statusCode >= 400 && error.statusCode < 500) {
    return sendProblem(reply, request, problem(400, 'INVALID_REQUEST', '请求格式不正确或包含多余字段。'))
  }
  // 客户端错误和服务日志都只保留稳定分类，避免泄露凭据和上传正文。
  request.log.error({ ...logFields(error), requestId: request.id }, 'request failed')
  return sendProblem(reply, request, problem(500, 'INTERNAL_ERROR', '服务暂时无法完成此请求。'))
}

export function logFields(error) {
  const allowed = /^[A-Z0-9_]{1,64}$/u
  return { errorCode: typeof error?.code === 'string' && allowed.test(error.code) ? error.code : 'UNEXPECTED' }
}
