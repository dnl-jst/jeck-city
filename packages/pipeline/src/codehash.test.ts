import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CODE_ROOTS, codeHash } from './codehash.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codehash-'));
  const files: [string, string][] = [['a.ts', 'a'], ['sub/b.ts', 'b'], ['a.test.ts', 't'], ['w.test-util.ts', 'u'], ['node_modules/x/c.ts', 'c'], ['d.js', 'd']];
  for (const [path, text] of files) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('codeHash covers the non-test .ts files under each root (content and path), nothing else', async () => {
  const h = await codeHash([join(root, 'sub'), root]);
  expect(h).toMatch(/^[0-9a-f]{32}$/);
  expect(await codeHash([join(root, 'sub'), root])).toBe(h);
  const changed = async (path: string, text: string) => {
    await writeFile(join(root, path), text);
    return (await codeHash([join(root, 'sub'), root])) !== h;
  };
  expect(await changed('a.test.ts', 't2')).toBe(false);
  expect(await changed('w.test-util.ts', 'u2')).toBe(false);
  expect(await changed('node_modules/x/c.ts', 'c2')).toBe(false);
  expect(await changed('d.js', 'd2')).toBe(false);
  expect(await changed('sub/b.ts', 'b2')).toBe(true);
  await writeFile(join(root, 'sub/b.ts'), 'b');
  expect(await changed('e.ts', '')).toBe(true); // (a new file, even an empty one)
  await rm(join(root, 'e.ts'));
  expect(await codeHash([join(root, 'sub'), root])).toBe(h);
  expect(await codeHash([root, join(root, 'sub')])).not.toBe(h); // (the roots' order counts)
});

it('CODE_ROOTS are the pipeline’s sources and packages/shared/src', () => {
  expect(CODE_ROOTS).toHaveLength(2);
  expect(CODE_ROOTS[0]!.endsWith(['packages', 'pipeline', 'src', ''].join(sep))).toBe(true);
  expect(CODE_ROOTS[1]!.endsWith(['packages', 'shared', 'src', ''].join(sep))).toBe(true);
});
