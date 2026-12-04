import { expect, it } from 'vitest';
import { checkRunMode, parsePipelineArgs, PIPELINE_USAGE } from './args';

const DEFAULT = 'apps/client/public/world';

it('parsePipelineArgs: no arguments → the default folder, a full run', () => {
  expect(parsePipelineArgs([], DEFAULT)).toEqual({ outDir: DEFAULT, listShops: false, bucket: false });
});

it('parsePipelineArgs reads --out <dir> and --list-shops in any order', () => {
  expect(parsePipelineArgs(['--out', 'data/reference/run-x'], DEFAULT)).toEqual({ outDir: 'data/reference/run-x', listShops: false, bucket: false });
  expect(parsePipelineArgs(['--list-shops', '--out', 'w'], DEFAULT)).toEqual({ outDir: 'w', listShops: true, bucket: false });
});

it('parsePipelineArgs rejects unknown arguments, --out=dir, a missing or repeated --out folder, with the usage line', () => {
  // (--transit-only is gone: the Stadtbahn's collision lives in the sim tiles, rebuilt by a full run only)
  for (const args of [['--outdir', 'x'], ['--out=x'], ['--transit'], ['--transit-only'], ['stray'], ['--out'], ['--out', '--list-shops'], ['--out', 'a', '--out', 'b']]) {
    expect(() => parsePipelineArgs(args, DEFAULT), args.join(' ')).toThrow(PIPELINE_USAGE);
  }
  expect(() => parsePipelineArgs(['--out=x'], DEFAULT)).toThrow(/--out=x/);
});

it('parsePipelineArgs reads --bucket (once)', () => {
  expect(parsePipelineArgs(['--bucket'], DEFAULT)).toEqual({ outDir: DEFAULT, listShops: false, bucket: true });
  expect(parsePipelineArgs(['--out', 'w', '--bucket'], DEFAULT)).toEqual({ outDir: 'w', listShops: false, bucket: true });
  for (const args of [['--bucket', '--bucket'], ['--bucket=x'], ['--buckets']]) expect(() => parsePipelineArgs(args, DEFAULT), args.join(' ')).toThrow(PIPELINE_USAGE);
});

it('checkRunMode: the bucket of S3_*, or the dev-only folder store (never next to S3_* variables)', () => {
  const args = (a: string[]) => parsePipelineArgs(a, DEFAULT);
  expect(checkRunMode(args([]), {}, DEFAULT)).toEqual({ store: 'none' });
  expect(checkRunMode(args(['--bucket']), { S3_BUCKET: 'b' }, DEFAULT)).toEqual({ store: 's3' });
  expect(checkRunMode(args(['--bucket', '--out', 'w']), { NN_PIPELINE_FAKE_BUCKET: '/tmp/fake' }, DEFAULT)).toEqual({ store: 'folder', dir: '/tmp/fake' });
  // the fake bucket: only with --bucket, never with S3_* set (a CI run must never publish into a folder), never into the default folder
  expect(() => checkRunMode(args([]), { NN_PIPELINE_FAKE_BUCKET: '/tmp/fake' }, DEFAULT)).toThrow(/NN_PIPELINE_FAKE_BUCKET.*--bucket/);
  expect(() => checkRunMode(args(['--bucket', '--out', 'w']), { NN_PIPELINE_FAKE_BUCKET: '/tmp/fake', S3_ENDPOINT: 'x' }, DEFAULT)).toThrow(/S3_ENDPOINT/);
  expect(() => checkRunMode(args(['--bucket']), { NN_PIPELINE_FAKE_BUCKET: '/tmp/fake' }, DEFAULT)).toThrow(/--out/);
});

it('checkRunMode: the lamp nudge (a measuring hook) never reaches the default folder or the real bucket', () => {
  const args = (a: string[]) => parsePipelineArgs(a, DEFAULT);
  const nudge = { NN_PIPELINE_NUDGE_LAMP: '1,2,0.5,0' };
  expect(checkRunMode(args(['--out', 'data/reference/x']), nudge, DEFAULT)).toEqual({ store: 'none' });
  expect(checkRunMode(args(['--bucket', '--out', 'w']), { ...nudge, NN_PIPELINE_FAKE_BUCKET: '/f' }, DEFAULT)).toEqual({ store: 'folder', dir: '/f' });
  expect(() => checkRunMode(args([]), nudge, DEFAULT)).toThrow(/NN_PIPELINE_NUDGE_LAMP/);
  expect(() => checkRunMode(args(['--out', DEFAULT]), nudge, DEFAULT)).toThrow(/NN_PIPELINE_NUDGE_LAMP/);
  expect(() => checkRunMode(args(['--bucket', '--out', 'w']), nudge, DEFAULT)).toThrow(/NN_PIPELINE_NUDGE_LAMP/);
});
