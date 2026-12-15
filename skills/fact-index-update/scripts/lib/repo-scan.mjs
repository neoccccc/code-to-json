import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  INDEX_VERSION,
  canonicalizeIndex,
  extractEmbeddedIdsFromData,
  makeFileId,
  sha256Buffer,
  toPosixPath,
  uniqueSorted,
} from './canonical.mjs';
import { getAstDialectForPath, parseCodeFile } from './js-ast.mjs';
import { diffTaxonomies, getTaxonomyFromIndex, resolveTaxonomy } from './taxonomy.mjs';

const IGNORED_DIRS = new Set([
  '.git',
  '.fact-index',
  'node_modules',
  '.fact_work',
  'dist',
  'build',
  'coverage',
  '.cache',
  '.husky',
  '.github',
  'docs',
  'codescore-output',
  '.confluence-sync',
  'ai-docs',
]);

const IGNORED_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'readme.md',
  '.DS_Store',
]);
const IGNORED_FILES_LOWER = new Set([...IGNORED_FILES].map((f) => f.toLowerCase()));

const CODE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
]);

const EXT_LANGUAGE_MAP = new Map([
  ['.js', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.jsx', 'javascript'],
  ['.ts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.mts', 'typescript'],
  ['.cts', 'typescript'],
  ['.json', 'json'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
  ['.md', 'markdown'],
  ['.mdx', 'markdown'],
  ['.sh', 'shell'],
  ['.bash', 'shell'],
  ['.sql', 'sql'],
  ['.py', 'python'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.tf', 'hcl'],
  ['.toml', 'toml'],
  ['.html', 'html'],
  ['.css', 'css'],
  ['.prisma', 'prisma'],
  ['.graphql', 'graphql'],
  ['.gql', 'graphql'],
  ['.proto', 'protobuf'],
]);

function runGit(repoRoot, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function parseGitRemoteToRepoId(remoteUrl) {
  if (!remoteUrl) return null;
  // SSH form: git@github.com:org/repo.git
  const sshMatch = remoteUrl.match(/^[^@]+@[^:]+:([^/]+\/.+?)(?:\.git)?$/);
  if (sshMatch) return sshMatch[1];
  // HTTPS / git:// form: https://github.com/org/repo.git
  try {
    const parsed = new URL(remoteUrl);
    const cleaned = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
    if (cleaned) return cleaned;
  } catch {
    // ignore malformed URL
  }
  return null;
}

function detectLanguage(posixRelPath) {
  const base = path.posix.basename(posixRelPath);
  if (base === 'Dockerfile' || base.startsWith('Dockerfile.')) return 'dockerfile';
  if (base === 'Makefile') return 'makefile';
  const ext = path.posix.extname(posixRelPath).toLowerCase();
  return EXT_LANGUAGE_MAP.get(ext) || 'other';
}

export function isAstSupportedCodeFile(posixRelPath) {
  return Boolean(getAstDialectForPath(posixRelPath));
}

function countLines(text) {
  if (text.length === 0) return 0;
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmedTrailing.split('\n').length;
}

function isBinaryBuffer(buf) {
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const IGNORED_REL_PREFIXES = [
  '.github/skills/',
  '.agents/skills/',
  '.agent/skills/',
  '.claude/skills/',
];

const TEST_OR_FIXTURE_DIR_REGEX =
  /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|__snapshots__|fixtures|testdata|test|tests|e2e|cypress|playwright)\//i;
const TEST_OR_FIXTURE_FILE_REGEX =
  /(?:^|\/)[^/]+\.(?:test|spec|stories|story|mock|mocks|fixture|fixtures)\.[^/]+$/i;
const GENERATED_OR_MINIFIED_REGEX = /\.(?:min|bundle)\.(?:js|mjs|cjs|css)$|\.(?:map|snap)$/i;

export function isTestOrFixturePath(posixRelPath) {
  if (!posixRelPath) return false;
  return TEST_OR_FIXTURE_DIR_REGEX.test(posixRelPath) || TEST_OR_FIXTURE_FILE_REGEX.test(posixRelPath);
}

export function isGeneratedOrMinifiedPath(posixRelPath) {
  if (!posixRelPath) return false;
  return GENERATED_OR_MINIFIED_REGEX.test(posixRelPath);
}

function shouldSkipPath(posixRelPath, excludedRelPath, { includeTests = false } = {}) {
  if (!posixRelPath) return true;
  if (excludedRelPath && posixRelPath === excludedRelPath) return true;
  for (const prefix of IGNORED_REL_PREFIXES) {
    if (posixRelPath.startsWith(prefix)) return true;
  }
  const base = path.posix.basename(posixRelPath);
  if (
    IGNORED_FILES_LOWER.has(base.toLowerCase()) ||
    base === 'fact_index.json' ||
    base === 'fact-taxonomy.json'
  ) {
    return true;
  }
  const parts = posixRelPath.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (IGNORED_DIRS.has(parts[i])) return true;
  }
  if (isGeneratedOrMinifiedPath(posixRelPath)) return true;
  if (!includeTests && isTestOrFixturePath(posixRelPath)) return true;
  return false;
}

function walkFilesystemFallback(repoRoot, excludedRelPath, { includeTests = false } = {}) {
  const results = [];
  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(currentDir, entry.name));
      } else if (entry.isFile()) {
        const rel = toPosixPath(path.relative(repoRoot, path.join(currentDir, entry.name)));
        if (!shouldSkipPath(rel, excludedRelPath, { includeTests })) {
          results.push(rel);
        }
      }
    }
  }
  walk(repoRoot);
  return results.sort();
}

