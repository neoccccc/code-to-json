import fs from 'node:fs';
import path from 'node:path';
import { makeExternalId, makeFileId, toPosixPath } from './canonical.mjs';
import { TS_BUILTINS, extractPrimaryTypeName } from './ts-ast.mjs';

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];

function stripJsonCommentsAndTrailingCommas(rawText) {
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

function readTsConfigMerged(absPath, visited = new Set()) {
  const resolved = path.resolve(absPath);
  if (visited.has(resolved) || !fs.existsSync(resolved)) return null;
  visited.add(resolved);

  let parsed;
  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
  } catch {
    return null;
  }

  let baseCo = {};
  if (typeof parsed.extends === 'string' && parsed.extends.startsWith('.')) {
    const extCandidate = path.resolve(path.dirname(resolved), parsed.extends);
    const parentPath = fs.existsSync(extCandidate)
      ? extCandidate
      : fs.existsSync(`${extCandidate}.json`)
        ? `${extCandidate}.json`
        : null;
    if (parentPath) {
      const parentCo = readTsConfigMerged(parentPath, visited);
      if (parentCo) baseCo = parentCo;
    }
  }

  const ownCo = parsed.compilerOptions || {};
  return {
    ...baseCo,
    ...ownCo,
    paths: {
      ...(baseCo.paths || {}),
      ...(ownCo.paths || {}),
    },
  };
}

export function loadTsConfigPaths(repoRoot) {
  const tsconfigPath = path.join(repoRoot, 'tsconfig.json');
  const co = readTsConfigMerged(tsconfigPath);
  if (!co) return null;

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

  return {
    baseUrl: baseUrl === '' ? '.' : baseUrl,
    hasExplicitBaseUrl: Boolean(co.baseUrl),
    rules,
  };
}

function parsePnpmWorkspacePatterns(repoRoot) {
  const yamlPath = path.join(repoRoot, 'pnpm-workspace.yaml');
  if (!fs.existsSync(yamlPath)) return [];
  try {
    const lines = fs.readFileSync(yamlPath, 'utf8').split(/\r?\n/);
    const patterns = [];
    let inPackages = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (/^packages\s*:/.test(trimmed)) {
        inPackages = true;
        continue;
      }
      if (inPackages) {
        if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) break;
        const m = trimmed.match(/^-\s*['"]?([^'"]+)['"]?$/);
        if (m && m[1] && !m[1].startsWith('!')) {
          patterns.push(m[1].trim());
        }
      }
    }
    return patterns;
  } catch {
    return [];
  }
}

function expandWorkspaceDirs(repoRoot, patterns) {
  const dirs = new Set();
  for (const rawPattern of patterns) {
    const clean = toPosixPath(rawPattern).replace(/\/+$/, '');
    if (!clean || clean.startsWith('!')) continue;
    if (clean.endsWith('/*')) {
      const parentRel = clean.slice(0, -2);
      const parentAbs = path.join(repoRoot, parentRel);
      if (!fs.existsSync(parentAbs) || !fs.statSync(parentAbs).isDirectory()) continue;
      for (const entry of fs.readdirSync(parentAbs, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          dirs.add(parentRel ? `${parentRel}/${entry.name}` : entry.name);
        }
      }
    } else if (!clean.includes('*')) {
      const abs = path.join(repoRoot, clean);
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        dirs.add(clean);
      }
    }
  }
  return [...dirs].sort();
}

function extractExportTargetString(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return null;
  for (const key of ['types', 'import', 'default', 'require']) {
    if (entry[key]) {
      const hit = extractExportTargetString(entry[key]);
      if (hit) return hit;
    }
  }
  return null;
}

