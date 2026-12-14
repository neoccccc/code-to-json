import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalizeTaxonomy, getDefaultTaxonomy } from './taxonomy.mjs';

export const INDEX_VERSION = '0.3';

export const DEFAULT_FACT_CATEGORIES = Object.keys(
  getDefaultTaxonomy().fact_categories
).sort(compareStrings);
export const FACT_CATEGORIES = DEFAULT_FACT_CATEGORIES;

export const FACT_ID_REGEX = /^fact:[a-z][a-z0-9-]*:[a-z0-9]+(-[a-z0-9]+)*$/;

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
 * outer whitespace so moving a function up/down in a file preserves its hash.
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

export function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function uniqueSorted(values) {
  return Array.from(new Set(values)).sort(compareStrings);
}

export function sortObjectKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeysDeep);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      out[key] = sortObjectKeysDeep(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Deterministic content hash of a fact's semantic payload (`statement` + `data`),
 * used to detect whether updating Fact A actually changed its contract/values
 * and whether a linked cross-repo target fact changed.
 */
export function hashFactContent(fact) {
  const payload = JSON.stringify({
    statement: fact.statement || '',
    tags: uniqueSorted(fact.tags || []),
    data: sortObjectKeysDeep(fact.data || {}),
  });
  return sha256Text(payload);
}

/**
 * Extracts all embedded `file:...`, `sym:...`, and `fact:...` IDs referenced
 * anywhere inside a `fact.data` value tree.
 */
export function extractEmbeddedIdsFromData(value) {
  const files = new Set();
  const symbols = new Set();
  const facts = new Set();

  function walk(node) {
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (trimmed.startsWith('file:')) files.add(trimmed);
      else if (trimmed.startsWith('sym:')) symbols.add(trimmed);
      else if (trimmed.startsWith('fact:')) facts.add(trimmed);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === 'object') {
      for (const v of Object.values(node)) walk(v);
    }
  }

  walk(value);
  return {
    files: [...files],
    symbols: [...symbols],
    facts: [...facts],
  };
}

function canonicalizeFile(file) {
  const imports = [...(file.imports || [])]
    .map((imp) => ({
      source: imp.source,
      specifiers: uniqueSorted(imp.specifiers || []),
      resolved_file: imp.resolved_file ?? null,
    }))
    .sort((a, b) => compareStrings(a.source, b.source));

  return {
    id: file.id,
    path: file.path,
    sha256: file.sha256,
    language: file.language,
    lines: file.lines,
    imports,
    exports: uniqueSorted(file.exports || []),
    env_keys: uniqueSorted(file.env_keys || []),
    tags: uniqueSorted(file.tags || []),
    summary: file.summary ?? null,
    details: file.details ? sortObjectKeysDeep(file.details) : null,
    stale: Boolean(file.stale),
  };
}

function canonicalizeSymbol(sym) {
  return {
    id: sym.id,
    file: sym.file,
    name: sym.name,
    qualified_name: sym.qualified_name,
    kind: sym.kind,
    exported: Boolean(sym.exported),
    lines: [sym.lines[0], sym.lines[1]],
    hash: sym.hash,
    signature: sym.signature,
    params: (sym.params || []).map((p) => ({
      name: p.name,
      type: p.type ?? null,
      default: p.default ?? null,
      optional: Boolean(p.optional),
      rest: Boolean(p.rest),
    })),
    return_type: sym.return_type ?? null,
    async: Boolean(sym.async),
    generator: Boolean(sym.generator),
    value: sym.value !== undefined ? sym.value : null,
    docstring: sym.docstring ?? null,
    calls: uniqueSorted(sym.calls || []),
    refs: uniqueSorted(sym.refs || []),
    throws: uniqueSorted(sym.throws || []),
    env_keys: uniqueSorted(sym.env_keys || []),
    branches: Number.isInteger(sym.branches) && sym.branches >= 0 ? sym.branches : 0,
    tags: uniqueSorted(sym.tags || []),
    summary: sym.summary ?? null,
    details: sym.details ? sortObjectKeysDeep(sym.details) : null,
    stale: Boolean(sym.stale),
  };
}

