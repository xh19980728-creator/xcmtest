import { extname } from 'node:path';
import { parseDocument } from 'yaml';
import { hasNativeExecutableHeader, invalid, jsonObject, MIB, utf8, validVersion } from './common.js';
import { inspectArchive, verifyOffice } from './zip.js';

const resourceFolders = new Set(['references', 'scripts', 'assets']);
const textTypes = new Set([
  '.md', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.xml', '.html', '.css',
  '.js', '.mjs', '.cjs', '.ts', '.py', '.ps1', '.sh', '.sql', '.svg',
]);
const signatures = new Map([
  ['.png', bytes => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))],
  ['.jpg', bytes => bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255],
  ['.jpeg', bytes => bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255],
  ['.gif', bytes => /^GIF8[79]a/u.test(bytes.toString('ascii', 0, 6))],
  ['.webp', bytes => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'],
  ['.pdf', bytes => bytes.toString('ascii', 0, 5) === '%PDF-'],
]);
const officeTypes = new Set(['.docx', '.xlsx', '.pptx']);
const frontmatterKeys = new Set([
  'name', 'description', 'whenToUse', 'metadata', 'disable-model-invocation', 'user-invocable',
]);

function validSkillPath(path) {
  const parts = path.split('/');
  return path.length <= 240 && path.normalize('NFC') === path && parts.length <= 8 &&
    (path === 'SKILL.md' || resourceFolders.has(parts[0])) &&
    parts.every(part => !/[. ]$/u.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part));
}

function findSkillFiles(archive) {
  let prefix = '';
  if (!archive.has('SKILL.md')) {
    const definitions = [...archive.keys()].filter(path => /^[^/]+\/SKILL\.md$/u.test(path));
    if (definitions.length !== 1) invalid('A Skill ZIP must contain one root SKILL.md.');
    prefix = definitions[0].slice(0, -'SKILL.md'.length);
  }
  const files = new Map();
  for (const [path, data] of archive) {
    if (!path.startsWith(prefix)) invalid('All resources must be in the same Skill folder.');
    const resource = path.slice(prefix.length);
    if (!validSkillPath(resource)) invalid('The Skill contains an invalid resource path.');
    files.set(resource, data);
  }
  return files;
}

function decodeText(data) {
  try { return utf8.decode(data); }
  catch { invalid('A Skill text resource is not valid UTF-8.'); }
}

function parseSkillMetadata(markdown) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u.exec(markdown);
  if (!header || !header[2].trim()) invalid('SKILL.md requires a YAML header and instructions.');
  let meta;
  try {
    const yaml = parseDocument(header[1], { uniqueKeys: true });
    if (yaml.errors.length > 0) invalid('SKILL.md has an invalid YAML header.');
    meta = yaml.toJS({ maxAliasCount: 0 });
  } catch (error) {
    if (error?.code === 'PACKAGE_INVALID') throw error;
    invalid('SKILL.md has an invalid YAML header.');
  }
  if (!jsonObject(meta) || Object.keys(meta).some(key => !frontmatterKeys.has(key)) ||
      typeof meta.name !== 'string' || meta.name.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(meta.name) ||
      typeof meta.description !== 'string' || !meta.description.trim() || [...meta.description].length > 200) {
    invalid('SKILL.md requires a kebab-case name, a short description, and supported metadata.');
  }
  if ((meta.whenToUse !== undefined && (typeof meta.whenToUse !== 'string' || meta.whenToUse.length > 500)) ||
      ['disable-model-invocation', 'user-invocable'].some(key => meta[key] !== undefined && typeof meta[key] !== 'boolean')) {
    invalid('SKILL.md contains invalid invocation metadata.');
  }
  return meta;
}

export async function validateSkill(bytes, version) {
  if (!validVersion(version)) invalid('A supported Skill version is required.', 'version');
  const files = findSkillFiles(await inspectArchive(bytes, { maxFiles: 100, maxBytes: 20 * MIB }));
  const instructions = files.get('SKILL.md');
  if (instructions.length > 32 * 1024) invalid('SKILL.md exceeds 32 KiB.');
  const markdown = decodeText(instructions);
  const { name, description } = parseSkillMetadata(markdown);

  // Bound aggregate work across nested Office resources as well as each archive.
  const officeBudget = { remaining: 64 * MIB };
  for (const [path, data] of files) {
    const extension = extname(path).toLowerCase();
    if ((data[0] === 77 && data[1] === 90) || hasNativeExecutableHeader(data)) {
      invalid('Skill resources may not contain native executable content.');
    }
    if (textTypes.has(extension)) {
      if (path !== 'SKILL.md') decodeText(data);
    } else if (signatures.has(extension)) {
      if (!signatures.get(extension)(data)) invalid('A Skill resource does not match its file type.');
    } else if (officeTypes.has(extension)) {
      await verifyOffice(data, extension, officeBudget);
    } else {
      invalid('The Skill contains an unsupported resource type.');
    }
  }
  const references = /(?:\]\(|\x60)((?:references|scripts|assets)\/[^\s)\x60#]+)(?:#[^)]*)?[)\x60]/gu;
  for (const match of markdown.matchAll(references)) {
    if (!files.has(match[1])) invalid('SKILL.md references a resource missing from the package.');
  }
  return { nativeKey: name, title: name, description: description.trim(), version };
}
