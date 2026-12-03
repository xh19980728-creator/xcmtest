import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PACKAGE_LIMITS, validatePackage } from '../src/validators.js';
import { componentFixture, skillZipFixture, zipFixture } from './support/package-fixtures.js';

async function validateUpload(kind, data, version = kind === 'skill' ? '1.0.0' : undefined) {
  const temp = await mkdtemp(join(tmpdir(), 'workshop-validator-'));
  try {
    const path = join(temp, 'upload');
    await writeFile(path, Buffer.isBuffer(data) ? data : JSON.stringify(data));
    return await validatePackage(kind, path, version);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function packageProblem(error) {
  return error.status === 422 && error.code === 'PACKAGE_INVALID';
}

const openXmlNamespace = 'http://schemas.openxmlformats.org/package/2006/content-types';
const contentTypes = contentType => `<Types xmlns="${openXmlNamespace}"><Override PartName="/word/document.xml" ContentType="${contentType}"/></Types>`;
function officeFixture(contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml') {
  return zipFixture([
    { path: '[Content_Types].xml', data: contentTypes(contentType) },
    { path: 'word/document.xml', data: '<document/>' },
  ]);
}

test('reads portable component metadata and validates optional policies without executing scripts', async () => {
  const pkg = componentFixture();
  pkg.files.push({ path: 'safe-to-read.mjs', content: 'throw new Error("A validator must never evaluate this script.");' });
  pkg.files.push({ path: 'assets/document.docx', content: officeFixture().toString('base64'), encoding: 'base64' });
  pkg.capabilities = [{ name: 'files.read', scopes: ['example'] }];
  pkg.networkPolicy = { streamTotalTimeoutMs: null, streamIdleTimeoutMs: 20_000 };
  pkg.runtimePolicy = { workerQueueTimeoutMs: 120_000 };
  pkg.resourcePolicy = { storageBytes: 64 * 1024 * 1024, longStream: true };
  pkg.backgroundPolicy = { minIntervalMs: 10_000 };
  pkg.linkPorts = { outputs: [{ id: 'count', label: 'Count', schema: { type: 'integer' } }] };
  assert.deepEqual(await validateUpload('component', pkg), {
    nativeKey: 'local.component.release-notes',
    title: 'Release notes',
    description: 'Shows the latest release.',
    version: '1.0.0',
  });
  assert.equal(PACKAGE_LIMITS.component, 64 * 1024 * 1024);
});

test('replies with safe component field errors for invalid data, paths and manifests', async () => {
  const cases = [
    [pkg => { pkg.manifest.runtime = 'system-view'; }, 'manifest'],
    [pkg => { pkg.manifest.permissions = ['network']; }, 'manifest.permissions'],
    [pkg => { pkg.manifest.agent.snapshot = true; }, 'manifest.agent'],
    [pkg => { pkg.manifest.id += '-'; }, 'manifest.id'],
    [pkg => { pkg.initialState.count = -1; }, 'initialState'],
    [pkg => { pkg.linkPorts = { outputs: [{ id: 'bad id', label: 'Bad ID', schema: { type: 'integer' } }] }; }, 'linkPorts.outputs'],
    [pkg => { pkg.runtimePolicy = { workerQueueTimeoutMs: 120_001 }; }, 'runtimePolicy'],
    [pkg => { pkg.files[1].path = 'ICON.SVG'; pkg.files.push({ path: 'icon.svg', content: '<svg/>' }); }, 'files[4].path'],
    [pkg => { pkg.files[1].path = '../icon.svg'; }, 'files[1]'],
    [pkg => { pkg.files[1].encoding = 'base64'; pkg.files[1].content = './//'; }, 'files[1].content'],
  ];
  for (const [modify, field] of cases) {
    const pkg = componentFixture();
    modify(pkg);
    await assert.rejects(validateUpload('component', pkg), error => packageProblem(error) && error.field === field, field);
  }
  await assert.rejects(validateUpload('component', componentFixture(), '2.0.0'),
    error => packageProblem(error) && error.field === 'version');
});

test('checks component static references and syntax without leaking the submitted content', async () => {
  const cases = [
    pkg => { pkg.files[0].content = '<img src="https://no.example/SECRET"><script src="./view.mjs"></script>'; },
    pkg => { pkg.files[0].content = '<img src="unknown-SECRET.png">'; },
    pkg => { pkg.files[2].content = 'import "SECRET";'; },
    pkg => { pkg.files[2].content = 'const SECRET = '; },
    pkg => { pkg.files.push({ path: 'page.css', content: 'main { background: url(assets/SECRET.png); }' }); },
    pkg => { pkg.files.push({ path: 'invalid.pdf', content: Buffer.from([0x7f, 0x45, 0x4c, 0x46]).toString('base64'), encoding: 'base64' }); },
    pkg => { pkg.files.push({ path: 'document.docx', content: officeFixture('application/vnd.ms-word.document.macro&#x45;nabled.main+xml').toString('base64'), encoding: 'base64' }); },
  ];
  for (const modify of cases) {
    const pkg = componentFixture();
    modify(pkg);
    await assert.rejects(validateUpload('component', pkg), error => packageProblem(error) && !error.detail.includes('SECRET'));
  }
});

test('reads a complete Skill independently of file name or a local Skill version UUID', async () => {
  const zip = skillZipFixture({
    prefix: 'skill-export/',
    description: '总结本周工作。',
    header: 'disable-model-invocation: true\n',
    additional: [
      { path: 'skill-export/', data: '' },
      { path: 'skill-export/scripts/', data: '' },
      { path: 'skill-export/scripts/summary.js', data: 'throw new Error("Do not execute");' },
      { path: 'skill-export/assets/文档.docx', data: officeFixture() },
    ],
  });
  assert.deepEqual(await validateUpload('skill', zip, '2.0.1-beta.2'), {
    nativeKey: 'weekly-review',
    title: 'weekly-review',
    description: '总结本周工作。',
    version: '2.0.1-beta.2',
  });
  assert.equal(PACKAGE_LIMITS.skill, 21 * 1024 * 1024);
});

test('rejects unsupported Skill entries, unsafe ZIP layouts and invalid YAML or resource references', async () => {
  const tooMany = Array.from({ length: 99 }, (_, i) => ({ path: 'assets/' + i + '.txt', data: 'a' }));
  const invalidPackages = [
    skillZipFixture({ name: 'Wrong Name' }),
    skillZipFixture({ header: 'name: duplicate\n' }),
    skillZipFixture({ header: 'metadata: &value { self: *value }\n' }),
    skillZipFixture({ description: 'a'.repeat(201) }),
    skillZipFixture({ body: 'a'.repeat(32 * 1024) }),
    skillZipFixture({ body: 'Read [missing](references/missing.md).' }),
    skillZipFixture({ additional: [{ path: 'assets/../outside.txt', data: 'test' }] }),
    skillZipFixture({ additional: [{ path: 'assets/link.txt', data: 'notes.txt', mode: 0o120777 }] }),
    skillZipFixture({ additional: [{ path: 'REFERENCES/GUIDE.MD', data: 'test' }] }),
    skillZipFixture({ additional: [{ path: 'assets/a.txt', data: 'a' }, { path: 'assets/a.txt/nested.txt', data: 'b' }] }),
    skillZipFixture({ additional: [{ path: 'assets/wrong.png', data: 'test' }] }),
    skillZipFixture({ additional: [{ path: 'scripts/native.js', data: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) }] }),
    skillZipFixture({ additional: [{ path: 'assets/macro.docx', data: officeFixture('application/vnd.ms-word.document.macroEnabled.main+xml') }] }),
    skillZipFixture({ additional: [{ path: 'assets/encrypted.txt', data: 'test', flags: 1 }] }),
    skillZipFixture({ additional: [{ path: 'assets/compression.txt', data: Buffer.alloc(2 * 1024 * 1024), deflate: true }] }),
    skillZipFixture({ additional: tooMany }),
    Buffer.from('not a zip'),
  ];
  const tampered = skillZipFixture();
  tampered[30 + Buffer.byteLength('SKILL.md') + 1] ^= 0xff;
  invalidPackages.push(tampered);
  const mismatchedNames = skillZipFixture();
  mismatchedNames[30] = 0x58; // Change only the name in the local ZIP header.
  invalidPackages.push(mismatchedNames);
  for (const zip of invalidPackages) {
    await assert.rejects(validateUpload('skill', zip), packageProblem);
  }
  await assert.rejects(validateUpload('skill', skillZipFixture(), 'next'),
    error => packageProblem(error) && error.field === 'version');
});

test('does not classify missing upload storage as invalid customer content', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'workshop-validator-'));
  try {
    await assert.rejects(validatePackage('skill', join(temp, 'missing'), '1.0.0'),
      error => error.code === 'ENOENT' && error.status !== 422);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