function canonicalizeFact(fact) {
  const links = [...(fact.links || [])]
    .map((lnk) => ({
      repo: lnk.repo,
      target_id: lnk.target_id,
      relation: lnk.relation,
      origin: lnk.origin || 'linked',
      target_hash: lnk.target_hash ?? null,
    }))
    .sort((a, b) =>
      compareStrings(
        `${a.repo}::${a.target_id}::${a.relation}::${a.origin}`,
        `${b.repo}::${b.target_id}::${b.relation}::${b.origin}`
      )
    );

  // Deduplicate identical links
  const dedupedLinks = [];
  const seenLinks = new Set();
  for (const lnk of links) {
    const key = `${lnk.repo}::${lnk.target_id}::${lnk.relation}`;
    if (!seenLinks.has(key)) {
      seenLinks.add(key);
      dedupedLinks.push(lnk);
    }
  }

  const sources = [...(fact.sources || [])]
    .map((src) => ({
      file: src.file,
      symbol: src.symbol ?? null,
      lines: [src.lines[0], src.lines[1]],
    }))
    .sort((a, b) =>
      compareStrings(
        `${a.file}:${String(a.lines[0]).padStart(8, '0')}:${String(a.lines[1]).padStart(8, '0')}:${a.symbol || ''}`,
        `${b.file}:${String(b.lines[0]).padStart(8, '0')}:${String(b.lines[1]).padStart(8, '0')}:${b.symbol || ''}`
      )
    );

  return {
    id: fact.id,
    category: fact.category,
    tags: uniqueSorted(fact.tags || []),
    statement: fact.statement,
    data: sortObjectKeysDeep(fact.data || {}),
    links: dedupedLinks,
    sources,
    stale: Boolean(fact.stale),
    stale_reason: fact.stale ? (fact.stale_reason ?? null) : null,
  };
}

export function canonicalizeIndex(index) {
  const scripts = {};
  for (const key of Object.keys(index.repo?.scripts || {}).sort(compareStrings)) {
    scripts[key] = index.repo.scripts[key];
  }

  const packages = [...(index.repo?.packages || [])]
    .map((pkg) => ({
      ecosystem: pkg.ecosystem,
      name: pkg.name,
      version: pkg.version ?? null,
      path: pkg.path,
    }))
    .sort((a, b) => compareStrings(`${a.ecosystem}:${a.name}:${a.path}`, `${b.ecosystem}:${b.name}:${b.path}`));

  const dependencies = [...(index.repo?.dependencies || [])]
    .map((dep) => ({
      ecosystem: dep.ecosystem,
      name: dep.name,
      version: dep.version ?? null,
      scope: dep.scope,
      source: dep.source,
      resolved_repo: dep.resolved_repo ?? null,
    }))
    .sort((a, b) =>
      compareStrings(
        `${a.ecosystem}:${a.name}:${a.scope}:${a.source}`,
        `${b.ecosystem}:${b.name}:${b.scope}:${b.source}`
      )
    );

  const out = {};
  if (index.$schema) {
    out.$schema = index.$schema;
  }
  out.version = INDEX_VERSION;
  out.snapshot = {
    commit: index.snapshot?.commit ?? null,
    dirty: Boolean(index.snapshot?.dirty),
    generated_at: index.snapshot?.generated_at || new Date().toISOString(),
  };
  out.taxonomy = canonicalizeTaxonomy(index.taxonomy);
  out.repo = {
    id: index.repo.id,
    name: index.repo.name,
    languages: uniqueSorted(index.repo.languages || []),
    packages,
    dependencies,
    scripts,
  };
  out.files = [...(index.files || [])]
    .map(canonicalizeFile)
    .sort((a, b) => compareStrings(a.id, b.id));
  out.symbols = [...(index.symbols || [])]
    .map(canonicalizeSymbol)
    .sort((a, b) => compareStrings(a.id, b.id));
  out.facts = [...(index.facts || [])]
    .map(canonicalizeFact)
    .sort((a, b) => compareStrings(a.id, b.id));

  return out;
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function writeCanonicalIndex(filePath, index) {
  const canonical = canonicalizeIndex(index);
  const dir = path.dirname(path.resolve(filePath));
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(canonical, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
  return canonical;
}
