import { open } from 'node:fs/promises';
import { problem } from './errors.js';
import { validateComponent } from './validators/component.js';
import { validateSkill } from './validators/skill.js';

export const PACKAGE_LIMITS = Object.freeze({
  component: 64 * 1024 * 1024,
  skill: 21 * 1024 * 1024,
});

export async function validatePackage(kind, path, declaredVersion) {
  if (!Object.hasOwn(PACKAGE_LIMITS, kind)) {
    throw problem(422, 'PACKAGE_INVALID', 'The package kind is not supported.', 'kind');
  }

  const limit = PACKAGE_LIMITS[kind];
  const handle = await open(path, 'r');
  let bytes;
  try {
    const { size } = await handle.stat();
    if (size < 1 || size > limit) {
      throw problem(422, 'PACKAGE_INVALID', 'The package size is outside the supported range.', 'file');
    }
    bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (bytesRead === 0) throw new Error('Package file was truncated while reading');
      offset += bytesRead;
    }
    const tail = Buffer.alloc(1);
    if ((await handle.read(tail, 0, 1, size)).bytesRead !== 0) {
      throw new Error('Package file grew while reading');
    }
  } finally {
    await handle.close();
  }

  return kind === 'component'
    ? validateComponent(bytes, declaredVersion)
    : validateSkill(bytes, declaredVersion);
}
