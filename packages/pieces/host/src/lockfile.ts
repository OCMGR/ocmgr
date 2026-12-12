import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { builtinCatalogueDir, PieceLockfile } from '@ocmgr/connector-catalogue';
import { z } from 'zod';
import type { PieceMapping } from './catalogue.js';

const LockPackage = z
  .object({
    version: z.string().optional(),
    resolved: z.string().optional(),
    integrity: z.string().optional(),
    link: z.boolean().optional(),
    dependencies: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();
const ReviewedLock = z
  .object({ lockfileVersion: z.literal(3), packages: z.record(z.string(), LockPackage) })
  .passthrough();
export function pieceInstallManifest(mapping: PieceMapping) {
  return {
    private: true,
    name: 'ocmgr-piece-install',
    version: '1.0.0',
    dependencies: { [mapping.piece.name]: mapping.piece.version },
  };
}
export function validateReviewedLock(value: unknown, mapping: PieceMapping): void {
  const lock = ReviewedLock.parse(value);
  const root = lock.packages[''];
  const pin = lock.packages[`node_modules/${mapping.piece.name}`];
  if (
    !root ||
    JSON.stringify(root.dependencies) !==
      JSON.stringify(pieceInstallManifest(mapping).dependencies) ||
    pin?.version !== mapping.piece.version ||
    pin?.integrity !== mapping.piece.integrity
  )
    throw new Error('Reviewed piece lockfile does not match the catalogue pin');
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === '') continue;
    const url = entry.resolved ? new URL(entry.resolved) : undefined;
    if (
      !path.startsWith('node_modules/') ||
      path.split('/').includes('..') ||
      entry.link ||
      !entry.version ||
      !/^sha(256|384|512)-[A-Za-z0-9+/]+=*$/.test(entry.integrity ?? '') ||
      url?.protocol !== 'https:' ||
      url.username ||
      url.password
    )
      throw new Error('Reviewed piece lockfile requires integrity-pinned HTTPS packages');
  }
}
export async function reviewedPieceLock(mapping: PieceMapping): Promise<string | undefined> {
  let text: string | undefined;
  if (mapping.piece.lockfile) {
    const path = PieceLockfile.parse(mapping.piece.lockfile);
    try {
      text = await readFile(join(builtinCatalogueDir(), path), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (text !== undefined) {
    validateReviewedLock(JSON.parse(text), mapping);
    return text;
  }
  // TODO(owner): generate and review catalogue locks on a network-enabled host before publishing an image.
  if (process.env.OCMGR_PIECES_UNLOCKED !== '1')
    throw new Error(
      'Reviewed piece lockfile missing; generate it with node scripts/pieces-lock.mjs and review it before install',
    );
  process.stderr.write(
    `WARNING: OCMGR_PIECES_UNLOCKED=1: installing ${mapping.piece.name}@${mapping.piece.version} without a reviewed dependency lockfile\n`,
  );
  return undefined;
}
