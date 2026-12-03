import { crc32, deflateRawSync } from 'node:zlib';

export function componentFixture({ version = '1.0.0' } = {}) {
  return {
    sdkVersion: 1,
    manifest: {
      schemaVersion: 2,
      id: 'local.component.release-notes',
      version,
      publisher: 'Package fixture',
      displayName: 'Release notes',
      description: 'Shows the latest release.',
      icon: 'icon.svg',
      kind: 'widget',
      entry: 'index.html',
      runtime: 'sandboxed-frame',
      minSize: { columns: 2, rows: 2 },
      defaultSize: { columns: 4, rows: 3 },
      maxSize: { columns: 12, rows: 10 },
      multiInstance: true,
      permissions: [],
      agent: { snapshot: false, commands: [] },
    },
    stateSchema: {
      type: 'object',
      properties: { count: { type: 'integer', minimum: 0 } },
      required: ['count'],
      additionalProperties: false,
    },
    initialState: { count: 0 },
    dataCapabilities: [],
    files: [
      { path: 'index.html', content: '<!doctype html><img src="icon.svg"><script type="module" src="./view.mjs"></script>' },
      { path: 'icon.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
      { path: 'view.mjs', content: 'import { title } from "./title.mjs"; document.title = title;' },
      { path: 'title.mjs', content: 'export const title = "Release notes";' },
    ],
  };
}

export function zipFixture(entries) {
  const localRecords = [];
  const centralRecords = [];
  let offset = 0;
  let centralSize = 0;
  for (const entry of entries) {
    const path = Buffer.from(entry.path);
    const data = Buffer.from(entry.data ?? '');
    const compression = entry.deflate ? 8 : 0;
    const encoded = entry.deflate ? deflateRawSync(data) : data;
    const checksum = crc32(data);
    const flags = 0x800 | (entry.flags ?? 0);
    const mode = entry.mode ?? (entry.path.endsWith('/') ? 0o40755 : 0o100644);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(compression, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(encoded.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(path.length, 26);
    localRecords.push(local, path, encoded);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(compression, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(encoded.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(path.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralRecords.push(central, path);
    offset += local.length + path.length + encoded.length;
    centralSize += central.length + path.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localRecords, ...centralRecords, end]);
}

export function skillZipFixture({ name = 'weekly-review', description = 'Summarize weekly work.', prefix = '',
  additional = [], header = '', body = 'Use the [guide](references/guide.md) to summarize selected work.' } = {}) {
  return zipFixture([
    { path: prefix + 'SKILL.md', data: '---\nname: ' + name + '\ndescription: ' + description + '\n' + header + '---\n\n' + body },
    { path: prefix + 'references/guide.md', data: 'Write a short list of outcomes and follow-ups.', deflate: true },
    ...additional,
  ]);
}
