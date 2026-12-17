import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const GRAPH_VERSION = '0.4';

export const SYMBOL_KINDS = new Set([
  'class',
  'interface',
  'type',
  'enum',
  'enum_member',
  'namespace',
  'function',
  'method',
  'constructor',
  'property',
  'constant',
  'variable',
  'component',
]);

export const NODE_KINDS = new Set(['file', ...SYMBOL_KINDS]);

export const EDGE_KINDS = new Set([
  'contains',
  'imports',
  'exports',
  'calls',
  'instantiates',
  'extends',
  'implements',
  'overrides',
  'decorates',
  'returns',
  'type_of',
  'references',
]);

export const UNRESOLVED_KINDS = new Set([
  'imports',
  'calls',
  'instantiates',
  'extends',
  'implements',
  'decorates',
  'returns',
  'type_of',
  'references',
]);

export const ALLOWED_MODIFIERS = new Set([
  'abstract',
  'ambient',
  'async',
  'generator',
  'private',
  'protected',
  'public',
  'readonly',
  'static',
]);

export function toPosixPath(relPath) {
  return relPath.split(path.sep).join('/').replace(/^\.\//, '');
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Shift-tolerant hash for a symbol's source span: normalizes CRLF and trims
 * outer whitespace so moving a symbol up or down in a file preserves its hash.
 */
export function hashSymbolSpan(spanText) {
  const normalized = spanText.replace(/\r\n/g, '\n').trim();
  return sha256Text(normalized);
}

export function makeFileId(posixRelPath) {
  return `file:${toPosixPath(posixRelPath)}`;
}

export function makeSymbolBaseId(posixRelPath, qualifiedName, kind) {
  return `sym:${toPosixPath(posixRelPath)}#${qualifiedName}:${kind}`;
}

export function makeExternalId(specifier) {
  return `ext:${specifier}`;
}

export function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function uniqueSorted(values) {
  return Array.from(new Set(values)).sort(compareStrings);
}

function canonicalizeParams(params) {
  if (!Array.isArray(params) || params.length === 0) return [];
  const out = [];
  for (const p of params) {
    if (!p || typeof p.name !== 'string' || !p.name.trim()) continue;
    const item = { name: p.name.trim() };
    if (typeof p.type === 'string' && p.type.trim().length > 0) {
      item.type = p.type.trim();
    }
    if (p.optional === true) item.optional = true;
    if (p.rest === true) item.rest = true;
    out.push(item);
  }
  return out;
}

function canonicalizeNode(node) {
  if (node.kind === 'file') {
    const out = {
      id: node.id,
      kind: 'file',
      name: node.name,
      path: node.path,
      language: node.language,
      lines: [node.lines[0], node.lines[1]],
      hash: node.hash,
    };
    if (typeof node.docstring === 'string' && node.docstring.trim().length > 0) {
      out.docstring = node.docstring.trim();
    }
    if (node.generated === true) out.generated = true;
    if (node.has_parse_error === true) out.has_parse_error = true;
    return out;
  }

  const out = {
    id: node.id,
    kind: node.kind,
    name: node.name,
    qualified_name: node.qualified_name,
    path: node.path,
    lines: [node.lines[0], node.lines[1]],
    hash: node.hash,
    exported: Boolean(node.exported),
  };

  if (typeof node.signature === 'string' && node.signature.trim().length > 0) {
    out.signature = node.signature.trim();
  }

  const mods = uniqueSorted(
    (node.modifiers || []).filter((m) => typeof m === 'string' && ALLOWED_MODIFIERS.has(m))
  );
  if (mods.length > 0) {
    out.modifiers = mods;
  }

  const typeParams = (node.type_parameters || [])
    .filter((tp) => typeof tp === 'string' && tp.trim().length > 0)
    .map((tp) => tp.trim());
  if (typeParams.length > 0) {
    out.type_parameters = typeParams;
  }

  const params = canonicalizeParams(node.params);
  if (params.length > 0) {
    out.params = params;
  }

  if (typeof node.return_type === 'string' && node.return_type.trim().length > 0) {
    out.return_type = node.return_type.trim();
  }

  if (typeof node.type === 'string' && node.type.trim().length > 0) {
    out.type = node.type.trim();
  }

  const decorators = (node.decorators || [])
    .filter((d) => typeof d === 'string' && d.trim().length > 0)
    .map((d) => d.trim());
  if (decorators.length > 0) {
    out.decorators = decorators;
  }

  if (typeof node.docstring === 'string' && node.docstring.trim().length > 0) {
    out.docstring = node.docstring.trim();
  }

  return out;
}

function canonicalizeEdges(edges) {
  const seen = new Set();
  const deduped = [];

  for (const edge of edges || []) {
    if (!edge || !edge.source || !edge.target || !edge.kind) continue;
    const hasLine = Number.isInteger(edge.line) && edge.line >= 1;
    const key = `${edge.source}\0${edge.target}\0${edge.kind}\0${hasLine ? edge.line : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const out = {
      source: edge.source,
      target: edge.target,
      kind: edge.kind,
    };
    if (hasLine) {
      out.line = edge.line;
    }
    deduped.push(out);
  }

  deduped.sort((a, b) => {
    return (
      compareStrings(a.source, b.source) ||
      compareStrings(a.target, b.target) ||
      compareStrings(a.kind, b.kind) ||
      (a.line ?? 0) - (b.line ?? 0)
    );
  });

  return deduped;
}

function canonicalizeUnresolved(unresolved) {
  const seen = new Set();
  const deduped = [];

  for (const item of unresolved || []) {
    if (!item || !item.source || !item.name || !item.kind) continue;
    const line = Number.isInteger(item.line) && item.line >= 1 ? item.line : 1;
    const key = `${item.source}\0${item.kind}\0${item.name}\0${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      source: item.source,
      name: item.name,
      kind: item.kind,
      line,
    });
  }

  deduped.sort((a, b) => {
    return (
      compareStrings(a.source, b.source) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.name, b.name) ||
      a.line - b.line
    );
  });

  return deduped;
}

export function canonicalizeGraph(graph) {
  const nodes = [...(graph.nodes || [])]
    .map(canonicalizeNode)
    .sort((a, b) => compareStrings(a.id, b.id));

  const out = {};
  if (graph.$schema) out.$schema = graph.$schema;
  out.version = graph.version || GRAPH_VERSION;
  out.snapshot = {
    commit: graph.snapshot?.commit ?? null,
    dirty: Boolean(graph.snapshot?.dirty),
    generated_at: graph.snapshot?.generated_at || new Date().toISOString(),
  };
  out.repo = {
    id: graph.repo?.id || 'unknown',
    name: graph.repo?.name || 'unknown',
  };
  out.nodes = nodes;
  out.edges = canonicalizeEdges(graph.edges);
  out.unresolved = canonicalizeUnresolved(graph.unresolved);
  return out;
}

export function readJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

export function writeCanonicalGraph(filePath, graph) {
  const canonical = canonicalizeGraph(graph);
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(canonical, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, absPath);
  return canonical;
}
