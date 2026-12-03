import { invalid, jsonObject, MIB, validVersion } from './common.js';

const manifestKeys = new Set([
  'schemaVersion', 'id', 'version', 'publisher', 'displayName', 'description', 'icon', 'kind', 'dependencies',
  'entry', 'runtime', 'minSize', 'defaultSize', 'maxSize', 'multiInstance', 'permissions', 'networkOrigins',
  'category', 'keywords', 'businessRoles', 'agent',
]);
const capabilityNames = new Set([
  'files.read', 'files.write', 'documents.preview', 'documents.bytes', 'documents.write', 'actions.write',
  'network.stream', 'network.websocket', 'network.credentials', 'embed.external', 'jobs.background', 'backends.call',
]);
const dataSources = new Set(['home', 'mail', 'documents', 'files', 'browser', 'materials', 'deliverables']);
const runtimeTimeouts = {
  workerTimeoutMs: 300_000, backendCallTimeoutMs: 300_000, documentPreviewTimeoutMs: 300_000,
  workerQueueTimeoutMs: 120_000, webMonitorTimeoutMs: 300_000, hostReadTimeoutMs: 300_000,
};
const networkTimeouts = Object.fromEntries([
  'httpTimeoutMs', 'streamResponseTimeoutMs', 'streamIdleTimeoutMs', 'streamTotalTimeoutMs',
  'webSocketHandshakeTimeoutMs', 'backgroundHttpTimeoutMs',
].map(key => [key, 600_000]));
const resourceMaximums = {
  storageBytes: 256 * MIB, httpBodyBytes: 16 * MIB, streamResponseBytes: 512 * MIB, fileWriteBytes: 1024 * MIB,
};

function boundedText(value, limit) {
  return typeof value === 'string' && value.length >= 1 && value.length <= limit;
}

function boundedInteger(value, minimum, maximum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function uniqueList(value, min, max, accepts) {
  return Array.isArray(value) && value.length >= min && value.length <= max &&
    new Set(value).size === value.length && value.every(accepts);
}

function allowedKeys(value, keys) {
  return jsonObject(value) && Object.keys(value).every(key => keys.has(key));
}

export function validPackagePath(path) {
  return boundedText(path, 240) && !/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(path) &&
    !/[\\\x00-\x1f]/u.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
}

function grid(size) {
  return jsonObject(size) && Object.keys(size).length === 2 &&
    boundedInteger(size.columns, 2, 12) && boundedInteger(size.rows, 2, 64);
}

function parseOrigin(text) {
  if (!boundedText(text, 300)) return undefined;
  const url = URL.parse(text);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash || !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/u.test(url.origin)) return undefined;
  return url.origin;
}

