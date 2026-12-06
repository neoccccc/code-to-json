#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const SKILLS = [
  {
    dir: 'skills/code-to-json',
    pkgName: 'code-to-json-skill',
    description: 'Self-contained code-to-json bootstrap skill and Tree-sitter CLI.',
  },
  {
    dir: 'skills/fact-index-update',
    pkgName: 'fact-index-update-skill',
    description: 'Self-contained fact-index-update PR sync & cascade skill and Tree-sitter CLI.',
  },
];

const cliSourceDir = path.join(repoRoot, 'packages/fact-cli');
const cliPkg = JSON.parse(fs.readFileSync(path.join(cliSourceDir, 'package.json'), 'utf8'));

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildSkillPackageJsonContent(skill) {
  const pkg = {
    name: skill.pkgName,
    version: cliPkg.version,
    description: skill.description,
    private: true,
    type: 'module',
    engines: cliPkg.engines,
    dependencies: cliPkg.dependencies,
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function buildManifestForSkill(skill) {
  const skillAbs = path.join(repoRoot, skill.dir);
  const items = [
    {
      dest: path.join(skillAbs, 'package.json'),
      content: Buffer.from(buildSkillPackageJsonContent(skill), 'utf8'),
      executable: false,
    },
    {
      dest: path.join(skillAbs, 'scripts/fact-cli.mjs'),
      content: fs.readFileSync(path.join(cliSourceDir, 'fact-cli.mjs')),
      executable: true,
    },
    {
      dest: path.join(skillAbs, 'references/fact_index.schema.json'),
      content: fs.readFileSync(path.join(cliSourceDir, 'schema/fact_index.schema.json')),
      executable: false,
    },
  ];

  const libDir = path.join(cliSourceDir, 'lib');
  for (const entry of fs.readdirSync(libDir).sort()) {
    if (!entry.endsWith('.mjs')) continue;
    items.push({
      dest: path.join(skillAbs, 'scripts/lib', entry),
      content: fs.readFileSync(path.join(libDir, entry)),
      executable: false,
    });
  }

  return items;
}

const driftErrors = [];
let syncedCount = 0;

for (const skill of SKILLS) {
  const manifest = buildManifestForSkill(skill);
  for (const item of manifest) {
    if (checkOnly) {
      if (!fs.existsSync(item.dest)) {
        driftErrors.push(`Missing bundled file: ${path.relative(repoRoot, item.dest)}`);
        continue;
      }
      const existingBuf = fs.readFileSync(item.dest);
      if (sha256Buffer(item.content) !== sha256Buffer(existingBuf)) {
        driftErrors.push(`Out-of-sync bundled file: ${path.relative(repoRoot, item.dest)}`);
      }
    } else {
      fs.mkdirSync(path.dirname(item.dest), { recursive: true });
      fs.writeFileSync(item.dest, item.content);
      if (item.executable) {
        fs.chmodSync(item.dest, 0o755);
      }
      syncedCount += 1;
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
  process.stdout.write(`Built ${SKILLS.length} self-contained skills (${syncedCount} files synced).\n`);
}
