import { manifestHash } from '../chain/manifestBuilder.js';
import { toIsoMs } from '../lib/time.js';
import type { ChainHead, Manifest } from '../types/manifest.js';

/**
 * What every sink writes for the chain's own files, in one place so the bytes cannot drift
 * between sinks: an archive written to disk and one written to object storage must be
 * byte-identical for the same batch.
 */

/** A manifest file name inside `_chain/`: `<8-digit seq>.manifest.json`. */
export const MANIFEST_FILE_RE = /^\d{8}\.manifest\.json$/;

export function serializeManifest(m: Manifest): Buffer {
  return Buffer.from(JSON.stringify(m, null, 2) + '\n', 'utf8');
}

/** The head pointer for a just-written manifest, and its serialised bytes. */
export function buildHead(m: Manifest): { head: ChainHead; bytes: Buffer } {
  const head: ChainHead = {
    seq: m.seq,
    manifest_hash: manifestHash(m),
    updated_at: toIsoMs(new Date()),
  };
  return { head, bytes: Buffer.from(JSON.stringify(head, null, 2) + '\n', 'utf8') };
}

export function seqClaimedError(seq: number, orgId: string): Error {
  return new Error(
    `Manifest sequence ${seq} already exists for org ${orgId}. ` +
      'Another run may have claimed it; re-read head and retry.',
  );
}
