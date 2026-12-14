import path from 'node:path';
import {
  FACT_CATEGORIES,
  FACT_ID_REGEX,
  INDEX_VERSION,
  canonicalizeIndex,
  extractEmbeddedIdsFromData,
  hashFactContent,
  uniqueSorted,
} from './canonical.mjs';

const PROSE_OR_META_LANGUAGES = new Set(['markdown', 'other']);
const FILE_DETAIL_KEYS = new Set(['role', 'responsibilities', 'side_effects', 'internal_flow', 'notes']);
const SYMBOL_DETAIL_KEYS = new Set([
  'purpose',
  'behavior',
  'inputs',
  'outputs',
  'side_effects',
  'errors',
  'edge_cases',
  'fields',
  'state',
  'invariants',
]);
const CALLABLE_SYMBOL_KINDS = new Set(['function', 'method', 'constructor']);
const TYPE_LIKE_SYMBOL_KINDS = new Set(['interface', 'type', 'enum']);
const PURPOSE_ONLY_SYMBOL_KINDS = new Set(['namespace', 'constant', 'variable', 'property']);

export function fileRequiresSummary(file) {
  return !PROSE_OR_META_LANGUAGES.has(file.language || 'other');
}

export function symbolRequiresSummary(_sym) {
  return true;
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isStringArray(val) {
  return Array.isArray(val) && val.every(isNonEmptyString);
}

function isPlainNonEmptyObject(val) {
  return isPlainObject(val) && Object.keys(val).length > 0;
}

function isNonEmptyStringArray(val) {
  return Array.isArray(val) && val.length > 0 && val.every(isNonEmptyString);
}

export function validateFileDetails(file, details) {
  const errors = [];
  if (!isPlainObject(details)) {
    errors.push(`${file.id}: details must be a plain object.`);
    return errors;
  }

  for (const key of Object.keys(details)) {
    if (!FILE_DETAIL_KEYS.has(key)) {
      errors.push(`${file.id}: unknown file detail key '${key}'.`);
    }
  }

  if (!isNonEmptyString(details.role)) {
    errors.push(`${file.id}: details.role must be a non-empty string.`);
  }
  if (!isNonEmptyStringArray(details.responsibilities)) {
    errors.push(`${file.id}: details.responsibilities must be a non-empty string[].`);
  }
  if (details.side_effects !== undefined && !isStringArray(details.side_effects)) {
    errors.push(`${file.id}: details.side_effects must be a string[] of non-empty strings.`);
  }
  if (details.notes !== undefined && !isStringArray(details.notes)) {
    errors.push(`${file.id}: details.notes must be a string[] of non-empty strings.`);
  }
  if (details.internal_flow !== undefined && !isNonEmptyString(details.internal_flow)) {
    errors.push(`${file.id}: details.internal_flow must be a non-empty string.`);
  }

  return errors;
}

export function validateSymbolDetails(sym, details) {
  const errors = [];
  if (!isPlainObject(details)) {
    errors.push(`${sym.id}: details must be a plain object.`);
    return errors;
  }

  for (const key of Object.keys(details)) {
    if (!SYMBOL_DETAIL_KEYS.has(key)) {
      errors.push(`${sym.id}: unknown symbol detail key '${key}'.`);
    }
  }

  for (const key of ['purpose', 'outputs']) {
    if (details[key] !== undefined && !isNonEmptyString(details[key])) {
      errors.push(`${sym.id}: details.${key} must be a non-empty string.`);
    }
  }

  for (const key of ['behavior', 'side_effects', 'errors', 'edge_cases', 'state', 'invariants']) {
    if (details[key] !== undefined && !isStringArray(details[key])) {
      errors.push(`${sym.id}: details.${key} must be a string[] of non-empty strings.`);
    }
  }

  for (const key of ['inputs', 'fields']) {
    if (details[key] !== undefined) {
      if (!isPlainObject(details[key])) {
        errors.push(`${sym.id}: details.${key} must be a plain object mapping names to non-empty strings.`);
      } else {
        for (const [entryKey, entryVal] of Object.entries(details[key])) {
          if (!isNonEmptyString(entryVal)) {
            errors.push(`${sym.id}: details.${key}['${entryKey}'] must be a non-empty string.`);
          }
        }
      }
    }
  }

  if (CALLABLE_SYMBOL_KINDS.has(sym.kind)) {
    if (details.behavior === undefined || (Array.isArray(details.behavior) && details.behavior.length === 0)) {
      errors.push(`${sym.id}: details.behavior must be a non-empty string[] for ${sym.kind}.`);
    } else if (isNonEmptyStringArray(details.behavior)) {
      const lineCount = (sym.lines?.[1] ?? 0) - (sym.lines?.[0] ?? 0) + 1;
      const branches = sym.branches || 0;
      if ((lineCount >= 15 || branches >= 2) && details.behavior.length < 2) {
        errors.push(
          `${sym.id}: details.behavior must have at least 2 items (lines=${lineCount}, branches=${branches}).`
        );
      }
    }

    const params = sym.params || [];
    if (params.length > 0) {
      if (!isPlainObject(details.inputs)) {
        if (details.inputs === undefined) {
          errors.push(`${sym.id}: details.inputs is required when symbol has params.`);
        }
      } else {
        for (const p of params) {
          if (!Object.prototype.hasOwnProperty.call(details.inputs, p.name)) {
            errors.push(`${sym.id}: details.inputs is missing param '${p.name}'.`);
          }
        }
      }
    }

    if ((sym.kind === 'function' || sym.kind === 'method') && details.outputs === undefined) {
      errors.push(`${sym.id}: details.outputs must be a non-empty string for ${sym.kind}.`);
    }

    if (details.side_effects === undefined) {
      errors.push(`${sym.id}: details.side_effects must be a string[] (use [] if pure).`);
    }

    if (details.errors === undefined) {
      errors.push(`${sym.id}: details.errors must be a string[] (use [] if none).`);
    } else if (Array.isArray(details.errors) && (sym.throws || []).length > 0 && details.errors.length < 1) {
      errors.push(
        `${sym.id}: details.errors must be non-empty when symbol throws (${(sym.throws || []).join(', ')}).`
      );
    }
  } else if (TYPE_LIKE_SYMBOL_KINDS.has(sym.kind)) {
    if (details.purpose === undefined) {
      errors.push(`${sym.id}: details.purpose must be a non-empty string for ${sym.kind}.`);
    }
    if (!isPlainNonEmptyObject(details.fields) && !isNonEmptyStringArray(details.invariants)) {
      errors.push(
        `${sym.id}: ${sym.kind} details must include a non-empty 'fields' object or non-empty 'invariants' string[].`
      );
    }
  } else if (sym.kind === 'class') {
    if (details.purpose === undefined) {
      errors.push(`${sym.id}: details.purpose must be a non-empty string for class.`);
    }
    if (details.state === undefined) {
      errors.push(`${sym.id}: details.state must be a string[] (use [] if stateless).`);
    }
  } else if (PURPOSE_ONLY_SYMBOL_KINDS.has(sym.kind)) {
    if (details.purpose === undefined) {
      errors.push(`${sym.id}: details.purpose must be a non-empty string for ${sym.kind}.`);
    }
  }

  const envKeys = sym.env_keys || [];
  if (envKeys.length > 0) {
    const serialized = JSON.stringify(details);
    for (const envKey of envKeys) {
      if (!serialized.includes(envKey)) {
        errors.push(`${sym.id}: details must document env key '${envKey}'.`);
      }
    }
  }

  return errors;
}

export function computeCompletenessGaps(index) {
  const files = index.files || [];
  const symbols = index.symbols || [];
  const facts = index.facts || [];

  const unsummarizedFiles = files.filter(
    (f) => fileRequiresSummary(f) && (!f.summary || !f.summary.trim())
  );

  const undocumentedSymbols = symbols.filter(
    (s) => symbolRequiresSummary(s) && (!s.summary || !s.summary.trim())
  );

  const undetailedFiles = files.filter(
    (f) => fileRequiresSummary(f) && (!f.details || validateFileDetails(f, f.details).length > 0)
  );

  const undetailedSymbols = symbols.filter(
    (s) => symbolRequiresSummary(s) && (!s.details || validateSymbolDetails(s, s.details).length > 0)
  );

  // Collect all `process.env.<KEY>` keys read in code vs documented in `config` facts
  const allEnvKeys = new Map(); // envKey -> Set<filePath>
  for (const f of files) {
    for (const k of f.env_keys || []) {
      if (!allEnvKeys.has(k)) allEnvKeys.set(k, new Set());
      allEnvKeys.get(k).add(f.path);
    }
  }
  const documentedConfigKeys = new Set();
  for (const fact of facts) {
    if (fact.category === 'config' && Array.isArray(fact.data?.keys)) {
      for (const k of fact.data.keys) {
        documentedConfigKeys.add(String(k).trim());
      }
    }
  }
  const uncoveredEnvKeys = [...allEnvKeys.keys()]
    .filter((k) => !documentedConfigKeys.has(k))
    .sort()
    .map((k) => ({ key: k, files: [...allEnvKeys.get(k)].sort() }));

  // Collect all source code directories vs directories cited by at least one `fact`
  const codeDirs = new Map(); // dir -> fileCount
  for (const f of files) {
    if (f.language === 'javascript' || f.language === 'typescript') {
      const dir = path.posix.dirname(f.path);
      codeDirs.set(dir, (codeDirs.get(dir) || 0) + 1);
    }
  }

  const filePathById = new Map(files.map((f) => [f.id, f.path]));
  const coveredDirs = new Set();
  for (const fact of facts) {
    for (const src of fact.sources || []) {
      const p = filePathById.get(src.file);
      if (p) coveredDirs.add(path.posix.dirname(p));
    }
    for (const embFileId of extractEmbeddedIdsFromData(fact.data).files) {
      const p = filePathById.get(embFileId);
      if (p) coveredDirs.add(path.posix.dirname(p));
    }
  }

  const uncoveredDirectories = [...codeDirs.entries()]
    .filter(([dir]) => !coveredDirs.has(dir))
    .map(([dir, codeFileCount]) => ({ directory: dir, code_files: codeFileCount }))
    .sort((a, b) => (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0));

  return {
    unsummarizedFiles,
    undocumentedSymbols,
    undetailedFiles,
    undetailedSymbols,
    uncoveredEnvKeys,
    uncoveredDirectories,
  };
}

export function validateFactDataByCategory(factId, category, data) {
  const errors = [];
  if (!isPlainNonEmptyObject(data)) {
    errors.push(`${factId}: fact.data is required and must be a non-empty object with concrete code values.`);
    return errors;
  }

  switch (category) {
    case 'overview':
      if (!isNonEmptyStringArray(data.entrypoints)) {
        errors.push(`${factId}: overview fact.data must include non-empty 'entrypoints' (string[]).`);
      }
      break;
    case 'architecture':
      if (!isNonEmptyStringArray(data.targets)) {
        errors.push(`${factId}: architecture fact.data must include non-empty 'targets' (string[]).`);
      }
      break;
    case 'interface':
      if (data.role !== 'provider' && data.role !== 'consumer') {
        errors.push(`${factId}: interface fact.data.role must be 'provider' or 'consumer'.`);
      }
      if (typeof data.channel !== 'string' || !data.channel.trim()) {
        errors.push(`${factId}: interface fact.data.channel must be a non-empty string.`);
      }
      if (!isNonEmptyStringArray(data.identifiers)) {
        errors.push(`${factId}: interface fact.data.identifiers must be a non-empty string[].`);
      }
      break;
    case 'data':
      if (typeof data.name !== 'string' || !data.name.trim()) {
        errors.push(`${factId}: data fact.data.name must be a non-empty string.`);
      }
      if (
        !(Array.isArray(data.fields) && data.fields.length > 0) &&
        !isPlainNonEmptyObject(data.fields)
      ) {
        errors.push(`${factId}: data fact.data.fields must be a non-empty array or object.`);
      }
      break;
    case 'flow':
      if (typeof data.trigger !== 'string' || !data.trigger.trim()) {
        errors.push(`${factId}: flow fact.data.trigger must be a non-empty string.`);
      }
      if (!isNonEmptyStringArray(data.steps)) {
        errors.push(`${factId}: flow fact.data.steps must be a non-empty string[].`);
      }
      break;
    case 'config':
      if (!isNonEmptyStringArray(data.keys)) {
        errors.push(`${factId}: config fact.data.keys must be a non-empty string[].`);
      }
      break;
    case 'operations':
      if (
        !isNonEmptyStringArray(data.commands) &&
        !isPlainNonEmptyObject(data.commands)
      ) {
        errors.push(`${factId}: operations fact.data.commands must be a non-empty array or object.`);
      }
      break;
    case 'constraint':
      if (!isNonEmptyStringArray(data.targets)) {
        errors.push(`${factId}: constraint fact.data.targets must be a non-empty string[].`);
      }
      if (!isPlainNonEmptyObject(data.values)) {
        errors.push(`${factId}: constraint fact.data.values must be a non-empty object of concrete values.`);
      }
      break;
    default:
      errors.push(`${factId}: unknown category '${category}'.`);
  }

  return errors;
}

/**
 * Applies an incremental semantic patch to an existing `fact_index.json` without
 * requiring the agent to rewrite the whole file.
 *
 * Supported patch keys:
 * - `file_summaries`: `{ "file:src/a.js": "Summary..." }`
 * - `file_details`: `{ "file:src/a.js": { role, responsibilities, ... } }`
 * - `symbol_summaries`: `{ "sym:src/a.js#fn:function": "Summary..." }`
 * - `symbol_details`: `{ "sym:src/a.js#fn:function": { purpose/behavior, ... } }`
 * - `facts`: `[ { id, category, statement, data, sources, links? } ]` (upserts by `id`, preserving manual links unless `links` explicitly passed)
 * - `delete_facts`: `[ "fact:..." ]`
 * - `add_links`: `[ { fact_id, repo, target_id, relation, origin?: "manual" } ]`
 * - `mark_fresh`: `[ "file:...", "sym:...", "fact:..." ]`
 */
export function applyPatch(existingIndex, patch, { allowOverwriteFacts = true } = {}) {
  const index = structuredClone(existingIndex);
  const errors = [];

  const fileMap = new Map((index.files || []).map((f) => [f.id, f]));
  const symbolMap = new Map((index.symbols || []).map((s) => [s.id, s]));
  const factMap = new Map((index.facts || []).map((f) => [f.id, f]));
  const oldFactHashes = new Map(
    (existingIndex.facts || []).map((f) => [f.id, hashFactContent(f)])
  );
  const changedOrDeletedFactIds = new Set();
  const explicitlyReviewedFactIds = new Set();

  // 1. Delete obsolete facts first
  for (const delId of patch.delete_facts || []) {
    if (factMap.has(delId)) {
      factMap.delete(delId);
      changedOrDeletedFactIds.add(delId);
    }
  }

  // 2. File summaries
  for (const [fileId, summary] of Object.entries(patch.file_summaries || {})) {
    const file = fileMap.get(fileId);
    if (!file) {
      errors.push(`Unknown file ID in file_summaries: '${fileId}'`);
      continue;
    }
    if (!isNonEmptyString(summary)) {
      errors.push(`${fileId}: file_summaries entry must be a non-empty string.`);
      continue;
    }
    file.summary = summary;
    file.stale = false;
  }

  // 3. Symbol summaries
  for (const [symId, summary] of Object.entries(patch.symbol_summaries || {})) {
    const sym = symbolMap.get(symId);
    if (!sym) {
      errors.push(`Unknown symbol ID in symbol_summaries: '${symId}'`);
      continue;
    }
    if (!isNonEmptyString(summary)) {
      errors.push(`${symId}: symbol_summaries entry must be a non-empty string.`);
      continue;
    }
    sym.summary = summary;
    sym.stale = false;
  }

  // 3b. File details
  for (const [fileId, detailsObj] of Object.entries(patch.file_details || {})) {
    const file = fileMap.get(fileId);
    if (!file) {
      errors.push(`Unknown file ID in file_details: '${fileId}'`);
      continue;
    }
    const detailErrors = validateFileDetails(file, detailsObj);
    if (detailErrors.length > 0) {
      errors.push(...detailErrors);
      continue;
    }
    file.details = detailsObj;
    file.stale = false;
  }

  // 3c. Symbol details
  for (const [symId, detailsObj] of Object.entries(patch.symbol_details || {})) {
    const sym = symbolMap.get(symId);
    if (!sym) {
      errors.push(`Unknown symbol ID in symbol_details: '${symId}'`);
      continue;
    }
    const detailErrors = validateSymbolDetails(sym, detailsObj);
    if (detailErrors.length > 0) {
      errors.push(...detailErrors);
      continue;
    }
    sym.details = detailsObj;
    sym.stale = false;
  }

  // 4. Upsert facts
  for (const incoming of patch.facts || []) {
    if (!incoming || typeof incoming !== 'object') {
      errors.push('Invalid entry in patch.facts: expected object.');
      continue;
    }
    if (!FACT_ID_REGEX.test(incoming.id || '')) {
      errors.push(
        `Invalid fact ID '${incoming.id}'. Must match 'fact:<category>:<kebab-slug>'.`
      );
      continue;
    }
    const idCategory = incoming.id.split(':')[1];
    const category = incoming.category || idCategory;
    if (category !== idCategory) {
      errors.push(
        `${incoming.id}: fact.category '${category}' does not match ID prefix '${idCategory}'.`
      );
      continue;
    }

    if (factMap.has(incoming.id) && !allowOverwriteFacts) {
      errors.push(`Fact ID '${incoming.id}' already exists (pass --upsert or update existing).`);
      continue;
    }

    if (!isNonEmptyString(incoming.statement)) {
      errors.push(`${incoming.id}: fact.statement must be a non-empty string.`);
      continue;
    }

    const dataErrors = validateFactDataByCategory(incoming.id, category, incoming.data);
    if (dataErrors.length > 0) {
      errors.push(...dataErrors);
      continue;
    }

    if (!Array.isArray(incoming.sources) || incoming.sources.length === 0) {
      errors.push(`${incoming.id}: fact.sources must be a non-empty array.`);
      continue;
    }

    let sourceErr = false;
    const normalizedSources = [];
    for (const src of incoming.sources) {
      const targetFile = fileMap.get(src.file);
      if (!targetFile) {
        errors.push(`${incoming.id}: unknown source file '${src.file}'.`);
        sourceErr = true;
        continue;
      }
      let lines = src.lines;
      if (src.symbol) {
        const targetSym = symbolMap.get(src.symbol);
        if (!targetSym) {
          errors.push(`${incoming.id}: unknown source symbol '${src.symbol}'.`);
          sourceErr = true;
          continue;
        }
        if (targetSym.file !== src.file) {
          errors.push(
            `${incoming.id}: symbol '${src.symbol}' belongs to '${targetSym.file}', not '${src.file}'.`
          );
          sourceErr = true;
          continue;
        }
        if (!lines) {
          lines = [...targetSym.lines];
        }
      }
      if (!Array.isArray(lines) || lines.length !== 2) {
        errors.push(`${incoming.id}: source for '${src.file}' requires lines: [start, end].`);
        sourceErr = true;
        continue;
      }
      normalizedSources.push({
        file: src.file,
        symbol: src.symbol ?? null,
        lines: [lines[0], lines[1]],
      });
    }
    if (sourceErr) continue;

    let linkErr = false;
    if (incoming.links !== undefined) {
      if (!Array.isArray(incoming.links)) {
        errors.push(`${incoming.id}: fact.links must be an array.`);
        linkErr = true;
      } else {
        for (const lnk of incoming.links) {
          if (
            !isPlainObject(lnk) ||
            !isNonEmptyString(lnk.repo) ||
            !isNonEmptyString(lnk.target_id) ||
            !isNonEmptyString(lnk.relation)
          ) {
            errors.push(
              `${incoming.id}: each entry in fact.links must be an object with non-empty strings repo, target_id, and relation.`
            );
            linkErr = true;
            continue;
          }
          if (lnk.origin !== undefined && lnk.origin !== 'linked' && lnk.origin !== 'manual') {
            errors.push(
              `${incoming.id}: fact.links entry origin must be 'linked' or 'manual'.`
            );
            linkErr = true;
          }
        }
      }
    }
    if (linkErr) continue;

    const existing = factMap.get(incoming.id);
    const preservedLinks = existing ? existing.links || [] : [];
    const mergedLinks = incoming.links !== undefined ? incoming.links : preservedLinks;

    const nextFact = {
      id: incoming.id,
      category,
      statement: incoming.statement,
      data: incoming.data,
      links: mergedLinks,
      sources: normalizedSources,
      stale: false,
      stale_reason: null,
    };

    if (oldFactHashes.has(incoming.id) && oldFactHashes.get(incoming.id) !== hashFactContent(nextFact)) {
      changedOrDeletedFactIds.add(incoming.id);
    }
    explicitlyReviewedFactIds.add(incoming.id);
    factMap.set(incoming.id, nextFact);
  }

  // 5. Add explicit / manual cross-repo links
  for (const linkItem of patch.add_links || []) {
    if (!isPlainObject(linkItem)) {
      errors.push('Invalid entry in add_links: expected object.');
      continue;
    }
    const targetFact = factMap.get(linkItem.fact_id);
    if (!targetFact) {
      errors.push(`Unknown fact_id in add_links: '${linkItem.fact_id}'`);
      continue;
    }
    if (!isNonEmptyString(linkItem.repo) || !isNonEmptyString(linkItem.target_id)) {
      errors.push(
        `Invalid entry in add_links for '${linkItem.fact_id}': repo and target_id must be non-empty strings.`
      );
      continue;
    }
    if (linkItem.relation !== undefined && !isNonEmptyString(linkItem.relation)) {
      errors.push(
        `Invalid entry in add_links for '${linkItem.fact_id}': relation must be a non-empty string.`
      );
      continue;
    }
    if (
      linkItem.origin !== undefined &&
      linkItem.origin !== 'linked' &&
      linkItem.origin !== 'manual'
    ) {
      errors.push(
        `Invalid entry in add_links for '${linkItem.fact_id}': origin must be 'linked' or 'manual'.`
      );
      continue;
    }
    targetFact.links = targetFact.links || [];
    targetFact.links.push({
      repo: linkItem.repo,
      target_id: linkItem.target_id,
      relation: linkItem.relation || 'related_to',
      origin: linkItem.origin || 'manual',
      target_hash: linkItem.target_hash ?? null,
    });
  }

  // 6. Explicit mark_fresh
  for (const id of patch.mark_fresh || []) {
    if (fileMap.has(id)) {
      fileMap.get(id).stale = false;
    } else if (symbolMap.has(id)) {
      symbolMap.get(id).stale = false;
    } else if (factMap.has(id)) {
      const f = factMap.get(id);
      f.stale = false;
      f.stale_reason = null;
      explicitlyReviewedFactIds.add(id);
    } else {
      errors.push(`Unknown ID in mark_fresh: '${id}'`);
    }
  }

  // 7. Validate embedded `file:`, `sym:`, `fact:` references inside `fact.data` across upserted facts
  for (const factId of explicitlyReviewedFactIds) {
    const f = factMap.get(factId);
    if (!f) continue;
    const embedded = extractEmbeddedIdsFromData(f.data);
    for (const fRef of embedded.files) {
      if (!fileMap.has(fRef)) {
        errors.push(`${f.id}: fact.data references unknown file '${fRef}'.`);
      }
    }
    for (const sRef of embedded.symbols) {
      if (!symbolMap.has(sRef)) {
        errors.push(`${f.id}: fact.data references unknown symbol '${sRef}'.`);
      }
    }
    for (const factRef of embedded.facts) {
      if (!factMap.has(factRef)) {
        errors.push(`${f.id}: fact.data references unknown fact '${factRef}'.`);
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, index: existingIndex };
  }

  // 8. Deterministic cascade safety net: if Fact A was deleted or changed its `{statement, data}`,
  // cascade `stale: true` to any downstream Fact B whose `data` references Fact A (unless Fact B was also updated/reviewed in this patch).
  if (changedOrDeletedFactIds.size > 0) {
    const reverseFactDeps = new Map();
    for (const f of factMap.values()) {
      for (const upId of extractEmbeddedIdsFromData(f.data).facts) {
        if (upId === f.id) continue;
        if (!reverseFactDeps.has(upId)) {
          reverseFactDeps.set(upId, new Set());
        }
        reverseFactDeps.get(upId).add(f.id);
      }
    }

    const queue = [...changedOrDeletedFactIds];
    const seen = new Set(queue);
    while (queue.length > 0) {
      const currId = queue.shift();
      for (const depId of reverseFactDeps.get(currId) || []) {
        const depFact = factMap.get(depId);
        if (!depFact) continue;
        if (!explicitlyReviewedFactIds.has(depId)) {
          const reasonTag = factMap.has(currId)
            ? `upstream_fact_updated:${currId}`
            : `deleted_fact:${currId}`;
          const merged = uniqueSorted(
            [...(depFact.stale_reason ? depFact.stale_reason.split(', ') : []), reasonTag].filter(Boolean)
          );
          depFact.stale = true;
          depFact.stale_reason = merged.join(', ');
        }
        if (!seen.has(depId)) {
          seen.add(depId);
          queue.push(depId);
        }
      }
    }
  }

  index.facts = [...factMap.values()];
  return { ok: true, errors: [], index: canonicalizeIndex(index) };
}

export function validateIndex(index, { strict = false } = {}) {
  const errors = [];
  const warnings = [];

  if (!index || typeof index !== 'object') {
    return { ok: false, errors: ['Index root must be an object.'], warnings };
  }

  if (index.version !== INDEX_VERSION) {
    errors.push(`Expected index.version '${INDEX_VERSION}', got '${index.version}'.`);
  }

  if (!index.repo?.id || !index.repo?.name) {
    errors.push('index.repo.id and index.repo.name are required.');
  }

  const fileMap = new Map();
  for (const file of index.files || []) {
    if (!file.id?.startsWith('file:')) {
      errors.push(`Invalid file ID '${file.id}'.`);
    }
    if (fileMap.has(file.id)) {
      errors.push(`Duplicate file ID '${file.id}'.`);
    }
    fileMap.set(file.id, file);
    if (file.details !== null && file.details !== undefined) {
      errors.push(...validateFileDetails(file, file.details));
    }
    if (strict && file.stale) {
      errors.push(`Stale file in strict mode: '${file.id}'.`);
    }
  }

  const symbolMap = new Map();
  for (const sym of index.symbols || []) {
    if (!sym.id?.startsWith('sym:')) {
      errors.push(`Invalid symbol ID '${sym.id}'.`);
    }
    if (symbolMap.has(sym.id)) {
      errors.push(`Duplicate symbol ID '${sym.id}'.`);
    }
    symbolMap.set(sym.id, sym);

    const parentFile = fileMap.get(sym.file);
    if (!parentFile) {
      errors.push(`Symbol '${sym.id}' references missing file '${sym.file}'.`);
    } else {
      const [start, end] = sym.lines || [];
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 1 ||
        end < start ||
        end > Math.max(1, parentFile.lines)
      ) {
        errors.push(
          `Symbol '${sym.id}' has out-of-bounds lines [${start}, ${end}] (file has ${parentFile.lines} lines).`
        );
      }
    }

    if (sym.details !== null && sym.details !== undefined) {
      errors.push(...validateSymbolDetails(sym, sym.details));
    }

    if (strict && sym.stale) {
      errors.push(`Stale symbol in strict mode: '${sym.id}'.`);
    }
  }

  const factIds = new Set();
  for (const fact of index.facts || []) {
    if (!FACT_ID_REGEX.test(fact.id || '')) {
      errors.push(`Invalid fact ID '${fact.id}'.`);
    }
    if (factIds.has(fact.id)) {
      errors.push(`Duplicate fact ID '${fact.id}'.`);
    }
    factIds.add(fact.id);

    if (!FACT_CATEGORIES.includes(fact.category)) {
      errors.push(`${fact.id}: invalid category '${fact.category}'.`);
    } else if (fact.id && fact.id.split(':')[1] !== fact.category) {
      errors.push(`${fact.id}: category '${fact.category}' does not match ID prefix.`);
    }

    if (typeof fact.statement !== 'string' || !fact.statement.trim()) {
      errors.push(`${fact.id}: non-empty statement is required.`);
    }

    errors.push(...validateFactDataByCategory(fact.id, fact.category, fact.data));

    if (!Array.isArray(fact.sources) || fact.sources.length === 0) {
      errors.push(`${fact.id}: at least one source entry is required.`);
    } else {
      for (const src of fact.sources) {
        const srcFile = fileMap.get(src.file);
        if (!srcFile) {
          errors.push(`${fact.id}: source references missing file '${src.file}'.`);
          continue;
        }
        if (src.symbol) {
          const srcSym = symbolMap.get(src.symbol);
          if (!srcSym) {
            errors.push(`${fact.id}: source references missing symbol '${src.symbol}'.`);
          } else if (srcSym.file !== src.file) {
            errors.push(
              `${fact.id}: source symbol '${src.symbol}' does not belong to '${src.file}'.`
            );
          }
        }
        const [sLine, eLine] = src.lines || [];
        const maxLine = Math.max(1, srcFile.lines);
        if (
          !Number.isInteger(sLine) ||
          !Number.isInteger(eLine) ||
          sLine < 1 ||
          eLine < sLine ||
          eLine > maxLine
        ) {
          errors.push(
            `${fact.id}: source lines [${sLine}, ${eLine}] out of bounds for '${src.file}' (1..${maxLine}).`
          );
        }
      }
    }

    if (strict && fact.stale) {
      errors.push(`Stale fact in strict mode: '${fact.id}' (${fact.stale_reason || 'stale'}).`);
    }
  }

  for (const fact of index.facts || []) {
    const embedded = extractEmbeddedIdsFromData(fact.data);
    for (const fRef of embedded.files) {
      if (!fileMap.has(fRef)) {
        errors.push(`${fact.id}: fact.data references missing file '${fRef}'.`);
      }
    }
    for (const sRef of embedded.symbols) {
      if (!symbolMap.has(sRef)) {
        errors.push(`${fact.id}: fact.data references missing symbol '${sRef}'.`);
      }
    }
    for (const factRef of embedded.facts) {
      if (!factIds.has(factRef)) {
        errors.push(`${fact.id}: fact.data references missing fact '${factRef}'.`);
      }
    }
  }

  if (strict) {
    if ((index.facts || []).length === 0) {
      errors.push('Strict validation failed: facts[] is empty.');
    }

    const gaps = computeCompletenessGaps(index);

    if (gaps.unsummarizedFiles.length > 0) {
      const sample = gaps.unsummarizedFiles
        .slice(0, 12)
        .map((f) => f.id)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.unsummarizedFiles.length} code/config file(s) are missing summary (${sample}${gaps.unsummarizedFiles.length > 12 ? ', ...' : ''}).`
      );
    }

    if (gaps.undocumentedSymbols.length > 0) {
      const sample = gaps.undocumentedSymbols
        .slice(0, 12)
        .map((s) => s.id)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.undocumentedSymbols.length} public/private symbol(s) are missing summary (${sample}${gaps.undocumentedSymbols.length > 12 ? ', ...' : ''}).`
      );
    }

    if (gaps.undetailedFiles.length > 0) {
      const sample = gaps.undetailedFiles
        .slice(0, 12)
        .map((f) => {
          const reason = f.details ? validateFileDetails(f, f.details)[0] : 'missing details';
          return `${f.id} (${reason})`;
        })
        .join('; ');
      errors.push(
        `Strict completeness gate: ${gaps.undetailedFiles.length} code/config file(s) are missing or have invalid details (${sample}${gaps.undetailedFiles.length > 12 ? '; ...' : ''}).`
      );
    }

    if (gaps.undetailedSymbols.length > 0) {
      const sample = gaps.undetailedSymbols
        .slice(0, 12)
        .map((s) => {
          const reason = s.details ? validateSymbolDetails(s, s.details)[0] : 'missing details';
          return `${s.id} (${reason})`;
        })
        .join('; ');
      errors.push(
        `Strict completeness gate: ${gaps.undetailedSymbols.length} symbol(s) are missing or have invalid details (${sample}${gaps.undetailedSymbols.length > 12 ? '; ...' : ''}).`
      );
    }

    if (gaps.uncoveredEnvKeys.length > 0) {
      const sample = gaps.uncoveredEnvKeys
        .slice(0, 12)
        .map((e) => `${e.key} (${e.files[0]})`)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.uncoveredEnvKeys.length} process.env key(s) lack a 'config' fact in facts[] (${sample}${gaps.uncoveredEnvKeys.length > 12 ? ', ...' : ''}).`
      );
    }

    if (gaps.uncoveredDirectories.length > 0) {
      const sample = gaps.uncoveredDirectories
        .slice(0, 12)
        .map((d) => `${d.directory} (${d.code_files} files)`)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.uncoveredDirectories.length} source directory/module(s) have 0 facts in facts[] (${sample}${gaps.uncoveredDirectories.length > 12 ? ', ...' : ''}).`
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}
