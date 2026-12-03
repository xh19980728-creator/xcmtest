import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import { buildApp } from '../src/app.js'

const methods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])
const pathFields = new Set(['summary', 'description', 'servers', 'parameters'])

function resolveLocalRef(source, reference) {
  assert.ok(typeof reference === 'string' && reference.startsWith('#/'), `Expected a local reference: ${reference}`)
  return reference.slice(2).split('/').reduce((current, escaped) => {
    const key = decodeURIComponent(escaped).replaceAll('~1', '/').replaceAll('~0', '~')
    assert.ok(current && Object.hasOwn(current, key), `Broken OpenAPI reference: ${reference}`)
    return current[key]
  }, source)
}

function checkReferences(source, node = source, visited = new WeakSet()) {
  if (!node || typeof node !== 'object' || visited.has(node)) return
  visited.add(node)
  if (Object.hasOwn(node, '$ref')) resolveLocalRef(source, node.$ref)
  for (const value of Object.values(node)) checkReferences(source, value, visited)
}

function readOperations(source) {
  assert.match(source.openapi, /^3\.1\.\d+$/u)
  assert.equal(source.components.securitySchemes.workshopBearer.scheme, 'bearer')
  const operations = new Set()
  const ids = new Set()
  for (const [path, item] of Object.entries(source.paths)) {
    assert.match(path, /^\//u, `Invalid OpenAPI path: ${path}`)
    const pathVariables = [...path.matchAll(/\{([^{}]+)\}/gu)].map(match => match[1]).sort()
    for (const [method, operation] of Object.entries(item)) {
      if (pathFields.has(method) || method.startsWith('x-')) continue
      assert.ok(methods.has(method), `Unknown path field: ${method} on ${path}`)
      const key = `${method.toUpperCase()} ${path}`
      assert.match(operation.operationId ?? '', /^[a-z][A-Za-z0-9]*$/u, `Missing or invalid operationId: ${key}`)
      assert.ok(!ids.has(operation.operationId), `Duplicate operationId: ${operation.operationId}`)
      assert.ok(Object.keys(operation.responses ?? {}).some(code => /^2\d\d$/u.test(code)), `Missing success response: ${key}`)
      const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])]
        .map(parameter => parameter.$ref ? resolveLocalRef(source, parameter.$ref) : parameter)
        .filter(parameter => parameter.in === 'path')
      assert.deepEqual(parameters.map(parameter => parameter.name).sort(), pathVariables, `Incorrect path parameters: ${key}`)
      assert.ok(parameters.every(parameter => parameter.required === true), `Optional path parameter: ${key}`)
      ids.add(operation.operationId)
      operations.add(key)
    }
  }
  return operations
}

function readFastifyRoutes(app) {
  const routes = new Set()
  const parents = []
  // With commonPrefix disabled, Fastify nests only actual path prefixes, such as /uploads.
  for (const line of app.printRoutes({ commonPrefix: false }).trimEnd().split('\n')) {
    const fields = /^((?:│   | {4})*)(?:├──|└──) (\/\S*) \(([A-Z]+(?:, [A-Z]+)*)\)$/u.exec(line)
    assert.ok(fields, `Unexpected Fastify route tree line: ${line}`)
    const [, indent, suffix, methods] = fields
    const depth = indent.length / 4
    assert.ok(depth <= parents.length, `Unexpected Fastify route depth: ${line}`)
    const path = `${parents[depth - 1] ?? ''}${suffix}`
    parents.length = depth
    parents.push(path)
    for (const method of methods.split(', ')) {
      routes.add(`${method} ${path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/gu, '{$1}')}`)
    }
  }
  return routes
}

const yaml = await readFile(new URL('../openapi.yaml', import.meta.url), 'utf8')
const parsed = parseDocument(yaml)
assert.equal(parsed.errors.length, 0, parsed.errors.map(error => error.message).join('\n'))
const source = parsed.toJS()
checkReferences(source)
const documented = readOperations(source)
const dataDir = await mkdtemp(join(tmpdir(), 'workshop-openapi-'))
let app
try {
  app = await buildApp({ dataDir, verifyTicket: async () => null, scanPackage: async () => {} })
  await app.ready()
  const actual = readFastifyRoutes(app)
  // Fastify generates HEAD for GET handlers by default. The OpenAPI lists the explicit operations.
  for (const route of actual) {
    if (route.startsWith('HEAD ') && !documented.has(route) && actual.has(`GET ${route.slice(5)}`)) actual.delete(route)
  }
  const omitted = [...actual].filter(route => !documented.has(route))
  const undefinedRoutes = [...documented].filter(route => !actual.has(route))
  const differences = [
    ...omitted.map(route => `Missing from OpenAPI: ${route}`),
    ...undefinedRoutes.map(route => `Missing from Fastify: ${route}`),
  ]
  assert.deepEqual(differences, [], differences.join('\n'))
  console.log(`OpenAPI covers all ${actual.size} explicit Fastify operations.`)
} finally {
  try { await app?.close() } finally { await rm(dataDir, { recursive: true, force: true }) }
}
