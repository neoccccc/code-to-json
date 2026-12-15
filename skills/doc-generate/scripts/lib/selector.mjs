import {
  FACT_INDEX_VERSION,
  compareStrings,
  extractEmbeddedIdsFromData,
  hashCanonical,
  uniqueSorted,
} from './canonical.mjs';
import { lintContract } from './validate-lint.mjs';

const CONTAINER_ROOTS = new Set(['src', 'lib', 'app', 'apps', 'packages', 'services']);

export function bucketTopLevelDir(posixPath) {
  const clean = String(posixPath || '').replace(/^\.\//, '');
  if (!clean || !clean.includes('/')) return '.root';
  const parts = clean.split('/');
  if (CONTAINER_ROOTS.has(parts[0]) && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

export function interpolateRepoName(text, index) {
  if (typeof text !== 'string') return '';
  const repoName = index?.repo?.name || index?.repo?.id || 'Repository';
  return text.replace(/\{\{repo\.name\}\}/g, repoName);
}

export function checkTaxonomyCompatibility(contract, indexTaxonomy) {
  const rt = contract.requires_taxonomy || {};
  const reqCats = rt.fact_categories || [];
  const optCats = rt.optional_fact_categories || [];
  const reqTags = rt.entity_tags || [];
  const optTags = rt.optional_entity_tags || [];

  const activeCats = new Set(Object.keys(indexTaxonomy?.fact_categories || {}));
  const activeTags = new Set(Object.keys(indexTaxonomy?.entity_tags?.values || {}));
  const tagMode = indexTaxonomy?.entity_tags?.mode || 'strict';

  const missingReqCats = reqCats.filter((c) => !activeCats.has(c)).sort(compareStrings);
  const missingOptCats = optCats.filter((c) => !activeCats.has(c)).sort(compareStrings);
  const missingReqTags =
    tagMode === 'open'
      ? []
      : reqTags.filter((t) => !activeTags.has(t)).sort(compareStrings);
  const missingOptTags = optTags.filter((t) => !activeTags.has(t)).sort(compareStrings);

  return {
    compatible: missingReqCats.length === 0 && missingReqTags.length === 0,
    index_taxonomy_source: indexTaxonomy?.source || null,
    index_taxonomy_hash: indexTaxonomy?.hash || null,
    tag_mode: tagMode,
    missing_required_categories: missingReqCats,
    missing_optional_categories: missingOptCats,
    missing_required_tags: missingReqTags,
    missing_optional_tags: missingOptTags,
  };
}

function matchesTagFilters(entityTags, filter) {
  const tags = Array.isArray(entityTags) ? entityTags : [];
  const tagSet = new Set(tags);

  if (Array.isArray(filter.tags_any) && filter.tags_any.length > 0) {
    if (!filter.tags_any.some((t) => tagSet.has(t))) return false;
  }
  if (Array.isArray(filter.tags_all) && filter.tags_all.length > 0) {
    if (!filter.tags_all.every((t) => tagSet.has(t))) return false;
  }
  if (Array.isArray(filter.tags_none) && filter.tags_none.length > 0) {
    if (filter.tags_none.some((t) => tagSet.has(t))) return false;
  }
  return true;
}

function selectRepoSlice(repo, repoSelectors) {
  if (!Array.isArray(repoSelectors) || repoSelectors.length === 0 || !repo) {
    return { slice: null, hasData: false };
  }
  const slice = {};
  let hasData = false;

  for (const sel of repoSelectors) {
    if (sel === 'metadata') {
      slice.id = repo.id;
      slice.name = repo.name;
      slice.languages = repo.languages || [];
      hasData = true;
    } else if (sel === 'packages') {
      const pkgs = repo.packages || [];
      slice.packages = pkgs;
      if (pkgs.length > 0) hasData = true;
    } else if (sel === 'scripts') {
      const scripts = repo.scripts || {};
      slice.scripts = scripts;
      if (Object.keys(scripts).length > 0) hasData = true;
    } else if (sel.startsWith('dependencies:')) {
      const mode = sel.slice('dependencies:'.length);
      const allDeps = repo.dependencies || [];
      let filtered = allDeps;
      if (mode === 'resolved_repo_only') {
        filtered = allDeps.filter((d) => Boolean(d.resolved_repo));
      } else if (mode !== 'all') {
        filtered = allDeps.filter((d) => d.scope === mode);
      }
      slice.dependencies = filtered;
      if (filtered.length > 0) hasData = true;
    }
  }

  return { slice, hasData };
}

function selectFacts(facts, filter, indexTaxonomy) {
  if (!filter) return [];
  const catDefs = indexTaxonomy?.fact_categories || {};

  return (facts || []).filter((fact) => {
    if (Array.isArray(filter.categories) && !filter.categories.includes(fact.category)) {
      return false;
    }
    if (filter.linkable_only === true) {
      if (!catDefs[fact.category]?.linkable) return false;
    } else if (filter.linkable_only === false) {
      if (catDefs[fact.category]?.linkable) return false;
    }
    if (filter.role !== undefined && fact.data?.role !== filter.role) {
      return false;
    }
    if (filter.has_links === true && (!Array.isArray(fact.links) || fact.links.length === 0)) {
      return false;
    }
    if (filter.has_links === false && Array.isArray(fact.links) && fact.links.length > 0) {
      return false;
    }
    if (!matchesTagFilters(fact.tags, filter)) {
      return false;
    }
    return true;
  });
}

function selectSymbols(symbols, filter) {
  if (!filter) return [];
  return (symbols || []).filter((sym) => {
    if (filter.exported !== undefined && sym.exported !== filter.exported) {
      return false;
    }
    if (Array.isArray(filter.kinds) && !filter.kinds.includes(sym.kind)) {
      return false;
    }
    if (filter.has_throws === true && (!Array.isArray(sym.throws) || sym.throws.length === 0)) {
      return false;
    }
    if (filter.has_throws === false && Array.isArray(sym.throws) && sym.throws.length > 0) {
      return false;
    }
    if (
      filter.has_env_keys === true &&
      (!Array.isArray(sym.env_keys) || sym.env_keys.length === 0)
    ) {
      return false;
    }
    if (
      filter.has_env_keys === false &&
      Array.isArray(sym.env_keys) &&
      sym.env_keys.length > 0
    ) {
      return false;
    }
    if (
      filter.has_invariants === true &&
      (!Array.isArray(sym.details?.invariants) || sym.details.invariants.length === 0)
    ) {
      return false;
    }
    if (
      filter.has_invariants === false &&
      Array.isArray(sym.details?.invariants) &&
      sym.details.invariants.length > 0
    ) {
      return false;
    }
    if (
      filter.has_side_effects === true &&
      (!Array.isArray(sym.details?.side_effects) || sym.details.side_effects.length === 0)
    ) {
      return false;
    }
    if (
      filter.has_side_effects === false &&
      Array.isArray(sym.details?.side_effects) &&
      sym.details.side_effects.length > 0
    ) {
      return false;
    }
    if (filter.min_branches !== undefined && (sym.branches ?? 0) < filter.min_branches) {
      return false;
    }
    if (!matchesTagFilters(sym.tags, filter)) {
      return false;
    }
    return true;
  });
}

function selectFiles(files, filter) {
  if (!filter) return [];
  return (files || []).filter((file) => {
    if (filter.exclude_non_code === true && ['markdown', 'other'].includes(file.language)) {
      return false;
    }
    if (Array.isArray(filter.languages) && !filter.languages.includes(file.language)) {
      return false;
    }
    if (
      filter.has_env_keys === true &&
      (!Array.isArray(file.env_keys) || file.env_keys.length === 0)
    ) {
      return false;
    }
    if (
      filter.has_env_keys === false &&
      Array.isArray(file.env_keys) &&
      file.env_keys.length > 0
    ) {
      return false;
    }
    if (
      filter.has_side_effects === true &&
      (!Array.isArray(file.details?.side_effects) || file.details.side_effects.length === 0)
    ) {
      return false;
    }
    if (
      filter.has_side_effects === false &&
      Array.isArray(file.details?.side_effects) &&
      file.details.side_effects.length > 0
    ) {
      return false;
    }
    if (!matchesTagFilters(file.tags, filter)) {
      return false;
    }
    return true;
  });
}

function projectDetails(details, allowedFields) {
  if (!details || typeof details !== 'object') return details ?? null;
  if (!Array.isArray(allowedFields) || allowedFields.length === 0) return details;
  const out = {};
  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(details, field)) {
      out[field] = details[field];
    }
  }
  return out;
}

function expandSelection(
  { baseFacts, baseSymbols, baseFiles },
  expandCfg,
  { filesById, symbolsById, factsById, siblingFactMap }
) {
  const factIds = new Set(baseFacts.map((f) => f.id));
  const symbolIds = new Set(baseSymbols.map((s) => s.id));
  const fileIds = new Set(baseFiles.map((f) => f.id));

  const expand = expandCfg || {};

  // 1. follow_data_refs (extracts embedded IDs from fact.data)
  if (expand.follow_data_refs) {
    const queue = [...factIds];
    const seenFacts = new Set(queue);
    while (queue.length > 0) {
      const fId = queue.shift();
      const fact = factsById.get(fId);
      if (!fact) continue;
      const embedded = extractEmbeddedIdsFromData(fact.data);
      for (const id of embedded.files) {
        if (filesById.has(id)) fileIds.add(id);
      }
      for (const id of embedded.symbols) {
        if (symbolsById.has(id)) symbolIds.add(id);
      }
      for (const id of embedded.facts) {
        if (factsById.has(id) && !seenFacts.has(id)) {
          seenFacts.add(id);
          factIds.add(id);
          queue.push(id);
        }
      }
    }
  }

  // 2. follow_sources (hydrates file + symbol entries from matched/expanded facts)
  if (expand.follow_sources) {
    for (const fId of factIds) {
      const fact = factsById.get(fId);
      if (!fact) continue;
      for (const src of fact.sources || []) {
        if (src.file && filesById.has(src.file)) fileIds.add(src.file);
        if (src.symbol && symbolsById.has(src.symbol)) symbolIds.add(src.symbol);
      }
    }
  }

  // Ensure every hydrated symbol's owning file is known if follow_sources or call_depth is active
  if (expand.follow_sources || expand.call_depth > 0) {
    for (const sId of symbolIds) {
      const sym = symbolsById.get(sId);
      if (sym?.file && filesById.has(sym.file)) {
        fileIds.add(sym.file);
      }
    }
  }

  // 3. call_depth (BFS over sym.calls and sym.refs)
  const depth = expand.call_depth ?? 0;
  if (depth > 0) {
    let frontier = [...symbolIds];
    const visited = new Set(frontier);
    for (let hop = 0; hop < depth; hop += 1) {
      const nextFrontier = [];
      for (const sId of frontier) {
        const sym = symbolsById.get(sId);
        if (!sym) continue;
        for (const target of [...(sym.calls || []), ...(sym.refs || [])]) {
          if (typeof target === 'string' && target.startsWith('sym:') && symbolsById.has(target)) {
            if (!visited.has(target)) {
              visited.add(target);
              symbolIds.add(target);
              nextFrontier.push(target);
              const targetSym = symbolsById.get(target);
              if (targetSym?.file && filesById.has(targetSym.file)) {
                fileIds.add(targetSym.file);
              }
            }
          }
        }
      }
      frontier = nextFrontier;
      if (frontier.length === 0) break;
    }
  }

  // 4. follow_links (resolves cross-repo targets when siblingIndexes are provided)
  const linkedFacts = [];
  if (expand.follow_links) {
    const seenLinked = new Set();
    for (const fId of [...factIds].sort(compareStrings)) {
      const fact = factsById.get(fId);
      if (!fact) continue;
      for (const lnk of fact.links || []) {
        const key = `${lnk.repo}::${lnk.target_id}`;
        if (seenLinked.has(key)) continue;
        seenLinked.add(key);
        const remote = siblingFactMap.get(key) || null;
        linkedFacts.push({
          local_fact_id: fId,
          repo: lnk.repo,
          target_id: lnk.target_id,
          relation: lnk.relation,
          target_hash: lnk.target_hash ?? null,
          resolved_fact: remote
            ? {
                id: remote.id,
                category: remote.category,
                statement: remote.statement,
                data: remote.data,
              }
            : null,
        });
      }
    }
  }

  const factsOut = [...factIds]
    .sort(compareStrings)
    .map((id) => factsById.get(id))
    .filter(Boolean);
  const symbolsOut = [...symbolIds]
    .sort(compareStrings)
    .map((id) => symbolsById.get(id))
    .filter(Boolean);
  const filesOut = [...fileIds]
    .sort(compareStrings)
    .map((id) => filesById.get(id))
    .filter(Boolean);

  return {
    facts: factsOut,
    symbols: symbolsOut,
    files: filesOut,
    linked_facts: linkedFacts,
  };
}

function buildInstancePayload(section, instanceData) {
  const symDetailFields = section.select?.symbols?.detail_fields;
  const fileDetailFields = section.select?.files?.detail_fields;

  return {
    repo: instanceData.repoSlice,
    facts: instanceData.facts.map((f) => ({
      id: f.id,
      category: f.category,
      tags: f.tags || [],
      statement: f.statement,
      data: f.data,
      links: f.links || [],
      sources: f.sources || [],
    })),
    symbols: instanceData.symbols.map((s) => ({
      id: s.id,
      file: s.file,
      name: s.name,
      qualified_name: s.qualified_name,
      kind: s.kind,
      exported: s.exported,
      hash: s.hash,
      signature: s.signature,
      params: s.params,
      return_type: s.return_type,
      async: s.async,
      generator: s.generator,
      value: s.value,
      throws: s.throws,
      env_keys: s.env_keys,
      branches: s.branches,
      calls: s.calls,
      refs: s.refs,
      tags: s.tags || [],
      summary: s.summary,
      details: projectDetails(s.details, symDetailFields),
    })),
    files: instanceData.files.map((f) => ({
      id: f.id,
      path: f.path,
      language: f.language,
      lines: f.lines,
      imports: f.imports,
      exports: f.exports,
      env_keys: f.env_keys,
      tags: f.tags || [],
      summary: f.summary,
      details: projectDetails(f.details, fileDetailFields),
    })),
    linked_facts: instanceData.linked_facts,
  };
}

function buildBuckets(section, { repoSlice, hasRepoData, baseFacts, baseSymbols, baseFiles }, index) {
  const repeatBy = section.repeat_by || 'none';
  if (repeatBy === 'none') {
    const anyBase =
      hasRepoData || baseFacts.length > 0 || baseSymbols.length > 0 || baseFiles.length > 0;
    if (!anyBase) return [];
    return [
      {
        group: null,
        repoSlice,
        facts: baseFacts,
        symbols: baseSymbols,
        files: baseFiles,
      },
    ];
  }

  const groups = new Map();
  const ensureGroup = (key) => {
    if (!groups.has(key)) {
      groups.set(key, {
        group: key,
        repoSlice,
        facts: [],
        symbols: [],
        files: [],
      });
    }
    return groups.get(key);
  };

  if (repeatBy === 'top_level_dir') {
    const filesById = new Map((index.files || []).map((f) => [f.id, f]));
    for (const f of baseFiles) {
      ensureGroup(bucketTopLevelDir(f.path)).files.push(f);
    }
    for (const s of baseSymbols) {
      const f = filesById.get(s.file);
      const dir = bucketTopLevelDir(f ? f.path : s.file.replace(/^file:/, ''));
      ensureGroup(dir).symbols.push(s);
    }
    for (const fact of baseFacts) {
      const dirs = uniqueSorted(
        (fact.sources || [])
          .map((src) => filesById.get(src.file)?.path || src.file?.replace(/^file:/, ''))
          .filter(Boolean)
          .map(bucketTopLevelDir)
      );
      for (const d of dirs) ensureGroup(d).facts.push(fact);
    }
  } else if (repeatBy === 'fact') {
    for (const fact of baseFacts) {
      ensureGroup(fact.id).facts.push(fact);
    }
  } else if (repeatBy === 'fact_channel') {
    for (const fact of baseFacts) {
      const channel =
        typeof fact.data?.channel === 'string' && fact.data.channel.trim()
          ? fact.data.channel.trim()
          : 'general';
      ensureGroup(channel).facts.push(fact);
    }
  } else if (repeatBy === 'entity_tag') {
    for (const f of baseFiles) {
      for (const tag of f.tags || []) ensureGroup(tag).files.push(f);
    }
    for (const s of baseSymbols) {
      for (const tag of s.tags || []) ensureGroup(tag).symbols.push(s);
    }
    for (const fact of baseFacts) {
      for (const tag of fact.tags || []) ensureGroup(tag).facts.push(fact);
    }
  } else if (repeatBy === 'package') {
    const pkgs = index.repo?.packages || [];
    for (const pkg of pkgs) {
      const grp = ensureGroup(pkg.name);
      const pkgPrefix =
        !pkg.path || pkg.path === '.' || pkg.path === './'
          ? ''
          : `${pkg.path.replace(/^\.\//, '').replace(/\/+$/, '')}/`;
      grp.files = baseFiles.filter((f) => !pkgPrefix || f.path.startsWith(pkgPrefix));
      grp.symbols = baseSymbols.filter(
        (s) => !pkgPrefix || s.file.replace(/^file:/, '').startsWith(pkgPrefix)
      );
      grp.facts = baseFacts.filter(
        (fact) =>
          !pkgPrefix ||
          (fact.sources || []).some((src) =>
            (src.file || '').replace(/^file:/, '').startsWith(pkgPrefix)
          )
      );
    }
  } else if (repeatBy === 'linked_repo') {
    for (const fact of baseFacts) {
      for (const lnk of fact.links || []) {
        ensureGroup(lnk.repo).facts.push(fact);
      }
    }
    if (repoSlice?.dependencies) {
      for (const dep of repoSlice.dependencies) {
        if (dep.resolved_repo) {
          ensureGroup(dep.resolved_repo);
        }
      }
    }
  }

  return [...groups.keys()].sort(compareStrings).map((k) => groups.get(k));
}

function computeFactDisplayGroups(buckets) {
  const slugCounts = new Map();
  for (const b of buckets) {
    const parts = String(b.group || '').split(':');
    const slug = parts.length >= 3 ? parts.slice(2).join(':') : b.group;
    slugCounts.set(slug, (slugCounts.get(slug) || 0) + 1);
  }

  const out = new Map();
  for (const b of buckets) {
    const parts = String(b.group || '').split(':');
    const slug = parts.length >= 3 ? parts.slice(2).join(':') : b.group;
    if ((slugCounts.get(slug) || 0) > 1 && parts.length >= 3) {
      out.set(b.group, `${parts[1]}:${slug}`);
    } else {
      out.set(b.group, slug);
    }
  }
  return out;
}

function formatHeading(templateHeading, displayGroup, index) {
  let heading = templateHeading;
  if (displayGroup !== null && displayGroup !== undefined) {
    if (heading.includes('{{group}}')) {
      heading = heading.replace(/\{\{group\}\}/g, displayGroup);
    } else {
      heading = `${heading}: ${displayGroup}`;
    }
  }
  return interpolateRepoName(heading, index);
}

/**
 * Evaluates all Level 1 selectors, graph expansions, and `repeat_by` buckets for a
 * Document Contract against a `fact_index.json` (v0.3), returning full payloads and
 * deterministic hashes identical to `doc-contract preview`.
 */
export function selectContractInstances(contract, index, { siblingIndexes = [] } = {}) {
  const lint = lintContract(contract);
  if (!lint.ok) {
    return {
      ok: false,
      contract_id: lint.contract_id,
      contract_hash: lint.contract_hash,
      errors: lint.errors,
      warnings: lint.warnings,
      taxonomy_compatibility: null,
      instances: [],
    };
  }

  if (!index || typeof index !== 'object' || index.version !== FACT_INDEX_VERSION) {
    return {
      ok: false,
      contract_id: lint.contract_id,
      contract_hash: lint.contract_hash,
      errors: [
        `Target index must be fact_index.json version '${FACT_INDEX_VERSION}' (found '${index?.version ?? 'none'}').`,
      ],
      warnings: lint.warnings,
      taxonomy_compatibility: null,
      instances: [],
    };
  }

  const taxonomyCompatibility = checkTaxonomyCompatibility(contract, index.taxonomy);
  const warnings = [...lint.warnings];
  const errors = [];

  if (!taxonomyCompatibility.compatible) {
    if (taxonomyCompatibility.missing_required_categories.length > 0) {
      errors.push(
        `Index taxonomy '${taxonomyCompatibility.index_taxonomy_source}' is missing required fact_categories: ${taxonomyCompatibility.missing_required_categories.join(', ')}.`
      );
    }
    if (taxonomyCompatibility.missing_required_tags.length > 0) {
      errors.push(
        `Index taxonomy '${taxonomyCompatibility.index_taxonomy_source}' is missing required entity_tags: ${taxonomyCompatibility.missing_required_tags.join(', ')}.`
      );
    }
  }

  const indexStaleCount =
    (index.files || []).filter((f) => f.stale).length +
    (index.symbols || []).filter((s) => s.stale).length +
    (index.facts || []).filter((f) => f.stale).length;

  if (indexStaleCount > 0) {
    warnings.push(
      `Target fact_index.json has ${indexStaleCount} stale item(s); run fact-index-update before generating final docs.`
    );
  }

  const filesById = new Map((index.files || []).map((f) => [f.id, f]));
  const symbolsById = new Map((index.symbols || []).map((s) => [s.id, s]));
  const factsById = new Map((index.facts || []).map((f) => [f.id, f]));

  const siblingFactMap = new Map();
  for (const sib of siblingIndexes || []) {
    const repoId = sib?.repo?.id;
    if (!repoId) continue;
    for (const f of sib.facts || []) {
      siblingFactMap.set(`${repoId}::${f.id}`, f);
    }
  }

  const instances = [];
  let totalEstimatedTokens = 0;

  for (const section of contract.sections) {
    const { slice: repoSlice, hasData: hasRepoData } = selectRepoSlice(
      index.repo,
      section.select.repo
    );
    const baseFacts = selectFacts(index.facts, section.select.facts, index.taxonomy);
    const baseSymbols = selectSymbols(index.symbols, section.select.symbols);
    const baseFiles = selectFiles(index.files, section.select.files);

    const buckets = buildBuckets(
      section,
      { repoSlice, hasRepoData, baseFacts, baseSymbols, baseFiles },
      index
    );

    const sectionHash = hashCanonical(section);

    if (buckets.length === 0) {
      let emptyStatus = 'omitted_empty';
      if (section.on_empty === 'placeholder') {
        emptyStatus = 'placeholder_empty';
      } else if (section.on_empty === 'error') {
        emptyStatus = 'error_empty';
        errors.push(
          `Section '${section.id}' matched 0 entities and has on_empty='error'.`
        );
      }
      instances.push({
        instance_id: section.id,
        section_id: section.id,
        section,
        group: null,
        display_group: null,
        heading: interpolateRepoName(section.heading, index),
        level: section.level,
        mode: section.mode,
        on_empty: section.on_empty,
        empty_message: section.empty_message
          ? interpolateRepoName(section.empty_message, index)
          : null,
        allow_manual_blocks: Boolean(section.allow_manual_blocks),
        status: emptyStatus,
        counts: {
          facts: 0,
          symbols: 0,
          files: 0,
          linked_facts: 0,
        },
        matched_ids: [],
        linked_facts: [],
        needs_focus_binding: false,
        section_hash: sectionHash,
        input_hash: hashCanonical({ empty: true }),
        estimated_tokens: 0,
        payload: null,
      });
    } else {
      const factDisplayMap =
        section.repeat_by === 'fact' ? computeFactDisplayGroups(buckets) : null;

      for (const bucket of buckets) {
        const expanded = expandSelection(
          {
            baseFacts: bucket.facts,
            baseSymbols: bucket.symbols,
            baseFiles: bucket.files,
          },
          section.expand,
          { filesById, symbolsById, factsById, siblingFactMap }
        );

        const payload = buildInstancePayload(section, {
          repoSlice: bucket.repoSlice,
          ...expanded,
        });
        const inputHash = hashCanonical(payload);
        const estimatedTokens = Math.ceil(JSON.stringify(payload).length / 4);
        totalEstimatedTokens += estimatedTokens;

        const instanceId =
          bucket.group === null ? section.id : `${section.id}::${bucket.group}`;
        const displayGroup =
          bucket.group === null
            ? null
            : factDisplayMap
              ? factDisplayMap.get(bucket.group)
              : bucket.group;
        const heading = formatHeading(section.heading, displayGroup, index);

        instances.push({
          instance_id: instanceId,
          section_id: section.id,
          section,
          group: bucket.group,
          display_group: displayGroup,
          heading,
          level: section.level,
          mode: section.mode,
          on_empty: section.on_empty,
          empty_message: section.empty_message
            ? interpolateRepoName(section.empty_message, index)
            : null,
          allow_manual_blocks: Boolean(section.allow_manual_blocks),
          status: 'ready',
          counts: {
            facts: expanded.facts.length,
            symbols: expanded.symbols.length,
            files: expanded.files.length,
            linked_facts: expanded.linked_facts.length,
          },
          matched_ids: uniqueSorted([
            ...expanded.facts.map((f) => f.id),
            ...expanded.symbols.map((s) => s.id),
            ...expanded.files.map((f) => f.id),
          ]),
          linked_facts: expanded.linked_facts,
          needs_focus_binding: Boolean(section.focus),
          section_hash: sectionHash,
          input_hash: inputHash,
          estimated_tokens: estimatedTokens,
          payload,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    contract_id: lint.contract_id,
    contract_hash: lint.contract_hash,
    document_title: interpolateRepoName(contract.title, index),
    default_taxonomy_compatible: lint.default_taxonomy_compatible,
    repo_id: index.repo?.id || null,
    index_stale_count: indexStaleCount,
    taxonomy_compatibility: taxonomyCompatibility,
    total_estimated_tokens: totalEstimatedTokens,
    instances,
    errors,
    warnings,
  };
}
