import { expect, it } from 'vitest';
import { parsePipelineArgs, PIPELINE_USAGE } from './args';

const DEFAULT = 'apps/client/public/world';

it('parsePipelineArgs: no arguments → the default folder, a full run', () => {
  expect(parsePipelineArgs([], DEFAULT)).toEqual({ outDir: DEFAULT, listShops: false });
});

it('parsePipelineArgs reads --out <dir> and --list-shops in any order', () => {
  expect(parsePipelineArgs(['--out', 'data/reference/run-x'], DEFAULT)).toEqual({ outDir: 'data/reference/run-x', listShops: false });
  expect(parsePipelineArgs(['--list-shops', '--out', 'w'], DEFAULT)).toEqual({ outDir: 'w', listShops: true });
});

it('parsePipelineArgs rejects unknown arguments, --out=dir, a missing or repeated --out folder, with the usage line', () => {
  // (--transit-only is gone: the Stadtbahn's collision lives in the sim tiles, rebuilt by a full run only)
  for (const args of [['--outdir', 'x'], ['--out=x'], ['--transit'], ['--transit-only'], ['stray'], ['--out'], ['--out', '--list-shops'], ['--out', 'a', '--out', 'b']]) {
    expect(() => parsePipelineArgs(args, DEFAULT), args.join(' ')).toThrow(PIPELINE_USAGE);
  }
  expect(() => parsePipelineArgs(['--out=x'], DEFAULT)).toThrow(/--out=x/);
});