export function loadWorkspacePackages(repoRoot) {
  const patterns = [];
  const rootPkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(rootPkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
      if (Array.isArray(pkg.workspaces)) {
        patterns.push(...pkg.workspaces.filter((w) => typeof w === 'string'));
      } else if (Array.isArray(pkg.workspaces?.packages)) {
        patterns.push(...pkg.workspaces.packages.filter((w) => typeof w === 'string'));
      }
    } catch {
      // ignore malformed package.json
    }
  }
  patterns.push(...parsePnpmWorkspacePatterns(repoRoot));
  if (patterns.length === 0) return new Map();

  const workspaceMap = new Map();
  for (const relDir of expandWorkspaceDirs(repoRoot, patterns)) {
    const pkgJsonPath = path.join(repoRoot, relDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      if (typeof parsed.name !== 'string' || !parsed.name.trim()) continue;
      workspaceMap.set(parsed.name.trim(), {
        name: parsed.name.trim(),
        dir: relDir,
        main: typeof parsed.main === 'string' ? parsed.main : null,
        module: typeof parsed.module === 'string' ? parsed.module : null,
        types: typeof parsed.types === 'string' ? parsed.types : null,
        exports: parsed.exports ?? null,
      });
    } catch {
      // ignore malformed workspace package.json
    }
  }
  return workspaceMap;
}

