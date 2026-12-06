import path from 'node:path';
import { FACT_CATEGORIES, canonicalizeIndex, compareStrings } from './canonical.mjs';

function normalizeTemplateIdentifier(idStr) {
  if (typeof idStr !== 'string') return '';
  const collapsed = idStr.trim().replace(/\$\{[^}]+\}|\{[a-zA-Z0-9_.-]+\}/g, '{*}');
  const staticChars = collapsed.replace(/\{\*\}/g, '').replace(/[^a-zA-Z0-9]/g, '');
  return staticChars.length >= 3 ? collapsed : idStr.trim();
}

function identifiersIntersect(listA, listB) {
  if (!Array.isArray(listA) || !Array.isArray(listB)) return false;
  const exactB = new Set(listB.map((s) => String(s).trim()).filter(Boolean));
  const normB = new Set(listB.map(normalizeTemplateIdentifier).filter(Boolean));

  for (const rawA of listA) {
    const exactA = String(rawA).trim();
    if (!exactA) continue;
    if (exactB.has(exactA)) return true;
    const normA = normalizeTemplateIdentifier(exactA);
    if (normA && normB.has(normA)) return true;
  }
  return false;
}

/**
 * Links an array of `{ key, index }` objects across repositories:
 * 1. Resolves `repo.dependencies[].resolved_repo` via `repo.packages[]`
 * 2. Matches `interface` facts (`role: "consumer"` <-> `role: "provider"`) via `identifiers` and `callback_identifiers`
 * 3. Preserves all `origin: "manual"` links
 */
export function linkLoadedIndexes(entries) {
  const cloned = entries.map((e) => ({
    key: e.key,
    index: structuredClone(e.index),
  }));

  // 1. Map published/workspace packages -> repo.id
  const packageOwnerMap = new Map();
  for (const { index } of cloned) {
    const repoId = index.repo.id;
    for (const pkg of index.repo.packages || []) {
      packageOwnerMap.set(`${pkg.ecosystem}:${pkg.name}`, repoId);
    }
  }

  const packageLinks = [];
  for (const { index } of cloned) {
    const consumerRepoId = index.repo.id;
    for (const dep of index.repo.dependencies || []) {
      const owner = packageOwnerMap.get(`${dep.ecosystem}:${dep.name}`);
      if (owner && owner !== consumerRepoId) {
        dep.resolved_repo = owner;
        packageLinks.push({
          from_repo: consumerRepoId,
          dependency: `${dep.ecosystem}:${dep.name}`,
          to_repo: owner,
        });
      }
    }
  }

  // 2. Keep manual links, reset auto-linked entries among participating repos
  const participatingRepoIds = new Set(cloned.map((c) => c.index.repo.id));
  for (const { index } of cloned) {
    for (const fact of index.facts || []) {
      fact.links = (fact.links || []).filter(
        (lnk) => lnk.origin === 'manual' || !participatingRepoIds.has(lnk.repo)
      );
    }
  }

  // Collect providers and consumers across repos
  const providers = [];
  const consumers = [];
  for (const { index } of cloned) {
    const repoId = index.repo.id;
    for (const fact of index.facts || []) {
      if (fact.category !== 'interface' || !fact.data) continue;
      if (fact.data.role === 'provider') {
        providers.push({ repoId, fact });
      } else if (fact.data.role === 'consumer') {
        consumers.push({ repoId, fact });
      }
    }
  }

  const matchedFactLinks = [];

  for (const consumer of consumers) {
    const cIds = consumer.fact.data.identifiers || [];
    const cbIds = consumer.fact.data.callback_identifiers || [];

    for (const provider of providers) {
      if (consumer.repoId === provider.repoId) continue;
      const pIds = provider.fact.data.identifiers || [];

      if (identifiersIntersect(cIds, pIds)) {
        consumer.fact.links.push({
          repo: provider.repoId,
          target_id: provider.fact.id,
          relation: 'consumes_from',
          origin: 'linked',
        });
        provider.fact.links.push({
          repo: consumer.repoId,
          target_id: consumer.fact.id,
          relation: 'provided_to',
          origin: 'linked',
        });
        matchedFactLinks.push({
          from: `${consumer.repoId}::${consumer.fact.id}`,
          to: `${provider.repoId}::${provider.fact.id}`,
          relation: 'consumes_from',
        });
      }

      if (cbIds.length > 0 && identifiersIntersect(cbIds, pIds)) {
        consumer.fact.links.push({
          repo: provider.repoId,
          target_id: provider.fact.id,
          relation: 'async_callback_to',
          origin: 'linked',
        });
        provider.fact.links.push({
          repo: consumer.repoId,
          target_id: consumer.fact.id,
          relation: 'async_callback_from',
          origin: 'linked',
        });
        matchedFactLinks.push({
          from: `${consumer.repoId}::${consumer.fact.id}`,
          to: `${provider.repoId}::${provider.fact.id}`,
          relation: 'async_callback_to',
        });
      }
    }
  }

  const unmatchedConsumers = [];
  for (const consumer of consumers) {
    if (!consumer.fact.links || consumer.fact.links.length === 0) {
      unmatchedConsumers.push({
        repo: consumer.repoId,
        fact_id: consumer.fact.id,
        channel: consumer.fact.data.channel,
        identifiers: consumer.fact.data.identifiers || [],
      });
    }
  }

  const updatedEntries = cloned.map((c) => ({
    key: c.key,
    index: canonicalizeIndex(c.index),
  }));

  return {
    entries: updatedEntries,
    report: {
      repos_linked: [...participatingRepoIds].sort(compareStrings),
      package_links: packageLinks,
      interface_links: matchedFactLinks,
      unmatched_consumers: unmatchedConsumers,
    },
  };
}

