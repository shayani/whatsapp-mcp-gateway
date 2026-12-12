import { build } from 'esbuild';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// Gera um entrypoint que importa todos os *.test.tsx de web/tests, empacota em um
// único bundle CommonJS e delega a execução ao test runner nativo do Node.
const testsDir = new URL('.', import.meta.url).pathname;
const tests = readdirSync(testsDir)
  .filter((file) => file.endsWith('.test.tsx'))
  .sort();

if (tests.length === 0) {
  console.error('Nenhum arquivo *.test.tsx encontrado em web/tests.');
  process.exit(1);
}

const directory = await mkdtemp(join(tmpdir(), 'gateway-web-test-'));
try {
  const entry = join(directory, 'entry.tsx');
  await writeFile(entry, tests.map((file) => `import ${JSON.stringify(join(testsDir, file))};`).join('\n'));

  const outfile = join(directory, 'tests.cjs');
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    loader: { '.json': 'json' }
  });
  const result = spawnSync(process.execPath, ['--test', outfile], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(directory, { recursive: true, force: true });
}