export function validateManifest(manifest, version) {
  if (!allowedKeys(manifest, manifestKeys) || manifest.schemaVersion !== 2 ||
      manifest.kind !== 'widget' || manifest.runtime !== 'sandboxed-frame') {
    invalid('Only Workbench schema 2 sandboxed widget manifests are supported.', 'manifest');
  }
  if (typeof manifest.id !== 'string' || !/^local\.component\.[a-z0-9-]{0,59}[a-z0-9]$/u.test(manifest.id)) {
    invalid('The component manifest has an invalid local component ID.', 'manifest.id');
  }
  if (!validVersion(manifest.version)) invalid('The manifest has an invalid version.', 'manifest.version');
  if (version !== undefined && manifest.version !== version) {
    invalid('The component version must match manifest.version.', 'version');
  }
  if (!boundedText(manifest.publisher, 120) || !boundedText(manifest.displayName, 80) ||
      !boundedText(manifest.description, 500) || !validPackagePath(manifest.entry) || !validPackagePath(manifest.icon) ||
      typeof manifest.multiInstance !== 'boolean' || (manifest.dependencies !== undefined &&
        (!Array.isArray(manifest.dependencies) || manifest.dependencies.length !== 0))) {
    invalid('The component manifest has invalid display, entry, or dependency metadata.', 'manifest');
  }
  const { minSize, defaultSize, maxSize } = manifest;
  if (![minSize, defaultSize, maxSize].every(grid) || ['columns', 'rows'].some(key =>
    minSize[key] > defaultSize[key] || maxSize[key] < defaultSize[key])) {
    invalid('The component sizes must be inside the Workbench grid bounds.', 'manifest');
  }
  const permissions = manifest.permissions;
  const origins = manifest.networkOrigins;
  if (!uniqueList(permissions, 0, 2, value => value === 'network' || value === 'host-network') ||
      permissions.includes('network') !== (origins !== undefined) ||
      (origins !== undefined && (!Array.isArray(origins) || origins.length > 32 ||
        !uniqueList(origins.map(parseOrigin), 1, 32, Boolean)))) {
    invalid('The component manifest has invalid network permissions or origins.', 'manifest.permissions');
  }
  if (manifest.agent?.snapshot !== false || !Array.isArray(manifest.agent.commands) ||
      Object.keys(manifest.agent).length !== 2 || manifest.agent.commands.length !== 0) {
    invalid('A component package may not grant Agent snapshots or commands.', 'manifest.agent');
  }
  for (const [key, accepts] of Object.entries({
    category: value => boundedText(value, 40),
    keywords: value => uniqueList(value, 1, 32, item => boundedText(item, 40)),
    businessRoles: value => uniqueList(value, 1, 32, item => boundedText(item, 60)),
  })) {
    if (manifest[key] !== undefined && !accepts(manifest[key])) {
      invalid('The component manifest has invalid display metadata.', 'manifest.' + key);
    }
  }
}

function validatePolicy(pkg, key, accepts) {
  const policy = pkg[key];
  if (policy !== undefined && (!jsonObject(policy) ||
      Object.entries(policy).some(([name, value]) => !accepts(name, value)))) {
    invalid('The component declares an invalid policy.', key);
  }
}

export function validatePolicies(pkg) {
  if (!uniqueList(pkg.dataCapabilities, 0, 7, kind => dataSources.has(kind))) {
    invalid('The component declares an invalid or duplicate data capability.', 'dataCapabilities');
  }
  if (pkg.capabilities !== undefined) {
    const names = new Set();
    if (!Array.isArray(pkg.capabilities) || pkg.capabilities.some(capability => {
      if (!jsonObject(capability) || Object.keys(capability).some(key => key !== 'name' && key !== 'scopes')) return true;
      const { name, scopes } = capability;
      if (!capabilityNames.has(name) || names.has(name) ||
          (scopes !== undefined && !uniqueList(scopes, 0, 32, value => boundedText(value, 4096)))) return true;
      names.add(name);
      return false;
    })) invalid('The component declares an invalid or duplicate capability.', 'capabilities');
  }
  validatePolicy(pkg, 'runtimePolicy', (key, value) =>
    Object.hasOwn(runtimeTimeouts, key) && boundedInteger(value, 1_000, runtimeTimeouts[key]));
  validatePolicy(pkg, 'networkPolicy', (key, value) =>
    (key === 'streamTotalTimeoutMs' && value === null) ||
    (Object.hasOwn(networkTimeouts, key) && boundedInteger(value, 1_000, networkTimeouts[key])));
  validatePolicy(pkg, 'resourcePolicy', (key, value) =>
    (key === 'longStream' && typeof value === 'boolean') ||
    (Object.hasOwn(resourceMaximums, key) && boundedInteger(value, MIB, resourceMaximums[key])));
  validatePolicy(pkg, 'backgroundPolicy', (key, value) =>
    (key === 'minIntervalMs' && boundedInteger(value, 10_000, 60_000)) ||
    (key === 'resultBytes' && boundedInteger(value, 65_536, 524_288)));
}
