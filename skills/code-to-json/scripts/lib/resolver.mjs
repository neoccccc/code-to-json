import fs from 'node:fs';
import path from 'node:path';
import { makeExternalId, makeFileId, toPosixPath } from './canonical.mjs';
import { TS_BUILTINS } from './ts-ast.mjs';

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

function tryResolveCandidateRel(basePosixRel, knownRelFilesSet) {
  const clean = basePosixRel.replace(/^\.\//, '');
  if (!clean) return null;
  if (knownRelFilesSet.has(clean)) return clean;

  // NodeNext / ESM TS imports written with .js/.mjs/.cjs extension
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

export function resolveImportSpecifier(fromPosixRel, rawSource, knownRelFilesSet, tsConfig = null) {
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

  // 3. Bare / scoped / node: package specifier -> external target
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
      // Prefer top-level (no dot in qualified_name) and exported
      const top = kindHits.find((c) => !c.qualified_name.includes('.'));
      if (top) return top;
      return kindHits[0];
    }
  }

  const top = candidates.find((c) => !c.qualified_name.includes('.'));
  return top || candidates[0];
}

export function resolveTypeScriptGraph(parsedByPath, knownRelFilesSet, tsConfig = null) {
  const nodes = [];
  const edges = [];
  const unresolved = [];

  // Indexes for fast lookup
  const nodeById = new Map();
  const symbolsByFile = new Map(); // relPath -> sym[]
  const topLevelByFileAndName = new Map(); // relPath -> Map<name, sym[]>
  const allByFileAndQual = new Map(); // relPath -> Map<qualified_name, sym[]>
  const exportedByFileAndName = new Map(); // relPath -> Map<exportedName, sym[]>
  const resolvedImportCache = new Map(); // `${fromRel}\0${rawSource}` -> { external, target, resolvedPath }

  function resolveImp(fromRel, rawSource) {
    const key = `${fromRel}\0${rawSource}`;
    if (!resolvedImportCache.has(key)) {
      resolvedImportCache.set(
        key,
        resolveImportSpecifier(fromRel, rawSource, knownRelFilesSet, tsConfig)
      );
    }
    return resolvedImportCache.get(key);
  }

  // 1. Register all nodes & structural `contains` edges & lookup maps
  for (const [relPath, parsed] of parsedByPath.entries()) {
    nodes.push(parsed.fileNode);
    nodeById.set(parsed.fileNode.id, parsed.fileNode);

    const topMap = new Map();
    const qualMap = new Map();
    const expMap = new Map();
    symbolsByFile.set(relPath, parsed.symbols);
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

  // Helper: resolve exported symbol across multi-hop barrel re-exports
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

    // Fallback: top-level symbol of same name (e.g. ambient or default)
    const topMap = topLevelByFileAndName.get(relPath);
    const top = topMap?.get(exportName);
    if (top && top.length > 0) {
      return pickBestCandidate(top, edgeKind);
    }

    // Follow re-exports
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

    // Imports (local file or ext:<pkg>, or unresolved relative import)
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

    // Direct exported top-level symbols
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

    // Barrel re-exports (`export { a } from './x'`, `export * from './x'`)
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

  // Helper: resolve a bare identifier from a given file
  function resolveIdentifier(relPath, name, edgeKind, scopePrefix = null) {
    const parsed = parsedByPath.get(relPath);
    if (!parsed) return { status: 'unresolved', node: null };

    // 1. Check lexical enclosing scope chain inside same file (e.g. inside namespace or function)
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

    // 2. Check top-level symbol in same file
    const topHits = topLevelByFileAndName.get(relPath)?.get(name);
    if (topHits && topHits.length > 0) {
      return { status: 'resolved', node: pickBestCandidate(topHits, edgeKind) };
    }

    // 3. Check local import binding
    const binding = parsed.localImportBindings.get(name);
    if (binding) {
      const imp = resolveImp(relPath, binding.source);
      if (imp.external) {
        // Bound to external package import (`ext:<pkg>` already captured at file level)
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

  // Track class inheritance (`extends`: classId -> parentClassId[]) populated in pass 1
  const superClassByClassId = new Map();

  function lookupMemberOnSymbol(parentSym, memberName, edgeKind, visited = new Set()) {
    if (!parentSym || visited.has(parentSym.id)) return null;
    visited.add(parentSym.id);

    const qualMap = allByFileAndQual.get(parentSym.path);
    const childQual = `${parentSym.qualified_name}.${memberName}`;
    const direct = qualMap?.get(childQual);
    if (direct && direct.length > 0) {
      return pickBestCandidate(direct, edgeKind);
    }

    // Walk inherited superclasses / superinterfaces
    const parents = superClassByClassId.get(parentSym.id) || [];
    for (const superId of parents) {
      const superNode = nodeById.get(superId);
      const inherited = lookupMemberOnSymbol(superNode, memberName, edgeKind, visited);
      if (inherited) return inherited;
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
      // Skip unresolved calls on local variables (e.g. `arr.map()`, `req.json()`) unless object resolves
      if (raw.isLocalObject) {
        return;
      }

      const objRes = resolveIdentifier(relPath, raw.object, 'references', scopePrefix);
      if (objRes.status === 'external') {
        return;
      }
      if (objRes.status === 'namespace_file' && objRes.targetFile) {
        const hit = resolveExportedSymbol(objRes.targetFile, raw.property, raw.kind);
        if (hit && hit.id !== sourceId) {
          edges.push({ source: sourceId, target: hit.id, kind: raw.kind, line: raw.line });
          if (raw.kind === 'extends') {
            if (!superClassByClassId.has(sourceId)) superClassByClassId.set(sourceId, []);
            superClassByClassId.get(sourceId).push(hit.id);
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
          if (raw.kind === 'extends') {
            if (!superClassByClassId.has(sourceId)) superClassByClassId.set(sourceId, []);
            superClassByClassId.get(sourceId).push(memberHit.id);
          }
          return;
        }
        // Still record reference to the owning symbol (e.g. reading field on a typed constant/variable)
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
          if (raw.kind === 'extends') {
            if (!superClassByClassId.has(sourceId)) superClassByClassId.set(sourceId, []);
            superClassByClassId.get(sourceId).push(res.node.id);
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

  // 4. Pass 2: resolve all remaining relationships (`calls`, `instantiates`, `decorates`, `references`)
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

  return { nodes, edges, unresolved };
}