export function buildStatus(index) {
  const filesTotal = (index.files || []).length;
  const filesSummarized = (index.files || []).filter((f) => Boolean(f.summary)).length;
  const filesStale = (index.files || []).filter((f) => f.stale).length;

  const symbolsTotal = (index.symbols || []).length;
  const symbolsDocumented = (index.symbols || []).filter(
    (s) => Boolean(s.summary || s.docstring || s.value !== null)
  ).length;
  const symbolsStale = (index.symbols || []).filter((s) => s.stale).length;

  const byCategory = {};
  for (const cat of FACT_CATEGORIES) {
    byCategory[cat] = 0;
  }
  let factsStale = 0;
  let crossRepoLinks = 0;
  for (const fact of index.facts || []) {
    byCategory[fact.category] = (byCategory[fact.category] || 0) + 1;
    if (fact.stale) factsStale += 1;
    crossRepoLinks += (fact.links || []).length;
  }

  return {
    repo_id: index.repo?.id,
    commit: index.snapshot?.commit,
    dirty: index.snapshot?.dirty,
    files: {
      total: filesTotal,
      summarized: filesSummarized,
      stale: filesStale,
    },
    symbols: {
      total: symbolsTotal,
      documented: symbolsDocumented,
      stale: symbolsStale,
    },
    facts: {
      total: (index.facts || []).length,
      stale: factsStale,
      by_category: byCategory,
      cross_repo_links: crossRepoLinks,
    },
  };
}

export function buildTodo(index, { limit = 50 } = {}) {
  const staleFacts = (index.facts || [])
    .filter((f) => f.stale)
    .map((f) => ({
      id: f.id,
      category: f.category,
      stale_reason: f.stale_reason,
      sources: f.sources,
    }));

  const filesNeedingAttention = (index.files || []).filter(
    (f) => f.stale || f.summary === null
  );

  const groupedByDir = {};
  for (const f of filesNeedingAttention.slice(0, limit)) {
    const dir = path.posix.dirname(f.path);
    if (!groupedByDir[dir]) groupedByDir[dir] = [];
    groupedByDir[dir].push({
      id: f.id,
      language: f.language,
      lines: f.lines,
      stale: f.stale,
      has_summary: Boolean(f.summary),
      exports: f.exports,
      env_keys: f.env_keys,
    });
  }

  // Prioritize stale symbols, then exported or multi-line functions/classes/methods missing both docstring & summary
  const symbolsNeedingAttention = (index.symbols || [])
    .filter((s) => {
      if (s.stale) return true;
      if (s.summary || s.docstring) return false;
      if (s.value !== null && !s.exported) return false;
      const lineSpan = s.lines[1] - s.lines[0] + 1;
      return s.exported || s.kind !== 'constant' || lineSpan > 2;
    })
    .slice(0, limit)
    .map((s) => ({
      id: s.id,
      file: s.file,
      kind: s.kind,
      exported: s.exported,
      lines: s.lines,
      stale: s.stale,
      signature: s.signature,
    }));

  const missingCategories = FACT_CATEGORIES.filter(
    (cat) => !(index.facts || []).some((f) => f.category === cat)
  );

  return {
    stale_facts: staleFacts,
    files_by_directory: groupedByDir,
    symbols_to_summarize: symbolsNeedingAttention,
    categories_with_zero_facts: missingCategories,
    existing_fact_ids: (index.facts || []).map((f) => f.id),
  };
}

export function queryIndex(index, filters = {}) {
  const {
    section = 'all',
    category = null,
    id = null,
    file = null,
    exportedOnly = false,
    role = null,
    identifier = null,
    search = null,
  } = filters;

  const needle = search ? search.toLowerCase() : null;
  const normFile = file ? (file.startsWith('file:') ? file : `file:${file}`) : null;

  const matchesSearch = (obj) => {
    if (!needle) return true;
    return JSON.stringify(obj).toLowerCase().includes(needle);
  };

  if (section === 'repo') {
    return { snapshot: index.snapshot, repo: index.repo };
  }

  const out = {};

  if (section === 'all' || section === 'repo') {
    out.repo = index.repo;
  }

  if (section === 'all' || section === 'files') {
    out.files = (index.files || []).filter((f) => {
      if (id && f.id !== id) return false;
      if (normFile && f.id !== normFile) return false;
      return matchesSearch(f);
    });
  }

  if (section === 'all' || section === 'symbols') {
    out.symbols = (index.symbols || []).filter((s) => {
      if (id && s.id !== id) return false;
      if (normFile && s.file !== normFile) return false;
      if (exportedOnly && !s.exported) return false;
      return matchesSearch(s);
    });
  }

  if (section === 'all' || section === 'facts') {
    out.facts = (index.facts || []).filter((f) => {
      if (id && f.id !== id) return false;
      if (category && f.category !== category) return false;
      if (normFile && !(f.sources || []).some((src) => src.file === normFile)) return false;
      if (role && f.data?.role !== role) return false;
      if (identifier) {
        const ids = f.data?.identifiers || [];
        const cbIds = f.data?.callback_identifiers || [];
        if (!identifiersIntersect([identifier], [...ids, ...cbIds])) return false;
      }
      return matchesSearch(f);
    });
  }

  return out;
}
