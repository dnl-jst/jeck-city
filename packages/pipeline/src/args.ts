import { resolve } from 'node:path';

/** The pipeline's command line (`npm run pipeline -- …`). */
export const PIPELINE_USAGE = 'usage: npm run pipeline -- [--out <dir>] [--bucket] [--list-shops]';

/** `bucket`: build into the bucket (S3_* variables; only the server's files stay in `outDir`; see build/bucket.ts). */
export type PipelineArgs = { outDir: string; listShops: boolean; bucket: boolean };

/** Thrown for a command line the pipeline does not understand (main exits with code 2). */
export class UsageError extends Error {}

/**
 * The pipeline's arguments: `--out <dir>` (the world folder to write; default `defaultOut`), `--bucket`, `--list-shops`. Anything
 * else is refused (also the former `--transit-only`): a typo must not start a full build into the default folder.
 */
export function parsePipelineArgs(args: string[], defaultOut: string): PipelineArgs {
  const bad = (why: string) => new UsageError(`pipeline: ${why}\n${PIPELINE_USAGE}`);
  const out: PipelineArgs = { outDir: defaultOut, listShops: false, bucket: false };
  let outSeen = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--list-shops') out.listShops = true;
    else if (a === '--bucket') {
      if (out.bucket) throw bad('--bucket given twice');
      out.bucket = true;
    }
    else if (a === '--out') {
      const dir = args[++i];
      if (!dir || dir.startsWith('--')) throw bad('--out needs a folder');
      if (outSeen) throw bad('--out given twice');
      outSeen = true;
      out.outDir = dir;
    } else throw bad(`unknown argument ${a}`);
  }
  return out;
}

/** Where a run's files go: the folder alone, the bucket of the S3_* variables, or (dev only) a folder posing as the bucket. */
export type RunMode = { store: 'none' } | { store: 's3' } | { store: 'folder'; dir: string };

/**
 * The run mode of `args` under the environment `env`, refusing the combinations that could reach a real world with a
 * measuring hook in it:
 * - `NN_PIPELINE_FAKE_BUCKET=<dir>` (dev only: with --bucket, a folder store in `<dir>` stands in for the bucket, see
 *   publish/folderstore.ts) needs --bucket and an --out other than the default, and is refused while any S3_*
 *   variable is set (a CI run must never publish into a folder instead of the bucket);
 * - `NN_PIPELINE_NUDGE_LAMP` (moves one lamp, for measuring incremental builds) is refused for the default folder and
 *   for the real bucket.
 */
export function checkRunMode(args: PipelineArgs, env: Record<string, string | undefined>, defaultOut: string): RunMode {
  const bad = (why: string) => new UsageError(`pipeline: ${why}\n${PIPELINE_USAGE}`);
  const intoDefault = resolve(args.outDir) === resolve(defaultOut);
  const fake = env.NN_PIPELINE_FAKE_BUCKET;
  let mode: RunMode = args.bucket ? { store: 's3' } : { store: 'none' };
  if (fake) {
    if (!args.bucket) throw bad('NN_PIPELINE_FAKE_BUCKET is set without --bucket');
    const s3 = Object.keys(env).filter((k) => k.startsWith('S3_')).sort();
    if (s3.length) throw bad(`NN_PIPELINE_FAKE_BUCKET is for development only, refused while ${s3.join(', ')} is set`);
    if (intoDefault) throw bad(`NN_PIPELINE_FAKE_BUCKET needs an --out other than ${defaultOut}`);
    mode = { store: 'folder', dir: fake };
  }
  if (env.NN_PIPELINE_NUDGE_LAMP) {
    if (intoDefault) throw bad(`NN_PIPELINE_NUDGE_LAMP (a measuring hook) needs an --out other than ${defaultOut}`);
    if (mode.store === 's3') throw bad('NN_PIPELINE_NUDGE_LAMP (a measuring hook) is refused with the real bucket');
  }
  return mode;
}