function listCandidateFiles(repoRoot, excludedRelPath, { includeTests = false } = {}) {
  const insideGit = runGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  if (insideGit === 'true') {
    const out = runGit(repoRoot, ['ls-files', '-co', '--exclude-standard', '-z']);
    if (out !== null) {
      return out
        .split('\0')
        .map((p) => toPosixPath(p))
        .filter((p) => p && !shouldSkipPath(p, excludedRelPath, { includeTests }))
        .filter((p) => {
          try {
            const st = fs.lstatSync(path.join(repoRoot, p));
            return !st.isSymbolicLink() && st.isFile();
          } catch {
            return false;
          }
        })
        .sort();
    }
  }
  return walkFilesystemFallback(repoRoot, excludedRelPath, { includeTests });
}

function extractPackageJsonMetadata(repoRoot, relFiles) {
  const packages = [];
  const dependencies = [];
  let rootScripts = {};
  let rootPkgName = null;

  const pkgFiles = relFiles.filter((f) => f === 'package.json' || f.endsWith('/package.json'));
  for (const pkgRel of pkgFiles) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, pkgRel), 'utf8'));
    } catch {
      continue;
    }

    const pkgDir = path.posix.dirname(pkgRel);
    if (pkgRel === 'package.json') {
      if (parsed.name) rootPkgName = parsed.name;
      if (parsed.scripts && typeof parsed.scripts === 'object') {
        rootScripts = { ...parsed.scripts };
      }
    }

    if (parsed.name && !parsed.private) {
      packages.push({
        ecosystem: 'npm',
        name: parsed.name,
        version: parsed.version || null,
        path: pkgDir,
      });
    } else if (parsed.name && pkgRel === 'package.json' && packages.length === 0) {
      // Even if private, expose package name if sibling repos import it via workspace/git link
      packages.push({
        ecosystem: 'npm',
        name: parsed.name,
        version: parsed.version || null,
        path: pkgDir,
      });
    }

    const depBuckets = [
      ['dependencies', 'runtime'],
      ['devDependencies', 'dev'],
      ['peerDependencies', 'peer'],
      ['optionalDependencies', 'optional'],
    ];

    for (const [field, scope] of depBuckets) {
      const map = parsed[field];
      if (!map || typeof map !== 'object') continue;
      for (const [depName, version] of Object.entries(map)) {
        dependencies.push({
          ecosystem: 'npm',
          name: depName,
          version: typeof version === 'string' ? version : null,
          scope,
          source: pkgRel,
          resolved_repo: null,
        });
      }
    }
  }

  return { packages, dependencies, scripts: rootScripts, rootPkgName };
}

