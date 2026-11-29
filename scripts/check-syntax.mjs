import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const paths = globSync(['cli.mjs', 'company-cli.mjs', 'src/**/*.mjs', 'plugin/**/*.mjs', 'docs/**/*.mjs', 'test/**/*.mjs'], { cwd: project });
for (const file of paths.sort()) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: project, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`Checked ${paths.length} JavaScript modules`);
