import { resolve } from 'node:path';
import { createS3ObjectStore, isS3Uri, parseS3Uri, resolveS3Endpoint } from '@cclabsnz/sf-core/storage';
import type { ObjectStore } from '@cclabsnz/sf-core/storage';
import { GitSink, type GitSinkOptions } from './git.js';
import { LocalSink } from './local.js';
import { S3Sink } from './s3.js';
import type { Sink, SinkId } from '../types/sink.js';

/** Tier 0 default: no configuration, archive beside the working directory (SPEC.md §9.1). */
export const DEFAULT_ARCHIVE = './sf-evidence-archive';

const IMPLEMENTED: SinkId[] = ['local', 'git', 's3'];

export interface SinkResolveOptions {
  /** git only: sign each manifest commit with the operator's key. We never hold a key. */
  sign?: boolean;
  /** git only: `verify --anchor git` fails on any unsigned manifest commit. */
  requireSigned?: boolean;
}

/** Test seams for the s3 sink only; production callers pass nothing. */
export interface SinkResolveDeps {
  /** Environment the s3 endpoint is resolved from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Replaces the AWS-backed object store, so tests never load the SDK or touch a network. */
  store?: ObjectStore;
}

function needsS3(id: string): Error {
  return new Error(`--archive s3://… needs --sink s3. The '${id}' sink writes to a local directory.`);
}

export function resolveSink(
  id: string,
  root: string,
  opts: SinkResolveOptions = {},
  deps: SinkResolveDeps = {},
): Sink {
  const gitOptions: GitSinkOptions = { sign: opts.sign, requireSigned: opts.requireSigned };
  switch (id) {
    case 'local':
      if (isS3Uri(root)) throw needsS3(id);
      return new LocalSink(root);
    case 'git':
      if (isS3Uri(root)) throw needsS3(id);
      return new GitSink(root, gitOptions);
    case 's3': {
      if (!isS3Uri(root)) {
        throw new Error(`The s3 sink needs --archive s3://<bucket>/<prefix>, got '${root}'.`);
      }
      const location = parseS3Uri(root);
      // Resolved here, not on first use, so a missing region or endpoint fails before any work.
      const endpoint = resolveS3Endpoint(deps.env ?? process.env);
      // The factory defers loading the AWS SDK to first use, which keeps this function synchronous.
      return new S3Sink(location, endpoint, deps.store ?? (() => createS3ObjectStore(location.bucket, endpoint)));
    }
    default:
      throw new Error(
        `Sink '${id}' is not available in this release. Available: ${IMPLEMENTED.join(', ')}.`,
      );
  }
}

/**
 * Resolve a comma-separated `--sink` list, rejecting two canonical sinks that would write to
 * the same archive root.
 *
 * `--sink local,git` against one root is not a redundant mirror, it is two writers claiming
 * the same chain: the first `putBatch` writes records, manifest and head, and the second
 * fails on the manifest's exclusive publish with "Manifest sequence 1 already exists" — a
 * concurrency message for a configuration error, raised after a partial write. It is
 * rejected up front, before anything is written, and named for what it actually is.
 *
 * The check is on the resolved filesystem root, not the sink id, so `--archive ./a` twice by
 * different relative spellings is still caught. Non-canonical sinks (a SIEM mirror) are
 * exempt: they cannot hold the chain, so two of them cannot collide over it.
 *
 * There is no flag combination that fixes this within one invocation — `--archive` takes a
 * single root and applies it to every sink in `--sink` — so the remedy the error names is
 * two runs, not two flags.
 */
export function resolveSinks(
  ids: readonly string[],
  root: string,
  opts: SinkResolveOptions = {},
  deps: SinkResolveDeps = {},
): Sink[] {
  const sinks = ids.map((id) => resolveSink(id.trim(), root, opts, deps));
  const claimed = new Map<string, Sink>();

  for (const sink of sinks) {
    if (!sink.capabilities.canonical) continue;
    // An s3:// URI is a string key, not a path: path.resolve would mangle it against the cwd.
    const described = sink.describe().location;
    const location = isS3Uri(described) ? described : resolve(described);
    const other = claimed.get(location);
    if (other) {
      throw new Error(
        `Sinks '${other.id}' and '${sink.id}' both resolve to the same archive root ` +
          `(${location}). Two canonical sinks cannot share one chain — each would claim the ` +
          'same manifest sequence. --archive takes one root and applies it to every sink, so ' +
          'there is no single command that writes these two sinks to separate roots: run ' +
          'collect once per sink, each with its own --archive, or pick one sink. ' +
          `(The 'git' sink already writes every file the 'local' sink does; it adds a commit ` +
          'on top, so it is not a second copy.)',
      );
    }
    claimed.set(location, sink);
  }

  return sinks;
}
