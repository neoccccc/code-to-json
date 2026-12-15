import path from 'node:path';
import {
  canonicalizeIndex,
  compareStrings,
  extractEmbeddedIdsFromData,
  hashFactContent,
  uniqueSorted,
} from './canonical.mjs';
import {
  buildNestedClosureSet,
  computeCompletenessGaps,
  fileRequiresSummary,
  getSymbolEnrichmentTier,
  symbolRequiresDetails,
  symbolRequiresSummary,
  validateEntityTags,
  validateFileDetails,
  validateSymbolDetails,
} from './patch-validate.mjs';
import {
  getFactCategoryNames,
  getTaxonomyFromIndex,
  isLinkableFactCategory,
} from './taxonomy.mjs';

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

  // 2. Snapshot previous link hashes before rebuilding auto-links so cross-repo changes cascade `stale: true`
  const participatingRepoIds = new Set(cloned.map((c) => c.index.repo.id));
  const factHashLookup = new Map(); // "<repoId>::<factId>" -> contentHash
  for (const { index } of cloned) {
    for (const fact of index.facts || []) {
      factHashLookup.set(`${index.repo.id}::${fact.id}`, hashFactContent(fact));
    }
  }

  const prevLinkHashesByLocalFact = new Map(); // "<localRepoId>::<localFactId>" -> Map<linkKey, prevHash>
  const crossRepoStaleSet = new Set();

  const markLocalFactStale = (repoId, fact, reason) => {
    const merged = uniqueSorted(
      [...(fact.stale_reason ? fact.stale_reason.split(', ') : []), reason].filter(Boolean)
    );
    fact.stale = true;
    fact.stale_reason = merged.join(', ');
    crossRepoStaleSet.add(`${repoId}::${fact.id}`);
  };

  for (const { index } of cloned) {
    const localRepoId = index.repo.id;
    for (const fact of index.facts || []) {
      const linkHashMap = new Map();
      for (const lnk of fact.links || []) {
        linkHashMap.set(`${lnk.repo}::${lnk.target_id}::${lnk.relation}`, lnk.target_hash ?? null);
      }
      prevLinkHashesByLocalFact.set(`${localRepoId}::${fact.id}`, linkHashMap);

      // Keep manual links (updating/checking their target_hash if target repo is loaded), reset auto-linked entries
      const keptLinks = [];
      for (const lnk of fact.links || []) {
        if (lnk.origin === 'manual') {
          if (participatingRepoIds.has(lnk.repo)) {
            const currentTargetHash = factHashLookup.get(`${lnk.repo}::${lnk.target_id}`) || null;
            if (!currentTargetHash) {
              markLocalFactStale(localRepoId, fact, `linked_target_deleted:${lnk.repo}::${lnk.target_id}`);
            } else {
              if (lnk.target_hash && lnk.target_hash !== currentTargetHash) {
                markLocalFactStale(
                  localRepoId,
                  fact,
                  `linked_repo_fact_changed:${lnk.repo}::${lnk.target_id}`
                );
              }
              lnk.target_hash = currentTargetHash;
            }
          }
          keptLinks.push(lnk);
        } else if (!participatingRepoIds.has(lnk.repo)) {
          keptLinks.push(lnk);
        }
      }
      fact.links = keptLinks;
    }
  }

  // Collect providers and consumers across repos using categories marked `linkable: true`
  const providers = [];
  const consumers = [];
  for (const { index } of cloned) {
    const repoId = index.repo.id;
    const taxonomy = getTaxonomyFromIndex(index);
    for (const fact of index.facts || []) {
      if (!isLinkableFactCategory(fact.category, taxonomy) || !fact.data) continue;
      if (fact.data.role === 'provider') {
        providers.push({ repoId, fact });
      } else if (fact.data.role === 'consumer') {
        consumers.push({ repoId, fact });
      }
    }
  }

  const matchedFactLinks = [];

  const attachAutoLinkWithHashCheck = (fromRepoId, fromFact, toRepoId, toFact, relation) => {
    const currentTargetHash = factHashLookup.get(`${toRepoId}::${toFact.id}`) || null;
    const prevMap = prevLinkHashesByLocalFact.get(`${fromRepoId}::${fromFact.id}`);
    const linkKey = `${toRepoId}::${toFact.id}::${relation}`;
    const prevHash = prevMap ? prevMap.get(linkKey) : null;

    if (prevHash && currentTargetHash && prevHash !== currentTargetHash) {
      markLocalFactStale(fromRepoId, fromFact, `linked_repo_fact_changed:${toRepoId}::${toFact.id}`);
    }

    fromFact.links.push({
      repo: toRepoId,
      target_id: toFact.id,
      relation,
      origin: 'linked',
      target_hash: currentTargetHash,
    });
  };

  for (const consumer of consumers) {
    const cIds = consumer.fact.data.identifiers || [];
    const cbIds = consumer.fact.data.callback_identifiers || [];

    for (const provider of providers) {
      if (consumer.repoId === provider.repoId) continue;
      const pIds = provider.fact.data.identifiers || [];

      if (identifiersIntersect(cIds, pIds)) {
        attachAutoLinkWithHashCheck(
          consumer.repoId,
          consumer.fact,
          provider.repoId,
          provider.fact,
          'consumes_from'
        );
        attachAutoLinkWithHashCheck(
          provider.repoId,
          provider.fact,
          consumer.repoId,
          consumer.fact,
          'provided_to'
        );
        matchedFactLinks.push({
          from: `${consumer.repoId}::${consumer.fact.id}`,
          to: `${provider.repoId}::${provider.fact.id}`,
          relation: 'consumes_from',
        });
      }

      if (cbIds.length > 0 && identifiersIntersect(cbIds, pIds)) {
        attachAutoLinkWithHashCheck(
          consumer.repoId,
          consumer.fact,
          provider.repoId,
          provider.fact,
          'async_callback_to'
        );
        attachAutoLinkWithHashCheck(
          provider.repoId,
          provider.fact,
          consumer.repoId,
          consumer.fact,
          'async_callback_from'
        );
        matchedFactLinks.push({
          from: `${consumer.repoId}::${consumer.fact.id}`,
          to: `${provider.repoId}::${provider.fact.id}`,
          relation: 'async_callback_to',
        });
      }
    }
  }

  // Cascade intra-repo staleness for any fact newly marked stale by cross-repo changes
  for (const { index } of cloned) {
    const repoId = index.repo.id;
    const byId = new Map((index.facts || []).map((f) => [f.id, f]));
    const reverseFactDeps = new Map();
    for (const f of index.facts || []) {
      for (const upId of extractEmbeddedIdsFromData(f.data).facts) {
        if (upId === f.id) continue;
        if (!reverseFactDeps.has(upId)) reverseFactDeps.set(upId, new Set());
        reverseFactDeps.get(upId).add(f.id);
      }
    }
    const queue = (index.facts || []).filter((f) => f.stale).map((f) => f.id);
    const seen = new Set(queue);
    while (queue.length > 0) {
      const currId = queue.shift();
      for (const depId of reverseFactDeps.get(currId) || []) {
        const depFact = byId.get(depId);
        if (!depFact) continue;
        markLocalFactStale(repoId, depFact, `upstream_fact_stale:${currId}`);
        if (!seen.has(depId)) {
          seen.add(depId);
          queue.push(depId);
        }
      }
    }
  }

  const unmatchedConsumers = [];
  for (const consumer of consumers) {
    if (!consumer.fact.links || consumer.fact.links.length === 0) {
      unmatchedConsumers.push({
        repo: consumer.repoId,
        fact_id: consumer.fact.id,
        category: consumer.fact.category,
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
      cross_repo_stale_facts: [...crossRepoStaleSet].sort(compareStrings),
      unmatched_consumers: unmatchedConsumers,
    },
  };
}

export function buildStatus(index) {
  const taxonomy = getTaxonomyFromIndex(index);
  const categoryNames = getFactCategoryNames(taxonomy);
  const files = index.files || [];
  const symbols = index.symbols || [];
  const nestedClosureSet = buildNestedClosureSet(symbols);

  const filesTotal = files.length;
  const filesSummarized = files.filter((f) => Boolean(f.summary && f.summary.trim())).length;
  const filesDetailed = files.filter((f) =>
    Boolean(f.details && validateFileDetails(f, f.details).length === 0)
  ).length;
  const filesTagged = files.filter(
    (f) =>
      !fileRequiresSummary(f) ||
      !taxonomy.entity_tags?.required_on_files ||
      validateEntityTags(f.id, f.tags || [], taxonomy, { required: true }).length === 0
  ).length;
  const filesStale = files.filter((f) => f.stale).length;

  const symbolsTotal = symbols.length;
  const tiers = { full: 0, summary: 0, ast_only: 0 };
  for (const s of symbols) {
    tiers[getSymbolEnrichmentTier(s, nestedClosureSet)] += 1;
  }
  const symbolsDocumented = symbols.filter((s) =>
    Boolean((s.summary && s.summary.trim()) || !symbolRequiresSummary(s, nestedClosureSet))
  ).length;
  const symbolsDetailed = symbols.filter((s) =>
    Boolean(s.details && validateSymbolDetails(s, s.details).length === 0)
  ).length;
  const symbolsTagged = symbols.filter(
    (s) =>
      !symbolRequiresSummary(s, nestedClosureSet) ||
      !taxonomy.entity_tags?.required_on_symbols ||
      validateEntityTags(s.id, s.tags || [], taxonomy, { required: true }).length === 0
  ).length;
  const symbolsStale = symbols.filter((s) => s.stale).length;

  const byCategory = {};
  for (const cat of categoryNames) {
    byCategory[cat] = 0;
  }
  let factsStale = 0;
  let crossRepoLinks = 0;
  for (const fact of index.facts || []) {
    byCategory[fact.category] = (byCategory[fact.category] || 0) + 1;
    if (fact.stale) factsStale += 1;
    crossRepoLinks += (fact.links || []).length;
  }

  const gaps = computeCompletenessGaps(index);

  return {
    repo_id: index.repo?.id,
    commit: index.snapshot?.commit,
    dirty: index.snapshot?.dirty,
    taxonomy: {
      version: taxonomy.version,
      source: taxonomy.source,
      hash: taxonomy.hash,
      fact_categories: categoryNames,
      entity_tags_mode: taxonomy.entity_tags.mode,
      entity_tags_count: Object.keys(taxonomy.entity_tags.values || {}).length,
    },
    files: {
      total: filesTotal,
      summarized: filesSummarized,
      unsummarized_required: gaps.unsummarizedFiles.length,
      detailed: filesDetailed,
      undetailed_required: gaps.undetailedFiles.length,
      tagged: filesTagged,
      untagged_required: gaps.untaggedFiles.length,
      stale: filesStale,
    },
    symbols: {
      total: symbolsTotal,
      tiers,
      documented: symbolsDocumented,
      undocumented_required: gaps.undocumentedSymbols.length,
      detailed: symbolsDetailed,
      undetailed_required: gaps.undetailedSymbols.length,
      tagged: symbolsTagged,
      untagged_required: gaps.untaggedSymbols.length,
      stale: symbolsStale,
    },
    facts: {
      total: (index.facts || []).length,
      stale: factsStale,
      by_category: byCategory,
      cross_repo_links: crossRepoLinks,
      uncovered_env_keys: gaps.uncoveredEnvKeys.length,
      uncovered_scripts: gaps.uncoveredScripts.length,
      uncovered_schema_files: gaps.uncoveredSchemaFiles.length,
    },
  };
}

export function parseShardSpec(shardStr) {
  if (typeof shardStr !== 'string') {
    throw new Error(`Invalid shard '${shardStr}'. Expected '<k>/<N>' (e.g. '1/4').`);
  }
  const match = shardStr.trim().match(/^(\d+)\/(\d+)$/);
  if (!match) {
    throw new Error(`Invalid shard '${shardStr}'. Expected '<k>/<N>' (e.g. '1/4').`);
  }
  const index = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid shard '${shardStr}'. Must satisfy 1 <= k <= N and N >= 1.`);
  }
  return { index, total, label: `${index}/${total}` };
}

function collectAttentionState(index, { dir = null } = {}) {
  const taxonomy = getTaxonomyFromIndex(index);
  const symbols = index.symbols || [];
  const nestedClosureSet = buildNestedClosureSet(symbols);
  const gaps = computeCompletenessGaps(index);

  const normDirPrefix = dir ? dir.replace(/^\.\//, '').replace(/\/+$/, '') : null;
  const matchesDir = (relPath) => {
    if (!normDirPrefix) return true;
    return relPath === normDirPrefix || relPath.startsWith(`${normDirPrefix}/`);
  };

  const symbolsByFileId = new Map();
  for (const s of symbols) {
    const relPath = s.file.replace(/^file:/, '');
    if (!matchesDir(relPath)) continue;

    const tier = getSymbolEnrichmentTier(s, nestedClosureSet);
    const requiresSummary = tier !== 'ast_only';
    const requiresDetails = tier === 'full';

    const needsSummary = requiresSummary && (!s.summary || !s.summary.trim());
    const detailErrors =
      s.details !== null && s.details !== undefined ? validateSymbolDetails(s, s.details) : [];
    const needsDetails = (requiresDetails && !s.details) || detailErrors.length > 0;
    const symTagsRequired = requiresSummary && Boolean(taxonomy.entity_tags?.required_on_symbols);
    const tagErrors = validateEntityTags(s.id, s.tags || [], taxonomy, {
      required: symTagsRequired,
    });
    const needsTags = symTagsRequired && tagErrors.length > 0;
    const isActionableStale = Boolean(s.stale) && (requiresSummary || Boolean(s.summary) || Boolean(s.details));

    if (!(isActionableStale || needsSummary || needsDetails || needsTags)) continue;

    const needs = [];
    if (needsSummary) needs.push('summary');
    if (needsDetails) needs.push('details');
    if (needsTags) needs.push('tags');

    if (!symbolsByFileId.has(s.file)) symbolsByFileId.set(s.file, []);
    const symEntry = {
      id: s.id,
      kind: s.kind,
      exported: Boolean(s.exported),
      lines: s.lines,
      line_count: s.lines[1] - s.lines[0] + 1,
      detail_tier: tier,
      needs,
      signature: s.signature,
    };
    if (s.stale) symEntry.stale = true;
    if ((tier === 'full' || s.stale) && (s.params || []).length > 0) {
      symEntry.params = s.params.map((p) => p.name);
    }
    if (s.return_type) symEntry.return_type = s.return_type;
    if (s.async) symEntry.async = true;
    if (s.generator) symEntry.generator = true;
    if ((s.throws || []).length > 0) symEntry.throws = s.throws;
    if ((s.env_keys || []).length > 0) symEntry.env_keys = s.env_keys;
    if ((s.branches || 0) > 0) symEntry.branches = s.branches;
    if (detailErrors.length > 0) symEntry.detail_errors = detailErrors;
    if (tagErrors.length > 0) symEntry.tag_errors = tagErrors;
    if (s.stale) {
      symEntry.existing_summary = s.summary ?? null;
      symEntry.existing_details = s.details ?? null;
      symEntry.existing_tags = s.tags || [];
    }
    symbolsByFileId.get(s.file).push(symEntry);
  }

  const uncoveredSchemaFileSet = new Set(gaps.uncoveredSchemaFiles.map((f) => f.id));
  const fileMetaById = new Map();

  const filesNeedingAttention = (index.files || []).filter((f) => {
    if (!matchesDir(f.path)) return false;
    const needsFileSummary = fileRequiresSummary(f) && (!f.summary || !f.summary.trim());
    const fileDetailErrors =
      f.details !== null && f.details !== undefined ? validateFileDetails(f, f.details) : [];
    const needsFileDetails = fileRequiresSummary(f) && (!f.details || fileDetailErrors.length > 0);
    const fileTagsRequired =
      fileRequiresSummary(f) && Boolean(taxonomy.entity_tags?.required_on_files);
    const fileTagErrors = validateEntityTags(f.id, f.tags || [], taxonomy, {
      required: fileTagsRequired,
    });
    const needsFileTags = fileTagsRequired && fileTagErrors.length > 0;
    const needsAttention =
      f.stale ||
      needsFileSummary ||
      needsFileDetails ||
      needsFileTags ||
      symbolsByFileId.has(f.id) ||
      uncoveredSchemaFileSet.has(f.id);
    if (needsAttention) {
      fileMetaById.set(f.id, {
        needsFileSummary,
        needsFileDetails,
        fileDetailErrors,
        needsFileTags,
        fileTagErrors,
      });
    }
    return needsAttention;
  });

  return {
    taxonomy,
    nestedClosureSet,
    gaps,
    symbolsByFileId,
    uncoveredSchemaFileSet,
    fileMetaById,
    filesNeedingAttention,
  };
}

export function computeShardAssignments(
  filesNeedingAttention,
  symbolsByFileId,
  fileMetaById,
  shardCount
) {
  const count = Math.max(1, shardCount);
  const buckets = Array.from({ length: count }, (_, idx) => ({
    shardIndex: idx + 1,
    shard: `${idx + 1}/${count}`,
    files: [],
    weight: 0,
    lines: 0,
    full_symbols: 0,
    summary_symbols: 0,
    dirsSet: new Set(),
  }));

  if (filesNeedingAttention.length === 0) {
    return buckets.map(({ dirsSet: _d, ...rest }) => ({ ...rest, dirs: [] }));
  }

  const byDir = new Map();
  let totalWeight = 0;

  for (const f of filesNeedingAttention) {
    const syms = symbolsByFileId.get(f.id) || [];
    const meta = fileMetaById.get(f.id) || {};
    let fullSyms = 0;
    let summarySyms = 0;
    for (const s of syms) {
      if (s.detail_tier === 'full') fullSyms += 1;
      else summarySyms += 1;
    }
    const lines = f.lines || 0;
    const weight = lines + 20 * fullSyms + 6 * summarySyms + (meta.needsFileDetails ? 25 : 0) + 10;
    totalWeight += weight;

    const dir = path.posix.dirname(f.path);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push({ file: f, weight, lines, fullSyms, summarySyms, dir });
  }

  const targetWeight = totalWeight / count;
  const units = [];

  for (const dir of [...byDir.keys()].sort(compareStrings)) {
    const items = byDir.get(dir);
    const dirWeight = items.reduce((acc, item) => acc + item.weight, 0);
    if (dirWeight > targetWeight * 1.1 && items.length > 1) {
      for (const item of items) {
        units.push({
          items: [item],
          weight: item.weight,
          firstPath: item.file.path,
        });
      }
    } else {
      units.push({
        items,
        weight: dirWeight,
        firstPath: items[0].file.path,
      });
    }
  }

  units.sort((a, b) => b.weight - a.weight || compareStrings(a.firstPath, b.firstPath));

  for (const unit of units) {
    let bestBucket = buckets[0];
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].weight < bestBucket.weight) {
        bestBucket = buckets[i];
      }
    }
    for (const item of unit.items) {
      bestBucket.files.push(item.file);
      bestBucket.weight += item.weight;
      bestBucket.lines += item.lines;
      bestBucket.full_symbols += item.fullSyms;
      bestBucket.summary_symbols += item.summarySyms;
      bestBucket.dirsSet.add(item.dir);
    }
  }

  return buckets.map(({ dirsSet, files, ...rest }) => ({
    ...rest,
    files: [...files].sort((a, b) => compareStrings(a.id, b.id)),
    dirs: [...dirsSet].sort(compareStrings),
  }));
}

export function buildPlan(index, { shards = null } = {}) {
  if (shards !== null && shards !== undefined) {
    if (!Number.isInteger(shards) || shards < 1) {
      throw new Error(`Invalid shards count '${shards}'. Expected a positive integer.`);
    }
  }

  const {
    taxonomy,
    nestedClosureSet,
    gaps,
    symbolsByFileId,
    fileMetaById,
    filesNeedingAttention,
  } = collectAttentionState(index);

  const totalFiles = filesNeedingAttention.length;
  const totalLines = filesNeedingAttention.reduce((acc, f) => acc + (f.lines || 0), 0);

  let shardCount;
  if (shards !== null && shards !== undefined) {
    shardCount = shards;
  } else if (totalFiles <= 20) {
    shardCount = 1;
  } else if (totalFiles <= 60) {
    shardCount = Math.min(3, Math.max(2, Math.ceil(totalFiles / 20)));
  } else if (totalFiles <= 150) {
    shardCount = 4;
  } else {
    shardCount = Math.min(8, Math.ceil(totalFiles / 35));
  }
  shardCount = Math.max(1, Math.min(shardCount, Math.max(1, totalFiles)));

  const assignments = computeShardAssignments(
    filesNeedingAttention,
    symbolsByFileId,
    fileMetaById,
    shardCount
  );

  const tiers = { full: 0, summary: 0, ast_only: 0 };
  for (const s of index.symbols || []) {
    tiers[getSymbolEnrichmentTier(s, nestedClosureSet)] += 1;
  }

  return {
    recommended_shards: shardCount,
    total_files: totalFiles,
    total_lines: totalLines,
    symbols: tiers,
    shards: assignments.map((s) => ({
      shard: s.shard,
      files_count: s.files.length,
      lines: s.lines,
      full_symbols: s.full_symbols,
      summary_symbols: s.summary_symbols,
      weight: s.weight,
      dirs: s.dirs,
    })),
    repo_wide_gaps: {
      uncovered_env_keys: gaps.uncoveredEnvKeys,
      uncovered_scripts: gaps.uncoveredScripts,
      uncovered_schema_files: gaps.uncoveredSchemaFiles,
    },
    taxonomy: {
      source: taxonomy.source,
      hash: taxonomy.hash,
      fact_categories: taxonomy.fact_categories,
      entity_tags: taxonomy.entity_tags,
    },
  };
}

export function buildTodo(
  index,
  {
    limit = 25,
    maxLines = 3000,
    dir = null,
    shard = null,
    offset = 0,
    all = false,
    includeTaxonomy = true,
  } = {}
) {
  const {
    taxonomy,
    gaps,
    symbolsByFileId,
    uncoveredSchemaFileSet,
    fileMetaById,
    filesNeedingAttention: allDirFiles,
  } = collectAttentionState(index, { dir });
  const categoryNames = getFactCategoryNames(taxonomy);

  const staleFactList = (index.facts || []).filter((f) => f.stale);
  const staleFactSet = new Set(staleFactList.map((f) => f.id));
  const staleDepsByFact = new Map();
  for (const f of staleFactList) {
    const upStale = extractEmbeddedIdsFromData(f.data).facts.filter(
      (upId) => upId !== f.id && staleFactSet.has(upId)
    );
    staleDepsByFact.set(f.id, upStale);
  }

  const memoDepth = new Map();
  const computeDepth = (factId, visiting = new Set()) => {
    if (memoDepth.has(factId)) return memoDepth.get(factId);
    if (visiting.has(factId)) return 0;
    visiting.add(factId);
    let depth = 0;
    for (const upId of staleDepsByFact.get(factId) || []) {
      depth = Math.max(depth, 1 + computeDepth(upId, visiting));
    }
    visiting.delete(factId);
    memoDepth.set(factId, depth);
    return depth;
  };

  const staleFacts = staleFactList
    .map((f) => ({
      id: f.id,
      category: f.category,
      dependency_depth: computeDepth(f.id),
      stale_reason: f.stale_reason,
      sources: f.sources,
    }))
    .sort((a, b) => a.dependency_depth - b.dependency_depth || compareStrings(a.id, b.id));

  let scopedFiles = allDirFiles;
  let activeShardLabel = null;
  if (shard) {
    const parsedShard = parseShardSpec(shard);
    activeShardLabel = parsedShard.label;
    const assignments = computeShardAssignments(
      allDirFiles,
      symbolsByFileId,
      fileMetaById,
      parsedShard.total
    );
    scopedFiles = assignments[parsedShard.index - 1]?.files || [];
  }

  const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const slicedFiles = safeOffset > 0 ? scopedFiles.slice(safeOffset) : scopedFiles;

  const batchFiles = [];
  let cumLines = 0;
  for (const f of slicedFiles) {
    const fileLines = f.lines || 0;
    if (
      !all &&
      batchFiles.length > 0 &&
      (batchFiles.length >= limit || maxLines <= 0 || cumLines + fileLines > maxLines)
    ) {
      break;
    }
    batchFiles.push(f);
    cumLines += fileLines;
  }

  const groupedByDir = {};
  for (const f of batchFiles) {
    const fDir = path.posix.dirname(f.path);
    if (!groupedByDir[fDir]) groupedByDir[fDir] = [];
    const fileSyms = symbolsByFileId.get(f.id) || [];
    const meta = fileMetaById.get(f.id);

    const needs = [];
    if (meta.needsFileSummary) needs.push('summary');
    if (meta.needsFileDetails) needs.push('details');
    if (meta.needsFileTags) needs.push('tags');
    if (uncoveredSchemaFileSet.has(f.id)) needs.push('schema_fact');

    const fileEntry = {
      id: f.id,
      language: f.language,
      lines: f.lines,
      needs,
      symbols_needing_summary: fileSyms,
    };
    if (f.stale) fileEntry.stale = true;
    if (meta.fileDetailErrors.length > 0) fileEntry.detail_errors = meta.fileDetailErrors;
    if (meta.fileTagErrors.length > 0) fileEntry.tag_errors = meta.fileTagErrors;
    if ((f.exports || []).length > 0) fileEntry.exports = f.exports;
    if ((f.env_keys || []).length > 0) fileEntry.env_keys = f.env_keys;
    if (f.stale) {
      fileEntry.existing_summary = f.summary ?? null;
      fileEntry.existing_details = f.details ?? null;
      fileEntry.existing_tags = f.tags || [];
    }
    groupedByDir[fDir].push(fileEntry);
  }

  const missingCategories = categoryNames.filter(
    (cat) => !(index.facts || []).some((f) => f.category === cat)
  );

  const isComplete =
    staleFacts.length === 0 &&
    gaps.unsummarizedFiles.length === 0 &&
    gaps.undocumentedSymbols.length === 0 &&
    gaps.undetailedFiles.length === 0 &&
    gaps.undetailedSymbols.length === 0 &&
    gaps.untaggedFiles.length === 0 &&
    gaps.untaggedSymbols.length === 0 &&
    gaps.uncoveredEnvKeys.length === 0 &&
    gaps.uncoveredScripts.length === 0 &&
    gaps.uncoveredSchemaFiles.length === 0 &&
    ((index.files || []).length === 0 || (index.facts || []).length > 0);

  const progress = {
    complete: isComplete,
    stale_facts_remaining: staleFacts.length,
    unsummarized_files_remaining: gaps.unsummarizedFiles.length,
    undocumented_symbols_remaining: gaps.undocumentedSymbols.length,
    undetailed_files_remaining: gaps.undetailedFiles.length,
    undetailed_symbols_remaining: gaps.undetailedSymbols.length,
    untagged_files_remaining: gaps.untaggedFiles.length,
    untagged_symbols_remaining: gaps.untaggedSymbols.length,
    uncovered_env_keys_remaining: gaps.uncoveredEnvKeys,
    uncovered_scripts_remaining: gaps.uncoveredScripts,
    uncovered_schema_files_remaining: gaps.uncoveredSchemaFiles,
    files_in_current_batch: batchFiles.length,
    lines_in_current_batch: cumLines,
    total_files_in_queue: scopedFiles.length,
    remaining_after_batch: Math.max(0, slicedFiles.length - batchFiles.length),
  };
  if (activeShardLabel) progress.shard = activeShardLabel;
  if (safeOffset > 0) progress.offset = safeOffset;

  const result = {};
  if (includeTaxonomy) {
    result.taxonomy = {
      source: taxonomy.source,
      hash: taxonomy.hash,
      fact_categories: taxonomy.fact_categories,
      entity_tags: taxonomy.entity_tags,
    };
  }
  result.progress = progress;
  result.stale_facts = staleFacts;
  result.files_by_directory = groupedByDir;
  result.categories_with_zero_facts = missingCategories;
  result.existing_fact_ids = (index.facts || []).map((f) => f.id);
  return result;
}

export function queryIndex(index, filters = {}) {
  const {
    section = 'all',
    category = null,
    tag = null,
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

  const matchesTag = (obj) => {
    if (!tag) return true;
    return Array.isArray(obj.tags) && obj.tags.includes(tag);
  };

  if (section === 'repo') {
    return { snapshot: index.snapshot, repo: index.repo };
  }

  if (section === 'taxonomy') {
    return { taxonomy: getTaxonomyFromIndex(index) };
  }

  const out = {};

  if (section === 'all' || section === 'repo') {
    out.repo = index.repo;
  }

  if (section === 'all' || section === 'files') {
    out.files = (index.files || []).filter((f) => {
      if (id && f.id !== id) return false;
      if (normFile && f.id !== normFile) return false;
      if (!matchesTag(f)) return false;
      return matchesSearch(f);
    });
  }

  if (section === 'all' || section === 'symbols') {
    out.symbols = (index.symbols || []).filter((s) => {
      if (id && s.id !== id) return false;
      if (normFile && s.file !== normFile) return false;
      if (exportedOnly && !s.exported) return false;
      if (!matchesTag(s)) return false;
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
      if (!matchesTag(f)) return false;
      return matchesSearch(f);
    });
  }

  return out;
}
