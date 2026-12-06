#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const SKILL_DIRS = ['skills/code-to-json', 'skills/fact-index-update'];

const cliSourceDir = path.join(repoRoot, 'packages/fact-cli');
const webTreeSitterDir = path.dirname(require.resolve('web-tree-sitter'));
const jsWasmSource = require.resolve('tree-sitter-wasms/out/tree-sitter-javascript.wasm');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function buildCopyManifestForSkill(skillRelDir) {
  const skillAbs = path.join(repoRoot, skillRelDir);
  const items = [
    {
      src: path.join(cliSourceDir, 'fact-cli.mjs'),
      dest: path.join(skillAbs, 'scripts/fact-cli.mjs'),
      executable: true,
    },
    {
      src: path.join(cliSourceDir, 'schema/fact_index.schema.json'),
      dest: path.join(skillAbs, 'references/fact_index.schema.json'),
      executable: false,
    },
    {
      src: path.join(webTreeSitterDir, 'tree-sitter.js'),
      dest: path.join(skillAbs, 'scripts/vendor/tree-sitter.js'),
      executable: false,
    },
    {
      src: path.join(webTreeSitterDir, 'tree-sitter.wasm'),
      dest: path.join(skillAbs, 'scripts/vendor/tree-sitter.wasm'),
      executable: false,
    },
    {
      src: path.join(webTreeSitterDir, 'LICENSE'),
      dest: path.join(skillAbs, 'scripts/vendor/LICENSE'),
      executable: false,
    },
    {
      src: jsWasmSource,
      dest: path.join(skillAbs, 'scripts/vendor/tree-sitter-javascript.wasm'),
      executable: false,
    },
  ];

  const libDir = path.join(cliSourceDir, 'lib');
  for (const entry of fs.readdirSync(libDir).sort()) {
    if (!entry.endsWith('.mjs')) continue;
    items.push({
      src: path.join(libDir, entry),
      dest: path.join(skillAbs, 'scripts/lib', entry),
      executable: false,
    });
  }

  return items;
}

const driftErrors = [];
let copiedCount = 0;

for (const skillRel of SKILL_DIRS) {
  const manifest = buildCopyManifestForSkill(skillRel);
  for (const item of manifest) {
    if (checkOnly) {
      if (!fs.existsSync(item.dest)) {
        driftErrors.push(`Missing bundled file: ${path.relative(repoRoot, item.dest)}`);
        continue;
      }
      if (sha256File(item.src) !== sha256File(item.dest)) {
        driftErrors.push(`Out-of-sync bundled file: ${path.relative(repoRoot, item.dest)}`);
      }
    } else {
      fs.mkdirSync(path.dirname(item.dest), { recursive: true });
      fs.copyFileSync(item.src, item.dest);
      if (item.executable) {
        fs.chmodSync(item.dest, 0o755);
      }
      copiedCount += 1;
    }
  }
}

if (checkOnly) {
  if (driftErrors.length > 0) {
    process.stderr.write(`${driftErrors.join('\n')}\nRun 'npm run build' to sync skill bundles.\n`);
    process.exit(1);
  }
  process.stdout.write('All self-contained skill bundles are in sync.\n');
} else {
  process.stdout.write(
    `Built ${SKILL_DIRS.length} self-contained skills (${copiedCount} files synced).\n`
  );
}
