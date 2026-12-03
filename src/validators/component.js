import { posix } from 'node:path';
import { hasNativeExecutableHeader, invalid, jsonObject, MIB, utf8 } from './common.js';
import { validPackagePath, validateManifest, validatePolicies } from './component-metadata.js';
import { validateComponentState, validateLinkPorts } from './component-state.js';
import { verifyStaticResources } from './component-static.js';
import { verifyOffice } from './zip.js';

const packageKeys = new Set([
  'sdkVersion', 'manifest', 'stateSchema', 'initialState', 'dataCapabilities', 'capabilities', 'networkPolicy',
  'runtimePolicy', 'resourcePolicy', 'backgroundPolicy', 'linkPorts', 'files',
]);
const fileKeys = new Set(['path', 'content', 'encoding']);
const extensions = new Set([
  '.html', '.js', '.mjs', '.css', '.json', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.woff', '.woff2',
  '.ttf', '.otf', '.wasm', '.bcmap', '.pfb', '.pdf', '.docx', '.xlsx', '.pptx', '.mp3', '.wav', '.ogg', '.mp4', '.webm',
]);
const officeTypes = new Set(['.docx', '.xlsx', '.pptx']);
const base64 = /^[A-Za-z0-9+/]*={0,2}$/u;

function decodePackage(bytes) {
  try { return JSON.parse(utf8.decode(bytes)); }
  catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    invalid('A component must be a UTF-8 JSON package.');
  }
}

async function readResources(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 512) {
    invalid('A component may contain between 1 and 512 resources.', 'files');
  }
  const files = new Map();
  const names = new Set();
  const officeBudget = { remaining: 64 * MIB };
  let size = 0;
  for (const [index, entry] of entries.entries()) {
    const field = 'files[' + index + ']';
    if (!jsonObject(entry) || Object.keys(entry).some(key => !fileKeys.has(key)) ||
        !validPackagePath(entry.path) || typeof entry.content !== 'string' ||
        (entry.encoding !== undefined && entry.encoding !== 'utf8' && entry.encoding !== 'base64')) {
      invalid('Each component resource must have a valid path and encoded content.', field);
    }
    const name = entry.path.toLowerCase();
    const extension = posix.extname(name);
    if (names.has(name) || name.startsWith('__omni') || !extensions.has(extension)) {
      invalid('The component contains a duplicate, reserved, or unsupported resource path.', field + '.path');
    }
    const encoding = entry.encoding ?? 'utf8';
    if (encoding === 'base64' && (entry.content.length % 4 !== 0 || !base64.test(entry.content))) {
      invalid('A resource marked base64 contains invalid data.', field + '.content');
    }
    size += Buffer.byteLength(entry.content, encoding);
    if (size > 32 * MIB) invalid('Decoded component resources must stay within 32 MiB.', 'files');
    const data = Buffer.from(entry.content, encoding);
    if (hasNativeExecutableHeader(data)) invalid('Component resources may not contain native executable content.', field + '.content');
    if (officeTypes.has(extension)) await verifyOffice(data, extension, officeBudget);
    files.set(entry.path, { path: entry.path, data, extension });
    names.add(name);
  }
  return { files, names };
}

export async function validateComponent(bytes, declaredVersion) {
  const pkg = decodePackage(bytes);
  if (!jsonObject(pkg) || pkg.sdkVersion !== 1 || Object.keys(pkg).some(key => !packageKeys.has(key))) {
    invalid('A component must be a portable Workbench SDK 1 package.');
  }
  validateManifest(pkg.manifest, declaredVersion);
  validatePolicies(pkg);
  validateComponentState(pkg);
  validateLinkPorts(pkg.linkPorts);
  const { files, names } = await readResources(pkg.files);
  const { entry, icon, id, displayName, description, version } = pkg.manifest;
  if (!entry.endsWith('.html') || !names.has(entry.toLowerCase())) {
    invalid('The component entry must be a packaged HTML file.', 'manifest.entry');
  }
  if (!names.has(icon.toLowerCase())) invalid('The component icon must be packaged.', 'manifest.icon');
  verifyStaticResources(files);
  return { nativeKey: id, title: displayName, description, version };
}
