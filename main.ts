import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { optimizePng } from './optimizer.ts';

function run(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();

  for (const id of ids) {
    const inputPath = join(inputDir, id, 'image.png');
    const inputBytes = new Uint8Array(readFileSync(inputPath));
    const outputBytes = optimizePng(inputBytes);
    const outDir = join(outputDir, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'image.png'), outputBytes);
  }
}

run();