function tryResolveCandidateRel(basePosixRel, knownRelFilesSet) {
  const clean = basePosixRel.replace(/^\.\//, '');
  if (!clean) return null;
  if (knownRelFilesSet.has(clean)) return clean;

  if (/\.(?:js|jsx|mjs|cjs)$/i.test(clean)) {
    const stem = clean.replace(/\.(?:js|jsx|mjs|cjs)$/i, '');
    for (const ext of TS_EXTENSIONS) {
      if (knownRelFilesSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
    }
    if (knownRelFilesSet.has(`${stem}.d.ts`)) return `${stem}.d.ts`;
  }

  for (const ext of TS_EXTENSIONS) {
    if (knownRelFilesSet.has(`${clean}${ext}`)) return `${clean}${ext}`;
  }
  if (knownRelFilesSet.has(`${clean}.d.ts`)) return `${clean}.d.ts`;

  for (const ext of TS_EXTENSIONS) {
    const idx = `${clean}/index${ext}`;
    if (knownRelFilesSet.has(idx)) return idx;
  }
  if (knownRelFilesSet.has(`${clean}/index.d.ts`)) return `${clean}/index.d.ts`;

  return null;
}

function tryResolveWorkspaceTarget(pkgDir, rawTarget, knownRelFilesSet) {
  if (!rawTarget) return null;
  const cleanTarget = rawTarget.replace(/^\.\//, '');
  const direct = tryResolveCandidateRel(path.posix.join(pkgDir, cleanTarget), knownRelFilesSet);
  if (direct) return direct;

  // Map compiled dist/ or build/ entrypoint back to src/ TS source
  if (/^(?:dist|build|lib)\//.test(cleanTarget)) {
    const inSrc = cleanTarget
      .replace(/^(?:dist|build|lib)\//, 'src/')
      .replace(/\.d\.[cm]?ts$/i, '.ts');
    const srcHit = tryResolveCandidateRel(path.posix.join(pkgDir, inSrc), knownRelFilesSet);
    if (srcHit) return srcHit;
  }
  return null;
}

function resolveWorkspaceImport(rawSource, workspacePackages, knownRelFilesSet) {
  if (!workspacePackages || workspacePackages.size === 0) return null;

  for (const [pkgName, pkg] of workspacePackages.entries()) {
    if (rawSource !== pkgName && !rawSource.startsWith(`${pkgName}/`)) continue;
    const subpath = rawSource === pkgName ? '.' : `./${rawSource.slice(pkgName.length + 1)}`;

    // 1. package.json `exports`
    if (typeof pkg.exports === 'string' && subpath === '.') {
      const hit = tryResolveWorkspaceTarget(pkg.dir, pkg.exports, knownRelFilesSet);
      if (hit) return hit;
    } else if (pkg.exports && typeof pkg.exports === 'object') {
      if (Object.prototype.hasOwnProperty.call(pkg.exports, subpath)) {
        const target = extractExportTargetString(pkg.exports[subpath]);
        const hit = tryResolveWorkspaceTarget(pkg.dir, target, knownRelFilesSet);
        if (hit) return hit;
      }
      // Wildcard export like "./*": "./src/*.ts"
      for (const [expKey, expVal] of Object.entries(pkg.exports)) {
        const star = expKey.indexOf('*');
        if (star === -1) continue;
        const prefix = expKey.slice(0, star);
        const suffix = expKey.slice(star + 1);
        if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
          const captured = subpath.slice(
            prefix.length,
            suffix.length > 0 ? subpath.length - suffix.length : undefined
          );
          const rawT = extractExportTargetString(expVal);
          if (rawT) {
            const substituted = rawT.replace('*', captured);
            const hit = tryResolveWorkspaceTarget(pkg.dir, substituted, knownRelFilesSet);
            if (hit) return hit;
          }
        }
      }
    }

    // 2. Root entry fallbacks (`main`, `module`, `types`, `src/index`, `index`)
    if (subpath === '.') {
      for (const candidate of [pkg.types, pkg.module, pkg.main, 'src/index', 'index']) {
        const hit = tryResolveWorkspaceTarget(pkg.dir, candidate, knownRelFilesSet);
        if (hit) return hit;
      }
    } else {
      const subRel = subpath.slice(2);
      for (const candidate of [`src/${subRel}`, subRel]) {
        const hit = tryResolveWorkspaceTarget(pkg.dir, candidate, knownRelFilesSet);
        if (hit) return hit;
      }
    }
  }
  return null;
}

export function resolveImportSpecifier(
  fromPosixRel,
  rawSource,
  knownRelFilesSet,
  tsConfig = null,
  workspacePackages = null
) {
  if (!rawSource) return { external: false, target: null, resolvedPath: null };

  // 1. Relative import
  if (rawSource.startsWith('./') || rawSource.startsWith('../')) {
    const dir = path.posix.dirname(fromPosixRel);
    const joined = path.posix.normalize(path.posix.join(dir, rawSource));
    const hit = tryResolveCandidateRel(joined, knownRelFilesSet);
    if (hit) return { external: false, target: makeFileId(hit), resolvedPath: hit };
    return { external: false, target: null, resolvedPath: null };
  }

  // 2. tsconfig.json `paths` & `baseUrl`
  if (tsConfig) {
    for (const rule of tsConfig.rules) {
      let matched = false;
      let wildcardCapture = '';
      if (rule.hasWildcard) {
        if (
          rawSource.startsWith(rule.prefix) &&
          rawSource.endsWith(rule.suffix) &&
          rawSource.length >= rule.prefix.length + rule.suffix.length
        ) {
          matched = true;
          wildcardCapture = rawSource.slice(
            rule.prefix.length,
            rule.suffix.length > 0 ? rawSource.length - rule.suffix.length : undefined
          );
        }
      } else if (rawSource === rule.pattern) {
        matched = true;
      }

      if (matched) {
        for (const targetPattern of rule.targets) {
          const substituted = rule.hasWildcard
            ? targetPattern.replace('*', wildcardCapture)
            : targetPattern;
          const candidate =
            tsConfig.baseUrl === '.'
              ? path.posix.normalize(substituted)
              : path.posix.normalize(path.posix.join(tsConfig.baseUrl, substituted));
          const hit = tryResolveCandidateRel(candidate, knownRelFilesSet);
          if (hit) return { external: false, target: makeFileId(hit), resolvedPath: hit };
        }
      }
    }

    if (tsConfig.hasExplicitBaseUrl && !rawSource.startsWith('node:')) {
      const candidate =
        tsConfig.baseUrl === '.'
          ? path.posix.normalize(rawSource)
          : path.posix.normalize(path.posix.join(tsConfig.baseUrl, rawSource));
      const hit = tryResolveCandidateRel(candidate, knownRelFilesSet);
      if (hit) return { external: false, target: makeFileId(hit), resolvedPath: hit };
    }
  }

  // 3. Monorepo workspace package import
  const wsHit = resolveWorkspaceImport(rawSource, workspacePackages, knownRelFilesSet);
  if (wsHit) {
    return { external: false, target: makeFileId(wsHit), resolvedPath: wsHit };
  }

  // 4. Bare / scoped / node: package specifier -> external target
  if (!rawSource.startsWith('/')) {
    return { external: true, target: makeExternalId(rawSource), resolvedPath: null };
  }

  return { external: false, target: null, resolvedPath: null };
}

const PREFERRED_KINDS_BY_EDGE = {
  calls: new Set(['function', 'method', 'component', 'class', 'constant', 'variable']),
  instantiates: new Set(['class', 'function', 'variable', 'constant']),
  extends: new Set(['class', 'interface', 'type']),
  implements: new Set(['interface', 'type', 'class']),
  decorates: new Set(['function', 'method', 'constant', 'variable']),
  returns: new Set(['interface', 'type', 'class', 'enum', 'namespace']),
  type_of: new Set(['interface', 'type', 'class', 'enum', 'namespace']),
  references: new Set([
    'interface',
    'type',
    'enum',
    'enum_member',
    'class',
    'constant',
    'variable',
    'function',
    'namespace',
    'component',
    'method',
    'property',
  ]),
};

function pickBestCandidate(candidates, edgeKind) {
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const preferred = PREFERRED_KINDS_BY_EDGE[edgeKind];
  if (preferred) {
    const kindHits = candidates.filter((c) => preferred.has(c.kind));
    if (kindHits.length === 1) return kindHits[0];
    if (kindHits.length > 1) {
      const top = kindHits.find((c) => !c.qualified_name.includes('.'));
      if (top) return top;
      return kindHits[0];
    }
  }

  const top = candidates.find((c) => !c.qualified_name.includes('.'));
  return top || candidates[0];
}

export function resolveTypeScriptGraph(
  parsedByPath,
  knownRelFilesSet,
  tsConfig = null,
  workspacePackages = null
) {
  const nodes = [];
  const edges = [];
  const unresolved = [];

  const nodeById = new Map();
  const topLevelByFileAndName = new Map();
  const allByFileAndQual = new Map();
  const exportedByFileAndName = new Map();
  const resolvedImportCache = new Map();

  function resolveImp(fromRel, rawSource) {
    const key = `${fromRel}\0${rawSource}`;
    if (!resolvedImportCache.has(key)) {
      resolvedImportCache.set(
        key,
        resolveImportSpecifier(fromRel, rawSource, knownRelFilesSet, tsConfig, workspacePackages)
      );
    }
    return resolvedImportCache.get(key);
  }

  // 1. Register all nodes & structural `contains` edges
  for (const [relPath, parsed] of parsedByPath.entries()) {
    nodes.push(parsed.fileNode);
    nodeById.set(parsed.fileNode.id, parsed.fileNode);

    const topMap = new Map();
    const qualMap = new Map();
    const expMap = new Map();
    topLevelByFileAndName.set(relPath, topMap);
    allByFileAndQual.set(relPath, qualMap);
    exportedByFileAndName.set(relPath, expMap);

    for (const sym of parsed.symbols) {
      nodes.push(sym);
      nodeById.set(sym.id, sym);

      if (!qualMap.has(sym.qualified_name)) qualMap.set(sym.qualified_name, []);
      qualMap.get(sym.qualified_name).push(sym);

      if (!sym.qualified_name.includes('.')) {
        if (!topMap.has(sym.name)) topMap.set(sym.name, []);
        topMap.get(sym.name).push(sym);

        if (sym.exported) {
          const aliasInfo = parsed.localExportedNames.get(sym.name);
          const expName = aliasInfo ? aliasInfo.exportedName : sym.name;
          if (!expMap.has(expName)) expMap.set(expName, []);
          expMap.get(expName).push(sym);
          if (expName !== sym.name) {
            if (!expMap.has(sym.name)) expMap.set(sym.name, []);
            expMap.get(sym.name).push(sym);
          }
        }
      }
    }

    for (const ce of parsed.containsEdges) {
      edges.push({ source: ce.source, target: ce.target, kind: 'contains' });
    }
  }

  // Resolve exported symbol across multi-hop barrel re-exports
  function resolveExportedSymbol(relPath, exportName, edgeKind, visited = new Set()) {
    const visitKey = `${relPath}\0${exportName}`;
    if (visited.has(visitKey)) return null;
    visited.add(visitKey);

    const parsed = parsedByPath.get(relPath);
    if (!parsed) return null;

    const expMap = exportedByFileAndName.get(relPath);
    const direct = expMap?.get(exportName);
    if (direct && direct.length > 0) {
      return pickBestCandidate(direct, edgeKind);
    }

    const topMap = topLevelByFileAndName.get(relPath);
    const top = topMap?.get(exportName);
    if (top && top.length > 0) {
      return pickBestCandidate(top, edgeKind);
    }

    for (const re of parsed.reExports) {
      const imp = resolveImp(relPath, re.source);
      if (!imp.resolvedPath) continue;

      if (re.kind === 'named') {
        for (const spec of re.specifiers) {
          if (spec.exported === exportName) {
            const hit = resolveExportedSymbol(imp.resolvedPath, spec.imported, edgeKind, visited);
            if (hit) return hit;
          }
        }
      } else if (re.kind === 'star') {
        const hit = resolveExportedSymbol(imp.resolvedPath, exportName, edgeKind, visited);
        if (hit) return hit;
      } else if (re.kind === 'namespace') {
        for (const spec of re.specifiers) {
          if (spec.exported === exportName) {
            return nodeById.get(makeFileId(imp.resolvedPath)) || null;
          }
        }
      }
    }

    return null;
  }

  // 2. Emit `imports` and `exports` edges
  for (const [relPath, parsed] of parsedByPath.entries()) {
    const fileId = parsed.fileNode.id;

    for (const rawImp of parsed.rawImports) {
      const imp = resolveImp(relPath, rawImp.source);
      if (imp.target) {
        edges.push({
          source: fileId,
          target: imp.target,
          kind: 'imports',
          line: rawImp.line,
        });
      } else {
        unresolved.push({
          source: fileId,
          name: rawImp.source,
          kind: 'imports',
          line: rawImp.line,
        });
      }
    }

    for (const sym of parsed.symbols) {
      if (sym.exported && !sym.qualified_name.includes('.')) {
        edges.push({
          source: fileId,
          target: sym.id,
          kind: 'exports',
          line: sym.lines[0],
        });
      }
    }

    for (const re of parsed.reExports) {
      const imp = resolveImp(relPath, re.source);
      if (!imp.resolvedPath) continue;
      if (re.kind === 'named') {
        for (const spec of re.specifiers) {
          const targetSym = resolveExportedSymbol(imp.resolvedPath, spec.imported, 'references');
          edges.push({
            source: fileId,
            target: targetSym ? targetSym.id : makeFileId(imp.resolvedPath),
            kind: 'exports',
            line: re.line,
          });
        }
      } else {
        edges.push({
          source: fileId,
          target: makeFileId(imp.resolvedPath),
          kind: 'exports',
          line: re.line,
        });
      }
    }
  }

  function resolveIdentifier(relPath, name, edgeKind, scopePrefix = null) {
    const parsed = parsedByPath.get(relPath);
    if (!parsed) return { status: 'unresolved', node: null };

    const qualMap = allByFileAndQual.get(relPath);
    if (scopePrefix) {
      const parts = scopePrefix.split('.');
      for (let i = parts.length; i >= 1; i -= 1) {
        const candidateQual = `${parts.slice(0, i).join('.')}.${name}`;
        const hits = qualMap?.get(candidateQual);
        if (hits && hits.length > 0) {
          return { status: 'resolved', node: pickBestCandidate(hits, edgeKind) };
        }
      }
    }

    const topHits = topLevelByFileAndName.get(relPath)?.get(name);
    if (topHits && topHits.length > 0) {
      return { status: 'resolved', node: pickBestCandidate(topHits, edgeKind) };
    }

    const binding = parsed.localImportBindings.get(name);
    if (binding) {
      const imp = resolveImp(relPath, binding.source);
      if (imp.external) {
        return { status: 'external', node: null };
      }
      if (imp.resolvedPath) {
        if (binding.importedName === '*') {
          return {
            status: 'namespace_file',
            node: nodeById.get(makeFileId(imp.resolvedPath)) || null,
            targetFile: imp.resolvedPath,
          };
        }
        const hit = resolveExportedSymbol(imp.resolvedPath, binding.importedName, edgeKind);
        if (hit) {
          return { status: 'resolved', node: hit };
        }
      }
      return { status: 'unresolved', node: null };
    }

    return { status: 'unresolved', node: null };
  }

  // Heritage tracking populated in Pass 1
  const superClassByClassId = new Map(); // class/interface -> extends target IDs
  const implementedByClassId = new Map(); // class -> implements target IDs

  function recordHeritageEdge(kind, sourceId, targetId) {
    const targetMap = kind === 'extends' ? superClassByClassId : implementedByClassId;
    if (!targetMap.has(sourceId)) targetMap.set(sourceId, []);
    const list = targetMap.get(sourceId);
    if (!list.includes(targetId)) list.push(targetId);
  }

  function lookupMemberOnSymbol(parentSym, memberName, edgeKind, visited = new Set()) {
    if (!parentSym || visited.has(parentSym.id)) return null;
    visited.add(parentSym.id);

    const qualMap = allByFileAndQual.get(parentSym.path);
    const childQual = `${parentSym.qualified_name}.${memberName}`;
    const direct = qualMap?.get(childQual);
    if (direct && direct.length > 0) {
      return pickBestCandidate(direct, edgeKind);
    }

    // Walk `extends` supertypes
    const parents = superClassByClassId.get(parentSym.id) || [];
    for (const superId of parents) {
      const inherited = lookupMemberOnSymbol(nodeById.get(superId), memberName, edgeKind, visited);
      if (inherited) return inherited;
    }

    // For intersection type aliases (`type OrderStore = BaseStore<Order> & { ... }`),
    // walk referenced base interface/type targets
    if (parentSym.kind === 'type') {
      for (const edge of edges) {
        if (edge.source === parentSym.id && edge.kind === 'references') {
          const base = nodeById.get(edge.target);
          if (base && (base.kind === 'interface' || base.kind === 'type' || base.kind === 'class')) {
            const inherited = lookupMemberOnSymbol(base, memberName, edgeKind, visited);
            if (inherited) return inherited;
          }
        }
      }
    }

    return null;
  }

  function resolveTypeExpression(relPath, typeExpr, scopePrefix = null) {
    if (!typeExpr) return null;
    if (typeExpr.includes('.')) {
      const [obj, prop] = typeExpr.split('.');
      const objRes = resolveIdentifier(relPath, obj, 'references', scopePrefix);
      if (objRes.status === 'namespace_file' && objRes.targetFile) {
        return resolveExportedSymbol(objRes.targetFile, prop, 'type_of');
      }
      if (objRes.status === 'resolved' && objRes.node) {
        return lookupMemberOnSymbol(objRes.node, prop, 'type_of');
      }
      return null;
    }
    const res = resolveIdentifier(relPath, typeExpr, 'type_of', scopePrefix);
    return res.status === 'resolved' ? res.node : null;
  }

  function resolveReceiverHint(relPath, enclosingClassId, scopePrefix, hint) {
    if (!hint) return null;
    if (hint.kind === 'type' || hint.kind === 'new') {
      return resolveTypeExpression(relPath, hint.expr, scopePrefix);
    }
    if (hint.kind === 'call_result') {
      const calleeRes = resolveIdentifier(relPath, hint.expr, 'calls', scopePrefix);
      const callee = calleeRes.status === 'resolved' ? calleeRes.node : null;
      const retName = callee?.return_type ? extractPrimaryTypeName(callee.return_type) : null;
      return retName ? resolveTypeExpression(callee.path, retName, callee.qualified_name) : null;
    }
    if (hint.kind === 'this_call_result' && enclosingClassId) {
      const cls = nodeById.get(enclosingClassId);
      const method = lookupMemberOnSymbol(cls, hint.expr, 'calls');
      const retName = method?.return_type ? extractPrimaryTypeName(method.return_type) : null;
      return retName ? resolveTypeExpression(method.path, retName, method.qualified_name) : null;
    }
    if (hint.kind === 'member_call_result') {
      const objRes = resolveIdentifier(relPath, hint.object, 'references', scopePrefix);
      let method = null;
      if (objRes.status === 'namespace_file' && objRes.targetFile) {
        method = resolveExportedSymbol(objRes.targetFile, hint.property, 'calls');
      } else if (objRes.status === 'resolved' && objRes.node) {
        method = lookupMemberOnSymbol(objRes.node, hint.property, 'calls');
      }
      const retName = method?.return_type ? extractPrimaryTypeName(method.return_type) : null;
      return retName ? resolveTypeExpression(method.path, retName, method.qualified_name) : null;
    }
    return null;
  }

  function resolveSingleRel(relPath, sourceId, sourceSym, raw) {
    const scopePrefix = sourceSym ? sourceSym.qualified_name : null;
    const enclosingClassId = sourceSym?._enclosingClass || null;

    if (raw.type === 'this_member' && enclosingClassId) {
      const clsNode = nodeById.get(enclosingClassId);
      const hit = lookupMemberOnSymbol(clsNode, raw.name, raw.kind);
      if (hit && hit.id !== sourceId) {
        edges.push({ source: sourceId, target: hit.id, kind: raw.kind, line: raw.line });
      }
      return;
    }

    if (raw.type === 'this_field_member' && enclosingClassId) {
      const clsNode = nodeById.get(enclosingClassId);
      const fieldSym = lookupMemberOnSymbol(clsNode, raw.field, 'references');
      const typeName = fieldSym?.type ? extractPrimaryTypeName(fieldSym.type) : null;
      if (typeName) {
        const typeNode = resolveTypeExpression(fieldSym.path, typeName, fieldSym.qualified_name);
        if (typeNode) {
          const targetMethod = lookupMemberOnSymbol(typeNode, raw.property, 'calls');
          if (targetMethod && targetMethod.id !== sourceId) {
            edges.push({ source: sourceId, target: targetMethod.id, kind: 'calls', line: raw.line });
            return;
          }
        }
      }
      return;
    }

    if (raw.type === 'typed_local_member') {
      const receiverTypeNode = resolveReceiverHint(
        relPath,
        enclosingClassId,
        scopePrefix,
        raw.receiverHint
      );
      if (receiverTypeNode) {
        const targetMethod = lookupMemberOnSymbol(receiverTypeNode, raw.property, 'calls');
        if (targetMethod && targetMethod.id !== sourceId) {
          edges.push({ source: sourceId, target: targetMethod.id, kind: 'calls', line: raw.line });
          return;
        }
      }
      return;
    }

    if (raw.type === 'super_member' && enclosingClassId) {
      const superIds = superClassByClassId.get(enclosingClassId) || [];
      for (const superId of superIds) {
        const hit = lookupMemberOnSymbol(nodeById.get(superId), raw.name, raw.kind);
        if (hit && hit.id !== sourceId) {
          edges.push({ source: sourceId, target: hit.id, kind: raw.kind, line: raw.line });
          return;
        }
      }
      return;
    }

    if (raw.type === 'super_ctor' && enclosingClassId) {
      const superIds = superClassByClassId.get(enclosingClassId) || [];
      for (const superId of superIds) {
        const superNode = nodeById.get(superId);
        const ctor = lookupMemberOnSymbol(superNode, 'constructor', 'calls');
        if (ctor && ctor.id !== sourceId) {
          edges.push({ source: sourceId, target: ctor.id, kind: 'calls', line: raw.line });
          return;
        }
        if (superNode && superNode.id !== sourceId) {
          edges.push({ source: sourceId, target: superNode.id, kind: 'calls', line: raw.line });
          return;
        }
      }
      return;
    }

    if (raw.type === 'member') {
      if (raw.isLocalObject) return;

      const objRes = resolveIdentifier(relPath, raw.object, 'references', scopePrefix);
      if (objRes.status === 'external') return;
      if (objRes.status === 'namespace_file' && objRes.targetFile) {
        const hit = resolveExportedSymbol(objRes.targetFile, raw.property, raw.kind);
        if (hit && hit.id !== sourceId) {
          edges.push({ source: sourceId, target: hit.id, kind: raw.kind, line: raw.line });
          if (raw.kind === 'extends' || raw.kind === 'implements') {
            recordHeritageEdge(raw.kind, sourceId, hit.id);
          }
          return;
        }
        unresolved.push({
          source: sourceId,
          name: `${raw.object}.${raw.property}`,
          kind: raw.kind,
          line: raw.line,
        });
        return;
      }
      if (objRes.status === 'resolved' && objRes.node) {
        const memberHit = lookupMemberOnSymbol(objRes.node, raw.property, raw.kind);
        if (memberHit && memberHit.id !== sourceId) {
          edges.push({ source: sourceId, target: memberHit.id, kind: raw.kind, line: raw.line });
          if (raw.kind === 'extends' || raw.kind === 'implements') {
            recordHeritageEdge(raw.kind, sourceId, memberHit.id);
          }
          return;
        }
        // If objRes.node is a typed constant/variable (`const store: OrderStore = ...`), resolve via its declared type!
        if (objRes.node.type) {
          const tName = extractPrimaryTypeName(objRes.node.type);
          const typeNode = tName
            ? resolveTypeExpression(objRes.node.path, tName, objRes.node.qualified_name)
            : null;
          if (typeNode) {
            const typedMember = lookupMemberOnSymbol(typeNode, raw.property, raw.kind);
            if (typedMember && typedMember.id !== sourceId) {
              edges.push({ source: sourceId, target: typedMember.id, kind: raw.kind, line: raw.line });
              return;
            }
          }
        }
        if (objRes.node.id !== sourceId) {
          edges.push({
            source: sourceId,
            target: objRes.node.id,
            kind: raw.kind === 'calls' ? 'references' : raw.kind,
            line: raw.line,
          });
        }
        if (raw.kind === 'calls' || raw.kind === 'instantiates') {
          unresolved.push({
            source: sourceId,
            name: `${raw.object}.${raw.property}`,
            kind: raw.kind,
            line: raw.line,
          });
        }
        return;
      }

      unresolved.push({
        source: sourceId,
        name: `${raw.object}.${raw.property}`,
        kind: raw.kind,
        line: raw.line,
      });
      return;
    }

    if (raw.type === 'ident') {
      if (TS_BUILTINS.has(raw.name)) return;
      const res = resolveIdentifier(relPath, raw.name, raw.kind, scopePrefix);
      if (res.status === 'external') return;
      if (res.status === 'resolved' && res.node) {
        if (res.node.id !== sourceId) {
          edges.push({ source: sourceId, target: res.node.id, kind: raw.kind, line: raw.line });
          if (raw.kind === 'extends' || raw.kind === 'implements') {
            recordHeritageEdge(raw.kind, sourceId, res.node.id);
          }
        }
        return;
      }
      unresolved.push({
        source: sourceId,
        name: raw.name,
        kind: raw.kind,
        line: raw.line,
      });
    }
  }

  // 3. Pass 1: resolve `extends` and `implements` first so inheritance chains are ready
  for (const [relPath, parsed] of parsedByPath.entries()) {
    for (const sym of parsed.symbols) {
      for (const raw of sym._rawRels) {
        if (raw.kind === 'extends' || raw.kind === 'implements') {
          resolveSingleRel(relPath, sym.id, sym, raw);
        }
      }
    }
  }

  // 4. Pass 2: resolve all remaining relationships (`calls`, `instantiates`, `decorates`, `returns`, `type_of`, `references`)
  for (const [relPath, parsed] of parsedByPath.entries()) {
    for (const raw of parsed.fileRawRels) {
      resolveSingleRel(relPath, parsed.fileNode.id, null, raw);
    }
    for (const sym of parsed.symbols) {
      for (const raw of sym._rawRels) {
        if (raw.kind !== 'extends' && raw.kind !== 'implements') {
          resolveSingleRel(relPath, sym.id, sym, raw);
        }
      }
    }
  }

  // 5. Pass 3: emit `overrides` edges linking subclass/implementing class methods to base class & interface methods
  for (const sym of nodes) {
    if (sym.kind !== 'method' || !sym._enclosingClass) continue;
    const classId = sym._enclosingClass;
    const baseTargets = [
      ...(superClassByClassId.get(classId) || []),
      ...(implementedByClassId.get(classId) || []),
    ];
    for (const baseId of baseTargets) {
      const baseNode = nodeById.get(baseId);
      const baseMethod = lookupMemberOnSymbol(baseNode, sym.name, 'calls');
      if (baseMethod && baseMethod.id !== sym.id && baseMethod.kind === 'method') {
        edges.push({
          source: sym.id,
          target: baseMethod.id,
          kind: 'overrides',
          line: sym.lines[0],
        });
      }
    }
  }

  return { nodes, edges, unresolved };
}
