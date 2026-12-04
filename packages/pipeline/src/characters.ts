import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CHARACTER_VARIANTS, MANIFEST_FILE, parseManifestV3, type WorldManifestV3 } from '@nn/shared';
import { prepareProp } from './models.js';
import { writeWorldIndex } from './worldindex.js';
import { folderOutput, type WorldOutput } from './build/notes.js';

/** Player figures, built by data/models/character/build.py (MPFB in Blender). */
export const CHARACTER_MODELS = 'data/models/character';

/** Re-encodes character_<variant>.glb (meshopt) into `world`; returns the manifest entries. */
export async function shipCharacterModels(world: WorldOutput, srcDir = CHARACTER_MODELS): Promise<WorldManifestV3['characterModels']> {
  const out: WorldManifestV3['characterModels'] = [];
  for (const variant of CHARACTER_VARIANTS) {
    const file = `character_${variant}.glb`;
    const glb = await prepareProp(await readFile(join(srcDir, file)));
    await world.write(file, glb);
    out.push({ variant, file, bytes: glb.byteLength });
  }
  return out;
}

/**
 * `npx tsx packages/pipeline/src/characters.ts [worldDir]`: ships only the character models into an existing world
 * (default apps/client/public/world) and updates its manifest, without rerunning the whole pipeline.
 */
if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] ?? 'apps/client/public/world';
  const path = join(dir, MANIFEST_FILE);
  const manifest = parseManifestV3(JSON.parse(await readFile(path, 'utf8')));
  manifest.characterModels = await shipCharacterModels(folderOutput(dir));
  await writeFile(path, JSON.stringify(manifest));
  await writeWorldIndex(dir); // (last write: the content hashes changed)
  console.log('characters:', manifest.characterModels.map((c) => `${c.file} ${(c.bytes / 1e6).toFixed(1)} MB`).join(', '));
}