function stripJsonCommentsAndTrailingCommas(rawText) {
  // Tokenize strings vs // and /* */ comments safely without mangling URLs inside strings
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;
  while (i < rawText.length) {
    const ch = rawText[i];
    const next = rawText[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < rawText.length && rawText[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < rawText.length && !(rawText[i] === '*' && rawText[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function loadTsConfigPaths(repoRoot, knownRelFilesSet) {
  if (!knownRelFilesSet.has('tsconfig.json')) return null;
  try {
    const raw = fs.readFileSync(path.join(repoRoot, 'tsconfig.json'), 'utf8');
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
    const co = parsed.compilerOptions || {};
    const baseUrl = co.baseUrl ? toPosixPath(path.posix.normalize(co.baseUrl)) : '.';
    const rawPaths = co.paths && typeof co.paths === 'object' ? co.paths : {};
    const rules = [];
    for (const [pattern, targets] of Object.entries(rawPaths)) {
      if (!Array.isArray(targets) || targets.length === 0) continue;
      const starIdx = pattern.indexOf('*');
      rules.push({
        pattern,
        hasWildcard: starIdx !== -1,
        prefix: starIdx !== -1 ? pattern.slice(0, starIdx) : pattern,
        suffix: starIdx !== -1 ? pattern.slice(starIdx + 1) : '',
        targets: targets.filter((t) => typeof t === 'string'),
      });
    }
    return { baseUrl: baseUrl === '' ? '.' : baseUrl, hasExplicitBaseUrl: Boolean(co.baseUrl), rules };
  } catch {
    return null;
  }
}

function probeCandidatePath(joinedBase, knownRelFilesSet) {
  const candidates = [joinedBase];

  // TypeScript NodeNext extension remapping (`./foo.js` -> `./foo.ts` / `./foo.tsx` / `./foo.d.ts`)
  if (joinedBase.endsWith('.js')) {
    const stem = joinedBase.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`, `${stem}.jsx`);
  } else if (joinedBase.endsWith('.mjs')) {
    const stem = joinedBase.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.d.mts`);
  } else if (joinedBase.endsWith('.cjs')) {
    const stem = joinedBase.slice(0, -4);
    candidates.push(`${stem}.cts`, `${stem}.d.cts`);
  } else if (joinedBase.endsWith('.jsx')) {
    const stem = joinedBase.slice(0, -4);
    candidates.push(`${stem}.tsx`);
  } else {
    candidates.push(
      `${joinedBase}.ts`,
      `${joinedBase}.tsx`,
      `${joinedBase}.mts`,
      `${joinedBase}.cts`,
      `${joinedBase}.d.ts`,
      `${joinedBase}.js`,
      `${joinedBase}.mjs`,
      `${joinedBase}.cjs`,
      `${joinedBase}.jsx`,
      `${joinedBase}/index.ts`,
      `${joinedBase}/index.tsx`,
      `${joinedBase}/index.mts`,
      `${joinedBase}/index.js`,
      `${joinedBase}/index.mjs`,
      `${joinedBase}/index.cjs`
    );
  }

  for (const cand of candidates) {
    const norm = cand.replace(/^\.\//, '');
    if (knownRelFilesSet.has(norm)) {
      return makeFileId(norm);
    }
  }
  return null;
}

function resolveModuleImport(importerPosixPath, specSource, knownRelFilesSet, tsConfig = null) {
  if (!specSource) return null;

  if (specSource.startsWith('./') || specSource.startsWith('../') || specSource === '.') {
    const baseDir = path.posix.dirname(importerPosixPath);
    const joined = path.posix.normalize(path.posix.join(baseDir, specSource));
    return probeCandidatePath(joined, knownRelFilesSet);
  }

  if (tsConfig) {
    for (const rule of tsConfig.rules) {
      if (rule.hasWildcard) {
        if (
          specSource.startsWith(rule.prefix) &&
          specSource.endsWith(rule.suffix) &&
          specSource.length >= rule.prefix.length + rule.suffix.length
        ) {
          const captured = specSource.slice(
            rule.prefix.length,
            specSource.length - rule.suffix.length
          );
          for (const targetTpl of rule.targets) {
            const expanded = targetTpl.replace('*', captured);
            const joined = path.posix.normalize(path.posix.join(tsConfig.baseUrl, expanded));
            const hit = probeCandidatePath(joined, knownRelFilesSet);
            if (hit) return hit;
          }
        }
      } else if (specSource === rule.pattern) {
        for (const targetTpl of rule.targets) {
          const joined = path.posix.normalize(path.posix.join(tsConfig.baseUrl, targetTpl));
          const hit = probeCandidatePath(joined, knownRelFilesSet);
          if (hit) return hit;
        }
      }
    }

    if (tsConfig.hasExplicitBaseUrl && !specSource.startsWith('node:')) {
      const joined = path.posix.normalize(path.posix.join(tsConfig.baseUrl, specSource));
      const hit = probeCandidatePath(joined, knownRelFilesSet);
      if (hit) return hit;
    }
  }

  return null;
}

function resolveExportedSymbolThroughBarrels(targetFileId, symbolName, fileSymbolLookup, reexportsByFile, depth = 0) {
  if (depth > 4 || !targetFileId) return null;
  const lookup = fileSymbolLookup.get(targetFileId);
  if (lookup) {
    const direct = lookup.exportedByName.get(symbolName) || lookup.topLevelByName.get(symbolName);
    if (direct) return direct;
  }
  // Follow `export { X } from './sub'` and `export * from './sub'` barrel re-exports
  for (const reexpFileId of reexportsByFile.get(targetFileId) || []) {
    const hit = resolveExportedSymbolThroughBarrels(
      reexpFileId,
      symbolName,
      fileSymbolLookup,
      reexportsByFile,
      depth + 1
    );
    if (hit) return hit;
  }
  return null;
}

function resolveRawItemToSymbolId(
  raw,
  sym,
  relPath,
  parsed,
  selfLookup,
  fileSymbolLookup,
  reexportsByFile,
  knownRelFilesSet,
  tsConfig
) {
  if (raw.type === 'this_member' && sym.enclosingClass) {
    const targetQual = `${sym.enclosingClass}.${raw.name}`;
    return selfLookup?.allByQualified.get(targetQual) || null;
  }

  if (raw.type === 'ident' || raw.type === 'new_ident') {
    const nestedQual = `${sym.qualified_name}.${raw.name}`;
    if (selfLookup?.allByQualified.has(nestedQual)) {
      return selfLookup.allByQualified.get(nestedQual);
    }
    if (selfLookup?.topLevelByName.has(raw.name)) {
      return selfLookup.topLevelByName.get(raw.name);
    }
    const binding = parsed.localImportBindings.get(raw.name);
    if (binding) {
      const targetFileId = resolveModuleImport(relPath, binding.source, knownRelFilesSet, tsConfig);
      if (targetFileId) {
        return resolveExportedSymbolThroughBarrels(
          targetFileId,
          binding.importedName,
          fileSymbolLookup,
          reexportsByFile
        );
      }
    }
    return null;
  }

  if (raw.type === 'member' || raw.type === 'new_member') {
    // 1. Check same-file object/namespace/static class member (`helpers.compute`, `Utils.innerHelper`)
    const localMemberQual = `${raw.object}.${raw.property}`;
    if (selfLookup?.allByQualified.has(localMemberQual)) {
      return selfLookup.allByQualified.get(localMemberQual);
    }
    // 2. Check imported namespace / CommonJS binding
    const binding = parsed.localImportBindings.get(raw.object);
    if (binding) {
      const targetFileId = resolveModuleImport(relPath, binding.source, knownRelFilesSet, tsConfig);
      if (targetFileId) {
        return resolveExportedSymbolThroughBarrels(
          targetFileId,
          raw.property,
          fileSymbolLookup,
          reexportsByFile
        );
      }
    }
    return null;
  }

  return null;
}

function resolveSymbolCallsAndRefs(parsedByFile, knownRelFilesSet, tsConfig) {
  const fileSymbolLookup = new Map();
  const reexportsByFile = new Map();

  for (const [relPath, parsed] of parsedByFile.entries()) {
    const fileId = makeFileId(relPath);
    const exportedByName = new Map();
    const allByQualified = new Map();
    const topLevelByName = new Map();

    for (const sym of parsed.rawSymbols) {
      if (!allByQualified.has(sym.qualified_name)) {
        allByQualified.set(sym.qualified_name, sym.id);
      }
      if (!sym.qualified_name.includes('.') && !topLevelByName.has(sym.name)) {
        topLevelByName.set(sym.name, sym.id);
      }
      if (sym.exported && !exportedByName.has(sym.name)) {
        exportedByName.set(sym.name, sym.id);
      }
    }

    fileSymbolLookup.set(fileId, { exportedByName, allByQualified, topLevelByName });

    // Record potential barrel re-export targets
    const reexpTargets = [];
    for (const imp of parsed.imports || []) {
      const resolved = resolveModuleImport(relPath, imp.source, knownRelFilesSet, tsConfig);
      if (resolved) reexpTargets.push(resolved);
    }
    reexportsByFile.set(fileId, reexpTargets);
  }

  for (const [relPath, parsed] of parsedByFile.entries()) {
    const fileId = makeFileId(relPath);
    const selfLookup = fileSymbolLookup.get(fileId);

    for (const sym of parsed.rawSymbols) {
      const resolvedCalls = [];
      for (const raw of sym.rawCalls) {
        const symHit = resolveRawItemToSymbolId(
          raw,
          sym,
          relPath,
          parsed,
          selfLookup,
          fileSymbolLookup,
          reexportsByFile,
          knownRelFilesSet,
          tsConfig
        );
        if (symHit) {
          resolvedCalls.push(symHit);
        } else if (raw.type === 'this_member') {
          resolvedCalls.push(`this.${raw.name}`);
        } else if (raw.type === 'ident' || raw.type === 'new_ident') {
          resolvedCalls.push(raw.type === 'new_ident' ? `new ${raw.name}` : raw.name);
        } else if (raw.type === 'member' || raw.type === 'new_member') {
          const text = `${raw.object}.${raw.property}`;
          resolvedCalls.push(raw.type === 'new_member' ? `new ${text}` : text);
        } else if (raw.type === 'external' && raw.text) {
          resolvedCalls.push(raw.text);
        }
      }
      sym.calls = uniqueSorted(resolvedCalls);

      const resolvedRefs = [];
      for (const raw of sym.rawRefs || []) {
        const symHit = resolveRawItemToSymbolId(
          raw,
          sym,
          relPath,
          parsed,
          selfLookup,
          fileSymbolLookup,
          reexportsByFile,
          knownRelFilesSet,
          tsConfig
        );
        if (symHit && symHit !== sym.id) {
          resolvedRefs.push(symHit);
        }
      }
      sym.refs = uniqueSorted(resolvedRefs);
    }
  }
}

function getSnapshotAndRepoHeader(repoRoot, relFiles, repoIdOverride = null) {
  const commit = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const statusOut = runGit(repoRoot, ['status', '--porcelain']);
  const dirty = statusOut ? statusOut.length > 0 : false;
  const remoteUrl = runGit(repoRoot, ['config', '--get', 'remote.origin.url']);
  const remoteId = parseGitRemoteToRepoId(remoteUrl);

  const { packages, dependencies, scripts, rootPkgName } = extractPackageJsonMetadata(repoRoot, relFiles);
  const fallbackName = path.basename(path.resolve(repoRoot));
  const repoName = rootPkgName || fallbackName;
  const repoId = repoIdOverride || remoteId || rootPkgName || fallbackName;

  return {
    snapshot: {
      commit: commit || null,
      dirty,
      generated_at: new Date().toISOString(),
    },
    repoMeta: {
      id: repoId,
      name: repoName,
      packages,
      dependencies,
      scripts,
    },
  };
}

export async function scanRepository(
  repoRoot,
  { outPath = null, repoId = null, configPath = null, includeTests = false } = {}
) {
  const absRoot = path.resolve(repoRoot);
  const taxonomy = resolveTaxonomy(absRoot, configPath, null);
  const excludedRelPath =
    outPath && path.resolve(outPath).startsWith(`${absRoot}${path.sep}`)
      ? toPosixPath(path.relative(absRoot, path.resolve(outPath)))
      : null;

  const candidateRelFiles = listCandidateFiles(absRoot, excludedRelPath, { includeTests });
  const textFiles = [];
  for (const rel of candidateRelFiles) {
    const buf = fs.readFileSync(path.join(absRoot, rel));
    if (isBinaryBuffer(buf)) continue;
    textFiles.push({ rel, buf, sha256: sha256Buffer(buf) });
  }

  const knownRelSet = new Set(textFiles.map((f) => f.rel));
  const tsConfig = loadTsConfigPaths(absRoot, knownRelSet);
  const { snapshot, repoMeta } = getSnapshotAndRepoHeader(
    absRoot,
    textFiles.map((f) => f.rel),
    repoId
  );

  const parsedCodeByFile = new Map();
  const files = [];
  const languagesSet = new Set();

  for (const item of textFiles) {
    const text = item.buf.toString('utf8');
    const language = detectLanguage(item.rel);
    if (language !== 'other') languagesSet.add(language);
    const lines = countLines(text);

    if (isAstSupportedCodeFile(item.rel)) {
      const parsed = await parseCodeFile(item.rel, text);
      parsedCodeByFile.set(item.rel, parsed);

      const resolvedImports = parsed.imports.map((imp) => ({
        source: imp.source,
        specifiers: imp.specifiers,
        resolved_file: resolveModuleImport(item.rel, imp.source, knownRelSet, tsConfig),
      }));

      // Deterministically enrich pure barrel re-export modules so agents can skip them
      const isPureBarrel =
        parsed.rawSymbols.length === 0 &&
        parsed.exports.length > 0 &&
        parsed.env_keys.length === 0 &&
        resolvedImports.length > 0;

      let barrelSummary = null;
      let barrelDetails = null;
      let barrelTags = [];
      if (isPureBarrel) {
        const rawTargets = resolvedImports.map((imp) =>
          imp.resolved_file ? imp.resolved_file.replace(/^file:/, '') : imp.source
        );
        const allTargets = uniqueSorted(rawTargets.filter(Boolean));
        const displayTargets =
          allTargets.length > 8
            ? [...allTargets.slice(0, 8), `+${allTargets.length - 8} more`]
            : allTargets;
        const targetList = displayTargets.join(', ');
        barrelSummary = `Barrel module re-exporting symbols from ${targetList}.`;
        barrelDetails = {
          role: 'Module barrel re-export entrypoint.',
          responsibilities: [`Re-exports public bindings from ${targetList}.`],
        };
        if (
          taxonomy.entity_tags?.mode === 'open' ||
          Object.prototype.hasOwnProperty.call(taxonomy.entity_tags?.values || {}, 'interface')
        ) {
          barrelTags = ['interface'];
        }
      }

      files.push({
        id: makeFileId(item.rel),
        path: item.rel,
        sha256: item.sha256,
        language,
        lines,
        imports: resolvedImports,
        exports: parsed.exports,
        env_keys: parsed.env_keys,
        tags: barrelTags,
        summary: barrelSummary,
        details: barrelDetails,
        stale: false,
      });
    } else {
      files.push({
        id: makeFileId(item.rel),
        path: item.rel,
        sha256: item.sha256,
        language,
        lines,
        imports: [],
        exports: [],
        env_keys: [],
        tags: [],
        summary: null,
        details: null,
        stale: false,
      });
    }
  }

  resolveSymbolCallsAndRefs(parsedCodeByFile, knownRelSet, tsConfig);

  const symbols = [];
  for (const parsed of parsedCodeByFile.values()) {
    for (const sym of parsed.rawSymbols) {
      symbols.push({
        id: sym.id,
        file: sym.file,
        name: sym.name,
        qualified_name: sym.qualified_name,
        kind: sym.kind,
        exported: sym.exported,
        lines: sym.lines,
        hash: sym.hash,
        signature: sym.signature,
        params: sym.params || [],
        return_type: sym.return_type ?? null,
        async: Boolean(sym.async),
        generator: Boolean(sym.generator),
        value: sym.value,
        docstring: sym.docstring,
        calls: sym.calls || [],
        refs: sym.refs || [],
        throws: sym.throws || [],
        env_keys: sym.env_keys || [],
        branches: sym.branches ?? 0,
        tags: [],
        summary: null,
        details: null,
        stale: false,
      });
    }
  }

  return canonicalizeIndex({
    version: INDEX_VERSION,
    snapshot,
    taxonomy,
    repo: {
      ...repoMeta,
      languages: [...languagesSet],
    },
    files,
    symbols,
    facts: [],
  });
}

/**
 * Incremental PR / Commit synchronization:
 * - Re-scans current repo state
 * - Preserves `summary` and `stale: false` on unchanged files & line-shifted symbols (via `hash`)
 * - Preserves `summary` across file renames when `sha256` matches
 * - Marks added/modified files & symbols `stale: true`
 * - Propagates `stale: true` + `stale_reason` onto `facts[]` whose `sources[]` touch modified/deleted files or symbols
 * - Preserves existing `resolved_repo` on unchanged dependencies and all `links[]` on surviving facts
 */
export async function syncRepository(
  repoRoot,
  existingIndex,
  { outPath = null, configPath = null, includeTests = undefined } = {}
) {
  const absRoot = path.resolve(repoRoot);
  const oldTaxonomy = getTaxonomyFromIndex(existingIndex);
  const nextTaxonomy = resolveTaxonomy(absRoot, configPath, oldTaxonomy);
  const taxDiff = diffTaxonomies(oldTaxonomy, nextTaxonomy);
  const effectiveIncludeTests =
    includeTests !== undefined
      ? Boolean(includeTests)
      : (existingIndex.files || []).some((f) => isTestOrFixturePath(f.path));

  const fresh = await scanRepository(repoRoot, {
    outPath,
    repoId: existingIndex.repo?.id || null,
    configPath,
    includeTests: effectiveIncludeTests,
  });
  fresh.taxonomy = nextTaxonomy;

  // Preserve resolved_repo on dependencies that still exist
  const oldDepResolved = new Map();
  for (const dep of existingIndex.repo?.dependencies || []) {
    if (dep.resolved_repo) {
      oldDepResolved.set(`${dep.ecosystem}:${dep.name}`, dep.resolved_repo);
    }
  }
  for (const dep of fresh.repo.dependencies) {
    const prev = oldDepResolved.get(`${dep.ecosystem}:${dep.name}`);
    if (prev) dep.resolved_repo = prev;
  }

  const oldFileByPath = new Map((existingIndex.files || []).map((f) => [f.path, f]));
  const freshPathsSet = new Set(fresh.files.map((f) => f.path));

  // Detect pure renames: old file removed & single fresh added file with identical sha256
  const removedOldBySha = new Map();
  for (const oldFile of existingIndex.files || []) {
    if (!freshPathsSet.has(oldFile.path)) {
      if (!removedOldBySha.has(oldFile.sha256)) {
        removedOldBySha.set(oldFile.sha256, []);
      }
      removedOldBySha.get(oldFile.sha256).push(oldFile);
    }
  }

  const renameOldIdToNewId = new Map(); // file:old -> file:new
  const addedFiles = [];
  const modifiedFiles = [];
  const renamedFiles = [];

  for (const file of fresh.files) {
    const prevSamePath = oldFileByPath.get(file.path);
    if (prevSamePath) {
      if (prevSamePath.sha256 === file.sha256) {
        file.tags = [...(prevSamePath.tags || [])];
        file.summary = prevSamePath.summary;
        file.details = prevSamePath.details ? structuredClone(prevSamePath.details) : null;
        file.stale = Boolean(prevSamePath.stale);
      } else {
        file.tags = [...(prevSamePath.tags || [])];
        file.summary = prevSamePath.summary;
        file.details = prevSamePath.details ? structuredClone(prevSamePath.details) : null;
        file.stale = true;
        modifiedFiles.push(file.id);
      }
    } else {
      const renameCandidates = removedOldBySha.get(file.sha256);
      if (renameCandidates && renameCandidates.length > 0) {
        const matchedOld = renameCandidates.shift();
        file.tags = [...(matchedOld.tags || [])];
        file.summary = matchedOld.summary;
        file.details = matchedOld.details ? structuredClone(matchedOld.details) : null;
        file.stale = Boolean(matchedOld.stale);
        renameOldIdToNewId.set(matchedOld.id, file.id);
        renamedFiles.push({ from: matchedOld.id, to: file.id });
      } else {
        file.tags = [];
        file.details = null;
        file.stale = true;
        addedFiles.push(file.id);
      }
    }
  }

  const freshFileIdsSet = new Set(fresh.files.map((f) => f.id));
  const deletedFiles = (existingIndex.files || [])
    .filter((f) => !freshFileIdsSet.has(f.id) && !renameOldIdToNewId.has(f.id))
    .map((f) => f.id);

  // Group old symbols by file ID
  const oldSymbolsByFile = new Map();
  for (const sym of existingIndex.symbols || []) {
    const mappedFileId = renameOldIdToNewId.get(sym.file) || sym.file;
    if (!oldSymbolsByFile.has(mappedFileId)) {
      oldSymbolsByFile.set(mappedFileId, []);
    }
    oldSymbolsByFile.get(mappedFileId).push(sym);
  }

  const oldSymbolRenameMap = new Map(); // old symId -> new symId (when file renamed)
  const addedSymbols = [];
  const modifiedSymbols = [];
  const contractChangedSymbols = new Set();
  const bodyOnlyChangedSymbols = new Set();
  const shiftedUnchangedSymbols = [];

  const consumedOldIds = new Set();
  const matchedFreshIds = new Set();

  // Pass 1: Exact code matches (unchanged code, even if lines shifted or file renamed).
  // Prefer matching exact ID first so overload/accessor collisions (`#x:method` vs `#x:method@2`) stay aligned.
  for (const sym of fresh.symbols) {
    const oldList = oldSymbolsByFile.get(sym.file) || [];
    const exactCodeMatch =
      oldList.find(
        (oldSym) =>
          !consumedOldIds.has(oldSym.id) &&
          oldSym.id === sym.id &&
          oldSym.qualified_name === sym.qualified_name &&
          oldSym.kind === sym.kind &&
          oldSym.hash === sym.hash
      ) ||
      oldList.find(
        (oldSym) =>
          !consumedOldIds.has(oldSym.id) &&
          oldSym.qualified_name === sym.qualified_name &&
          oldSym.kind === sym.kind &&
          oldSym.hash === sym.hash
      );

    if (exactCodeMatch) {
      consumedOldIds.add(exactCodeMatch.id);
      matchedFreshIds.add(sym.id);
      sym.tags = [...(exactCodeMatch.tags || [])];
      sym.summary = exactCodeMatch.summary;
      sym.details = exactCodeMatch.details ? structuredClone(exactCodeMatch.details) : null;
      sym.stale = Boolean(exactCodeMatch.stale);
      if (exactCodeMatch.id !== sym.id) {
        oldSymbolRenameMap.set(exactCodeMatch.id, sym.id);
      }
      if (
        exactCodeMatch.lines[0] !== sym.lines[0] ||
        exactCodeMatch.lines[1] !== sym.lines[1]
      ) {
        shiftedUnchangedSymbols.push(sym.id);
      }
    }
  }

  // Pass 2: Modified or brand-new symbols among remaining unmatched symbols
  for (const sym of fresh.symbols) {
    if (matchedFreshIds.has(sym.id)) continue;
    const oldList = oldSymbolsByFile.get(sym.file) || [];

    // 2. Same qualified_name + kind, but hash changed -> classify contract/value vs body-only change!
    const modifiedMatch =
      oldList.find(
        (oldSym) =>
          !consumedOldIds.has(oldSym.id) &&
          oldSym.id === sym.id &&
          oldSym.qualified_name === sym.qualified_name &&
          oldSym.kind === sym.kind
      ) ||
      oldList.find(
        (oldSym) =>
          !consumedOldIds.has(oldSym.id) &&
          oldSym.qualified_name === sym.qualified_name &&
          oldSym.kind === sym.kind
      );
    if (modifiedMatch) {
      consumedOldIds.add(modifiedMatch.id);
      sym.tags = [...(modifiedMatch.tags || [])];
      sym.summary = modifiedMatch.summary;
      sym.details = modifiedMatch.details ? structuredClone(modifiedMatch.details) : null;
      sym.stale = true;
      modifiedSymbols.push(sym.id);
      if (modifiedMatch.id !== sym.id) {
        oldSymbolRenameMap.set(modifiedMatch.id, sym.id);
      }
      const contractChanged =
        modifiedMatch.signature !== sym.signature ||
        Boolean(modifiedMatch.exported) !== Boolean(sym.exported) ||
        modifiedMatch.value !== sym.value ||
        modifiedMatch.kind !== sym.kind;
      if (contractChanged) {
        contractChangedSymbols.add(sym.id);
      } else {
        bodyOnlyChangedSymbols.add(sym.id);
      }
      continue;
    }

    // 3. Brand new symbol
    sym.tags = [];
    sym.details = null;
    sym.stale = true;
    addedSymbols.push(sym.id);
  }

  const freshSymbolById = new Map(fresh.symbols.map((s) => [s.id, s]));
  const deletedSymbols = (existingIndex.symbols || [])
    .filter((s) => !consumedOldIds.has(s.id))
    .map((s) => s.id);
  const deletedSymbolSet = new Set(deletedSymbols);

  // Build deterministic reverse AST symbol dependency graph (`targetSym -> Set<callerOrReaderSym>`)
  // combining both `calls` and `refs` from Tree-sitter AST!
  const reverseSymDeps = new Map();
  const addReverseEdge = (targetSymId, dependentSymId) => {
    if (!targetSymId?.startsWith('sym:') || targetSymId === dependentSymId) return;
    if (!reverseSymDeps.has(targetSymId)) {
      reverseSymDeps.set(targetSymId, new Set());
    }
    reverseSymDeps.get(targetSymId).add(dependentSymId);
  };

  for (const sym of fresh.symbols) {
    for (const target of [...(sym.calls || []), ...(sym.refs || [])]) {
      addReverseEdge(target, sym.id);
    }
  }
  // Include previous edges into deleted symbols so unedited callers still detect broken deleted dependencies
  for (const oldSym of existingIndex.symbols || []) {
    const mappedCaller = oldSymbolRenameMap.get(oldSym.id) || oldSym.id;
    if (!freshSymbolById.has(mappedCaller)) continue;
    for (const target of [...(oldSym.calls || []), ...(oldSym.refs || [])]) {
      if (deletedSymbolSet.has(target)) {
        addReverseEdge(target, mappedCaller);
      }
    }
  }

  // Propagate AST impact:
  // - Deleted & contract/value-changed symbols cascade transitively across AST refs/calls
  // - Body-only changes propagate 1 hop to direct callers/readers (avoiding utility logger explosion)
  const astCascadeReasonBySym = new Map(); // symId -> Set<reason>
  const addSymCascadeReason = (symId, reason) => {
    if (!astCascadeReasonBySym.has(symId)) {
      astCascadeReasonBySym.set(symId, new Set());
    }
    astCascadeReasonBySym.get(symId).add(reason);
  };

  const transitiveSeeds = [...deletedSymbols, ...contractChangedSymbols];
  for (const rootId of transitiveSeeds) {
    const visited = new Set([rootId]);
    const queue = [rootId];
    const prefix = deletedSymbolSet.has(rootId) ? 'deleted_upstream_symbol' : 'upstream_symbol_changed';
    while (queue.length > 0) {
      const curr = queue.shift();
      for (const depSym of reverseSymDeps.get(curr) || []) {
        if (visited.has(depSym)) continue;
        visited.add(depSym);
        addSymCascadeReason(depSym, `${prefix}:${rootId}->${depSym}`);
        queue.push(depSym);
      }
    }
  }

  for (const bodySym of bodyOnlyChangedSymbols) {
    for (const directCaller of reverseSymDeps.get(bodySym) || []) {
      addSymCascadeReason(directCaller, `callee_body_changed:${bodySym}->${directCaller}`);
    }
  }

  function migrateRenamedIdsInValue(val) {
    if (typeof val === 'string') {
      if (renameOldIdToNewId.has(val)) return renameOldIdToNewId.get(val);
      if (oldSymbolRenameMap.has(val)) return oldSymbolRenameMap.get(val);
      return val;
    }
    if (Array.isArray(val)) return val.map(migrateRenamedIdsInValue);
    if (val && typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = migrateRenamedIdsInValue(v);
      }
      return out;
    }
    return val;
  }

  for (const file of fresh.files) {
    if (file.details) {
      file.details = migrateRenamedIdsInValue(file.details);
    }
    if (
      nextTaxonomy.entity_tags.mode === 'strict' &&
      (file.tags || []).some(
        (t) => !Object.prototype.hasOwnProperty.call(nextTaxonomy.entity_tags.values, t)
      )
    ) {
      file.stale = true;
    }
  }
  for (const sym of fresh.symbols) {
    if (sym.details) {
      sym.details = migrateRenamedIdsInValue(sym.details);
    }
    if (
      nextTaxonomy.entity_tags.mode === 'strict' &&
      (sym.tags || []).some(
        (t) => !Object.prototype.hasOwnProperty.call(nextTaxonomy.entity_tags.values, t)
      )
    ) {
      sym.stale = true;
    }
  }

  const modifiedFileSet = new Set(modifiedFiles);
  const modifiedSymSet = new Set(modifiedSymbols);

  // Pass 1: Direct & AST-cascaded code -> fact invalidation (checking both `sources` and embedded IDs in `data`)
  const syncedFacts = (existingIndex.facts || []).map((origFact) => {
    const fact = structuredClone(origFact);
    fact.data = migrateRenamedIdsInValue(fact.data);
    const reasons = [];

    const checkSymbolImpact = (symId) => {
      const currentSym = freshSymbolById.get(symId);
      if (!currentSym) {
        reasons.push(`deleted_symbol:${symId}`);
        return;
      }
      if (modifiedSymSet.has(symId)) {
        reasons.push(`modified_symbol:${symId}`);
      }
      if (astCascadeReasonBySym.has(symId)) {
        for (const r of astCascadeReasonBySym.get(symId)) {
          reasons.push(r);
        }
      }
    };

    for (const src of fact.sources || []) {
      if (renameOldIdToNewId.has(src.file)) {
        src.file = renameOldIdToNewId.get(src.file);
      }
      if (src.symbol && oldSymbolRenameMap.has(src.symbol)) {
        src.symbol = oldSymbolRenameMap.get(src.symbol);
      }

      if (!freshFileIdsSet.has(src.file)) {
        reasons.push(`deleted_file:${src.file}`);
        continue;
      }

      if (src.symbol) {
        checkSymbolImpact(src.symbol);
        const currentSym = freshSymbolById.get(src.symbol);
        if (currentSym) {
          src.lines = [...currentSym.lines];
        }
      } else if (modifiedFileSet.has(src.file)) {
        reasons.push(`modified_file:${src.file}`);
      }
    }

    const embedded = extractEmbeddedIdsFromData(fact.data);
    for (const fId of embedded.files) {
      if (!freshFileIdsSet.has(fId)) {
        reasons.push(`deleted_file:${fId}`);
      } else if (modifiedFileSet.has(fId)) {
        reasons.push(`modified_file:${fId}`);
      }
    }
    for (const sId of embedded.symbols) {
      checkSymbolImpact(sId);
    }

    if (!Object.prototype.hasOwnProperty.call(nextTaxonomy.fact_categories, fact.category)) {
      reasons.push(`taxonomy_category_removed:${fact.category}`);
    } else if (taxDiff.changed_categories.includes(fact.category)) {
      reasons.push(`taxonomy_category_changed:${fact.category}`);
    }
    if (
      nextTaxonomy.entity_tags.mode === 'strict' &&
      (fact.tags || []).some(
        (t) => !Object.prototype.hasOwnProperty.call(nextTaxonomy.entity_tags.values, t)
      )
    ) {
      reasons.push('taxonomy_tags_invalid');
    }

    if (reasons.length > 0) {
      fact.stale = true;
      fact.stale_reason = uniqueSorted(reasons).join(', ');
    }

    return fact;
  });

  // Pass 2: Fact -> Fact transitive BFS via `fact:...` references in `fact.data`
  const factById = new Map(syncedFacts.map((f) => [f.id, f]));
  const reverseFactDeps = new Map(); // upstreamFactId -> Set<downstreamFactId>
  for (const fact of syncedFacts) {
    const embeddedFacts = extractEmbeddedIdsFromData(fact.data).facts;
    for (const upFactId of embeddedFacts) {
      if (upFactId === fact.id) continue;
      if (!factById.has(upFactId)) {
        fact.stale = true;
        const prev = fact.stale_reason ? `${fact.stale_reason}, ` : '';
        fact.stale_reason = uniqueSorted(
          `${prev}deleted_fact:${upFactId}`.split(', ').filter(Boolean)
        ).join(', ');
        continue;
      }
      if (!reverseFactDeps.has(upFactId)) {
        reverseFactDeps.set(upFactId, new Set());
      }
      reverseFactDeps.get(upFactId).add(fact.id);
    }
  }

  const staleQueue = syncedFacts.filter((f) => f.stale).map((f) => f.id);
  const visitedStaleFacts = new Set(staleQueue);
  while (staleQueue.length > 0) {
    const currFactId = staleQueue.shift();
    for (const depFactId of reverseFactDeps.get(currFactId) || []) {
      const depFact = factById.get(depFactId);
      if (!depFact) continue;
      const newReason = `upstream_fact_stale:${currFactId}`;
      const mergedReasons = uniqueSorted(
        [...(depFact.stale_reason ? depFact.stale_reason.split(', ') : []), newReason].filter(Boolean)
      );
      depFact.stale = true;
      depFact.stale_reason = mergedReasons.join(', ');
      if (!visitedStaleFacts.has(depFactId)) {
        visitedStaleFacts.add(depFactId);
        staleQueue.push(depFactId);
      }
    }
  }

  const staleFacts = syncedFacts.filter((f) => f.stale).map((f) => f.id);
  fresh.facts = syncedFacts;

  return {
    index: canonicalizeIndex(fresh),
    report: {
      added_files: addedFiles.sort(),
      modified_files: modifiedFiles.sort(),
      renamed_files: renamedFiles,
      deleted_files: deletedFiles.sort(),
      added_symbols: addedSymbols.sort(),
      modified_symbols: modifiedSymbols.sort(),
      shifted_unchanged_symbols: shiftedUnchangedSymbols.sort(),
      deleted_symbols: deletedSymbols.sort(),
      stale_facts: staleFacts.sort(),
      taxonomy_changed: taxDiff.changed,
      taxonomy_diff: taxDiff,
    },
  };
}
