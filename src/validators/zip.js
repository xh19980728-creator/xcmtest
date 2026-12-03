import { crc32 } from 'node:zlib';
import { SaxesParser } from 'saxes';
import yauzl from 'yauzl';
import { invalid, MIB, utf8 } from './common.js';

function verifyDirectoryRecord(bytes) {
  // Workbench accepts ordinary, single-disk ZIPs. Match the final record to EOF.
  const first = Math.max(0, bytes.length - 22 - 65_535);
  for (let start = bytes.length - 22; start >= first; start--) {
    if (bytes.readUInt32LE(start) !== 0x06054b50 || start + 22 + bytes.readUInt16LE(start + 20) !== bytes.length) continue;
    const count = bytes.readUInt16LE(start + 10);
    if (!count || count === 0xffff || bytes.readUInt32LE(start + 4) !== 0 ||
        bytes.readUInt16LE(start + 8) !== count ||
        bytes.readUInt32LE(start + 12) + bytes.readUInt32LE(start + 16) !== start) break;
    return bytes.readUInt32LE(start + 16);
  }
  invalid('The package must be a single, non-empty, standard ZIP archive.');
}

function openZip(bytes) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, zip) => {
      if (error) reject(error);
      else resolve(zip);
    });
  });
}

function validArchivePath(path) {
  const name = path.endsWith('/') ? path.slice(0, -1) : path;
  const parts = name.split('/');
  return name.length <= 1024 && parts.length <= 32 && !/[:\\\x00-\x1f]/u.test(name) &&
    parts.every(part => part && part !== '.' && part !== '..');
}

function openEntry(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error) reject(error);
      else resolve(stream);
    });
  });
}

async function readEntry(zip, entry, retain) {
  const stream = await openEntry(zip, entry);
  const retained = retain ? Buffer.alloc(entry.uncompressedSize) : undefined;
  let sum = 0;
  let position = 0;
  for await (const chunk of stream) {
    const next = position + chunk.length;
    if (next > entry.uncompressedSize) invalid('The ZIP contains an invalid entry size.');
    sum = crc32(chunk, sum);
    if (retained) chunk.copy(retained, position);
    position = next;
  }
  if (position !== entry.uncompressedSize || sum !== entry.crc32) {
    invalid('The ZIP contains an entry with an invalid size or checksum.');
  }
  return retained;
}

export async function inspectArchive(bytes, { maxFiles, maxBytes, keep = () => true, check, sharedBudget }) {
  try {
    return await inspectZip(bytes, { maxFiles, maxBytes, keep, check, sharedBudget });
  } catch (error) {
    if (error?.code === 'PACKAGE_INVALID') throw error;
    // All archive input is already in memory. Only parser and decompression errors
    // can originate here, apart from unexpected implementation failures.
    if (!(error instanceof Error) || error instanceof TypeError || error instanceof ReferenceError ||
        (error instanceof RangeError && error.code !== 'ERR_OUT_OF_RANGE')) throw error;
    invalid('The ZIP contains invalid or unsupported entries.');
  }
}

