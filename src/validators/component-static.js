import { posix } from 'node:path';
import { parse as parseJavaScript } from 'acorn';
import { parse as parseHtml } from 'parse5';
import { invalid } from './common.js';

const staticAttributes = {
  link: ['href'], img: ['src'], source: ['src'], iframe: ['src'], audio: ['src'], video: ['src', 'poster'],
  track: ['src'],
};
const scriptTypes = new Set(['', 'module', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript']);
const moduleNodes = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression']);
const mediaTags = new Set(['audio', 'video', 'source']);
const blobTags = new Set(['iframe', 'img', ...mediaTags]);

function verifyReference(paths, resource, input, media = false) {
  const specifier = input.trim();
  if (!specifier || specifier.startsWith('#') || /^data:(?:font|image)\//iu.test(specifier) ||
      (media && /^data:(?:audio|video)\//iu.test(specifier))) return;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(specifier) || specifier.includes('\\')) {
    invalid('A component resource points outside the package.');
  }
  let subpath;
  try { subpath = decodeURIComponent(specifier.split(/[?#]/u, 1)[0]); }
  catch { invalid('A component resource contains an invalid relative URL.'); }
  const path = posix.join(posix.dirname(resource), subpath);
  if (subpath.startsWith('/') || !paths.has(path)) invalid('A linked component resource is missing from the package.');
  return path;
}

function verifyStylesheet(file, reference) {
  const body = file.data.toString('utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
  const imports = /url\(\s*['"]?([^'"\s)]+)['"]?\s*\)|@import\s+['"]([^'"]+)['"]/giu;
  for (const match of body.matchAll(imports)) reference(file.path, match[1] ?? match[2]);
}

function readProgram(source, mode) {
  for (const sourceType of mode ? [mode] : ['script', 'module']) {
    try { return parseJavaScript(source, { ecmaVersion: 'latest', sourceType }); }
    catch (error) {
      if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
    }
  }
  invalid('The package contains JavaScript that cannot be parsed.');
}

function hasBareImports(program, path, reference) {
  const pending = [program];
  let seenBareImport = false;
  while (pending.length > 0) {
    const node = pending.pop();
    if (moduleNodes.has(node.type) && node.source) {
      const source = node.source;
      const text = source.type === 'Literal' ? source.value :
        source.type === 'TemplateLiteral' && source.expressions.length === 0 ? source.quasis[0]?.value.cooked : undefined;
      if (typeof text === 'string') {
        if (/^(?:\.{1,2}\/|\/|[a-z][a-z0-9+.-]*:)/iu.test(text)) reference(path, text);
        else if (node.type !== 'ImportExpression') seenBareImport = true;
      }
    }
    for (const child of Object.values(node)) {
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return seenBareImport;
}

export function verifyStaticResources(files) {
  const reference = (from, to, media) => verifyReference(files, from, to, media);
  const parsedScripts = new Map();
  let hasImportMap = false;
  let needsImportMap = false;

  function verifyScript(path, source, mode) {
    const parsedModes = parsedScripts.get(path) ?? new Set();
    if (parsedModes.has(mode)) return;
    needsImportMap = hasBareImports(readProgram(source, mode), path, reference) || needsImportMap;
    parsedModes.add(mode);
    parsedScripts.set(path, parsedModes);
  }

  for (const file of files.values()) {
    if (file.extension === '.css') verifyStylesheet(file, reference);
    if (file.extension === '.js' || file.extension === '.mjs') {
      verifyScript(file.path, file.data.toString('utf8'), file.path.endsWith('.mjs') ? 'module' : undefined);
    }
    if (file.extension !== '.html') continue;

    const tree = parseHtml(file.data.toString('utf8'));
    const pending = [tree];
    let inline = 0;
    while (pending.length > 0) {
      const node = pending.pop();
      if (node.childNodes) for (const child of node.childNodes) pending.push(child);
      if (node.content) pending.push(node.content);
      if (!node.tagName) continue;

      const tag = node.tagName;
      const attributes = new Map(node.attrs.map(({ name, value }) => [name, value.trim()]));
      if (Object.hasOwn(staticAttributes, tag)) for (const name of staticAttributes[tag]) {
        const value = attributes.get(name);
        if (value === undefined || (tag === 'iframe' && /^about:blank(?:[#?]|$)/iu.test(value)) ||
            (blobTags.has(tag) && /^blob:/iu.test(value))) continue;
        reference(file.path, value, name === 'src' && mediaTags.has(tag));
      }
      if (tag !== 'script') continue;

      const type = (attributes.get('type') ?? '').toLowerCase();
      const source = attributes.get('src');
      if (type === 'importmap' && !source) hasImportMap = true;
      const target = source && reference(file.path, source);
      if (!scriptTypes.has(type)) continue;
      const mode = type === 'module' ? 'module' : 'script';
      if (!source) {
        const code = node.childNodes.map(child => child.value ?? '').join('');
        verifyScript(file.path + '#script-' + ++inline, code, mode);
      } else if (target && ['.js', '.mjs', '.html'].includes(files.get(target).extension)) {
        verifyScript(target, files.get(target).data.toString('utf8'), mode);
      }
    }
  }
  if (needsImportMap && !hasImportMap) invalid('A bare module import requires a bundled resource or import map.');
}
