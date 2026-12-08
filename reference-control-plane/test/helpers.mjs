import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { digest } from '../../reference-runtime/src/index.mjs';

export const REPO_ROOT = resolve(import.meta.dirname, '../..');

export async function saveArtifact(root, relPath, value) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  await writeFile(full, bytes, 'utf8');
  return { path: relPath, sha256: digest(bytes) };
}