async function inspectZip(bytes, { maxFiles, maxBytes, keep, check, sharedBudget }) {
  const directoryStart = verifyDirectoryRecord(bytes);
  const zip = await openZip(bytes);
  try {
    // Allow explicit directory records within a bounded overhead.
    if (zip.entryCount > 1 + maxFiles * 9) invalid('The ZIP contains too many entries.');
    const seen = new Set();
    const directories = new Set();
    const filePaths = new Set();
    const files = new Map();
    let total = 0;
    await new Promise((resolve, reject) => {
      zip.on('error', reject);
      zip.once('end', resolve);
      zip.on('entry', entry => {
        accept(entry).then(() => {
          try { zip.readEntry(); } catch (error) { reject(error); }
        }, reject);
      });
      zip.readEntry();

      async function accept(entry) {
        const path = entry.fileName;
        const directory = path.endsWith('/');
        const lookup = path.toLowerCase();
        // Some creators omit Unix file type bits. Accept those and ordinary files/folders.
        const type = (entry.externalFileAttributes >>> 16) & 0xf000;
        if (!validArchivePath(path) || seen.has(lookup) || (entry.generalPurposeBitFlag & 1) ||
            ![0, directory ? 0x4000 : 0x8000].includes(type) ||
            ![0, 8].includes(entry.compressionMethod)) {
          invalid('The ZIP contains an unsafe, duplicate, or unsupported entry.');
        }
        const header = await zip.readLocalFileHeaderPromise(entry);
        if (!entry.fileNameRaw.equals(header.fileName) ||
            header.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
            header.compressionMethod !== entry.compressionMethod ||
            header.fileDataStart + entry.compressedSize > directoryStart ||
            (!(entry.generalPurposeBitFlag & 8) && (header.crc32 !== entry.crc32 ||
              header.compressedSize !== entry.compressedSize || header.uncompressedSize !== entry.uncompressedSize))) {
          invalid('The ZIP contains inconsistent local and central entry records.');
        }
        const bare = directory ? lookup.slice(0, -1) : lookup;
        if (filePaths.has(bare) || (!directory && directories.has(bare))) {
          invalid('A ZIP entry conflicts with a directory of the same name.');
        }
        const parts = bare.split('/');
        parts.pop();
        let parent = '';
        for (const part of parts) {
          parent = parent ? parent + '/' + part : part;
          if (filePaths.has(parent)) invalid('A ZIP entry is nested beneath another file.');
          directories.add(parent);
        }
        if (directory) directories.add(bare);
        else filePaths.add(bare);
        seen.add(lookup);
        if (directory) {
          if (entry.uncompressedSize !== 0) invalid('A ZIP directory record contains unexpected data.');
          return;
        }
        check?.(path);
        total += entry.uncompressedSize;
        if (sharedBudget) sharedBudget.remaining -= entry.uncompressedSize;
        if (files.size >= maxFiles || !Number.isSafeInteger(entry.uncompressedSize) ||
            total > maxBytes || (sharedBudget && sharedBudget.remaining < 0) ||
            entry.uncompressedSize > Math.max(MIB, entry.compressedSize * 500)) {
          invalid('The ZIP exceeds the supported decompressed size or file count.');
        }
        files.set(path, await readEntry(zip, entry, keep(path)));
      }
    });
    if (files.size === 0) invalid('The ZIP contains no files.');
    return files;
  } finally {
    zip.close();
  }
}

const officeRoot = {
  '.docx': 'word/document.xml',
  '.xlsx': 'xl/workbook.xml',
  '.pptx': 'ppt/presentation.xml',
};

export async function verifyOffice(bytes, extension, sharedBudget) {
  const index = '[Content_Types].xml';
  const files = await inspectArchive(bytes, {
    maxFiles: 10_000,
    maxBytes: 20 * MIB,
    sharedBudget,
    keep: path => path === index,
    check(path) {
      if (/vbaproject|activex|embeddings\/.+\.(?:exe|dll|bin)$/iu.test(path)) {
        invalid('Office resources may not contain macros or embedded executable content.');
      }
    },
  });
  if (!files.has(index) || !files.has(officeRoot[extension])) {
    invalid('The Office resource does not match its file extension.');
  }
  verifyContentTypes(files.get(index));
}

function verifyContentTypes(header) {
  const encoding = (header[0] === 0xff && header[1] === 0xfe) || header[1] === 0 ? 'utf-16le' :
    (header[0] === 0xfe && header[1] === 0xff) || header[0] === 0 ? 'utf-16be' : 'utf-8';
  let text;
  try {
    text = (encoding === 'utf-8' ? utf8 : new TextDecoder(encoding, { fatal: true })).decode(header);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    invalid('The Office content-type manifest has invalid text encoding.');
  }
  const parser = new SaxesParser({ xmlns: true });
  let first = true;
  parser.on('doctype', () => invalid('Office content-type manifests may not contain document type declarations.'));
  parser.on('error', () => invalid('The Office content-type manifest is invalid.'));
  parser.on('opentag', tag => {
    if (first && (tag.local !== 'Types' || tag.uri !== 'http://schemas.openxmlformats.org/package/2006/content-types')) {
      invalid('The Office content-type manifest is invalid.');
    }
    first = false;
    for (const { value } of Object.values(tag.attributes)) {
      if (/macroenabled|vbaproject/iu.test(value)) {
        invalid('Office resources may not contain macros or embedded executable content.');
      }
    }
  });
  parser.write(text).close();
}
