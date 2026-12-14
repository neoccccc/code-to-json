import path from 'node:path';
import {
  INDEX_VERSION,
  canonicalizeIndex,
  extractEmbeddedIdsFromData,
  hashFactContent,
  uniqueSorted,
} from './canonical.mjs';
import {
  KEBAB_NAME_REGEX,
  getFactCategoryNames,
  getTaxonomyFromIndex,
  isValidFactIdForTaxonomy,
  matchesTypeSpec,
  resolveTaxonomy,
  validateResolvedTaxonomy,
} from './taxonomy.mjs';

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

export function validateEntityTags(entityId, tags, taxonomy, { required = false } = {}) {
  const errors = [];
  if (!Array.isArray(tags)) {
    errors.push(`${entityId}: tags must be an array of kebab-case strings.`);
    return errors;
  }

  for (const tag of tags) {
    if (!isNonEmptyString(tag) || !KEBAB_NAME_REGEX.test(tag)) {
      errors.push(`${entityId}: invalid tag '${tag}' (must match ${KEBAB_NAME_REGEX}).`);
    }
  }

  if (required && tags.length === 0) {
    errors.push(`${entityId}: tags must be a non-empty string[].`);
  }

  const tagConfig = taxonomy?.entity_tags || {};
  if (tagConfig.mode === 'strict') {
    const allowedMap = tagConfig.values || {};
    const allowedList = Object.keys(allowedMap).sort().join(', ');
    for (const tag of tags) {
      if (isNonEmptyString(tag) && !Object.prototype.hasOwnProperty.call(allowedMap, tag)) {
        errors.push(`${entityId}: unknown tag '${tag}' (allowed: ${allowedList}).`);
      }
    }
  }

  return errors;
}

export function isSchemaFile(file) {
  const lowerPath = String(file?.path || '').toLowerCase();
  const ext = path.posix.extname(lowerPath);
  return (
    ext === '.sql' ||
    ext === '.prisma' ||
    ext === '.graphql' ||
    ext === '.gql' ||
    ext === '.proto' ||
    lowerPath.endsWith('.schema.json')
  );
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isScriptCoveredByCommands(scriptName, scriptCmd, commands) {
  const escaped = escapeRegExp(scriptName);
  const cmdInvokeRegex = new RegExp(`(?:^|\\s)(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?${escaped}(?:\\s|$)`);

  if (isPlainObject(commands)) {
    if (Object.prototype.hasOwnProperty.call(commands, scriptName)) {
      return true;
    }
    for (const val of Object.values(commands)) {
      if (typeof val !== 'string') continue;
      const trimmed = val.trim();
      if (trimmed === scriptCmd.trim() || cmdInvokeRegex.test(trimmed)) {
        return true;
      }
    }
    return false;
  }

  if (Array.isArray(commands)) {
    for (const entry of commands) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (trimmed === scriptName || trimmed === scriptCmd.trim() || cmdInvokeRegex.test(trimmed)) {
        return true;
      }
    }
  }

  return false;
}

export function computeCompletenessGaps(index) {
  const taxonomy = getTaxonomyFromIndex(index);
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

  const untaggedFiles = files.filter(
    (f) =>
      fileRequiresSummary(f) &&
      taxonomy.entity_tags?.required_on_files &&
      validateEntityTags(f.id, f.tags || [], taxonomy, { required: true }).length > 0
  );

  const untaggedSymbols = symbols.filter(
    (s) =>
      symbolRequiresSummary(s) &&
      taxonomy.entity_tags?.required_on_symbols &&
      validateEntityTags(s.id, s.tags || [], taxonomy, { required: true }).length > 0
  );

  const categoriesWithRule = (rule) =>
    new Set(
      Object.entries(taxonomy.fact_categories || {})
        .filter(([, def]) => Array.isArray(def.require_coverage) && def.require_coverage.includes(rule))
        .map(([cat]) => cat)
    );

  // 1. Collect all `process.env.<KEY>` keys read in code vs documented in `env_keys`-coverage facts
  const envCategories = categoriesWithRule('env_keys');
  let uncoveredEnvKeys = [];
  if (envCategories.size > 0) {
    const allEnvKeys = new Map(); // envKey -> Set<filePath>
    for (const f of files) {
      for (const k of f.env_keys || []) {
        if (!allEnvKeys.has(k)) allEnvKeys.set(k, new Set());
        allEnvKeys.get(k).add(f.path);
      }
    }
    const documentedConfigKeys = new Set();
    for (const fact of facts) {
      if (envCategories.has(fact.category) && Array.isArray(fact.data?.keys)) {
        for (const k of fact.data.keys) {
          documentedConfigKeys.add(String(k).trim());
        }
      }
    }
    uncoveredEnvKeys = [...allEnvKeys.keys()]
      .filter((k) => !documentedConfigKeys.has(k))
      .sort()
      .map((k) => ({ key: k, files: [...allEnvKeys.get(k)].sort() }));
  }

  // 2. Collect all `repo.scripts` vs `scripts`-coverage facts
  const scriptCategories = categoriesWithRule('scripts');
  const uncoveredScripts = [];
  if (scriptCategories.size > 0) {
    const scriptFacts = facts.filter((f) => scriptCategories.has(f.category));
    for (const [scriptName, scriptCmd] of Object.entries(index.repo?.scripts || {}).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      const covered = scriptFacts.some((fact) =>
        isScriptCoveredByCommands(scriptName, scriptCmd, fact.data?.commands)
      );
      if (!covered) {
        uncoveredScripts.push({ script: scriptName, command: scriptCmd });
      }
    }
  }

  // 3. Collect all non-JS schema files vs `schema_files`-coverage facts
  const schemaCategories = categoriesWithRule('schema_files');
  const uncoveredSchemaFiles = [];
  if (schemaCategories.size > 0) {
    const coveredFileIds = new Set();
    for (const fact of facts) {
      if (!schemaCategories.has(fact.category)) continue;
      for (const src of fact.sources || []) {
        if (src.file) coveredFileIds.add(src.file);
      }
      for (const embFileId of extractEmbeddedIdsFromData(fact.data).files) {
        coveredFileIds.add(embFileId);
      }
    }
    for (const f of files) {
      if (isSchemaFile(f) && !coveredFileIds.has(f.id)) {
        uncoveredSchemaFiles.push({ id: f.id, path: f.path, language: f.language });
      }
    }
    uncoveredSchemaFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  return {
    unsummarizedFiles,
    undocumentedSymbols,
    undetailedFiles,
    undetailedSymbols,
    untaggedFiles,
    untaggedSymbols,
    uncoveredEnvKeys,
    uncoveredScripts,
    uncoveredSchemaFiles,
  };
}

export function validateFactDataByCategory(factId, category, data, taxonomy = null) {
  const activeTaxonomy = taxonomy || getTaxonomyFromIndex(null);
  const errors = [];
  if (!isPlainNonEmptyObject(data)) {
    errors.push(`${factId}: fact.data is required and must be a non-empty object with concrete code values.`);
    return errors;
  }

  const catDef = activeTaxonomy.fact_categories?.[category];
  if (!catDef) {
    const allowed = getFactCategoryNames(activeTaxonomy).join(', ');
    errors.push(`${factId}: unknown category '${category}' (allowed: ${allowed}).`);
    return errors;
  }

  for (const [reqKey, typeSpec] of Object.entries(catDef.required_data || {})) {
    const val = data[reqKey];
    if (val === undefined || val === null || !matchesTypeSpec(val, typeSpec)) {
      errors.push(
        `${factId}: ${category} fact.data.${reqKey} must satisfy '${typeSpec}'.`
      );
    }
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
 * - `file_tags`: `{ "file:src/a.js": ["domain", "interface"] }`
 * - `symbol_summaries`: `{ "sym:src/a.js#fn:function": "Summary..." }`
 * - `symbol_details`: `{ "sym:src/a.js#fn:function": { purpose/behavior, ... } }`
 * - `symbol_tags`: `{ "sym:src/a.js#fn:function": ["domain"] }`
 * - `facts`: `[ { id, category, tags?, statement, data, sources, links? } ]` (upserts by `id`, preserving manual links unless `links` explicitly passed)
 * - `delete_facts`: `[ "fact:..." ]`
 * - `add_links`: `[ { fact_id, repo, target_id, relation, origin?: "manual" } ]`
 * - `mark_fresh`: `[ "file:...", "sym:...", "fact:..." ]`
 */
export function applyPatch(existingIndex, patch, { allowOverwriteFacts = true } = {}) {
  const index = structuredClone(existingIndex);
  const taxonomy = getTaxonomyFromIndex(index);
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

  // 3d. File tags
  for (const [fileId, tags] of Object.entries(patch.file_tags || {})) {
    const file = fileMap.get(fileId);
    if (!file) {
      errors.push(`Unknown file ID in file_tags: '${fileId}'`);
      continue;
    }
    const tagErrors = validateEntityTags(fileId, tags, taxonomy, {
      required: Boolean(taxonomy.entity_tags?.required_on_files) && fileRequiresSummary(file),
    });
    if (tagErrors.length > 0) {
      errors.push(...tagErrors);
      continue;
    }
    file.tags = uniqueSorted(tags);
    file.stale = false;
  }

  // 3e. Symbol tags
  for (const [symId, tags] of Object.entries(patch.symbol_tags || {})) {
    const sym = symbolMap.get(symId);
    if (!sym) {
      errors.push(`Unknown symbol ID in symbol_tags: '${symId}'`);
      continue;
    }
    const tagErrors = validateEntityTags(symId, tags, taxonomy, {
      required: Boolean(taxonomy.entity_tags?.required_on_symbols),
    });
    if (tagErrors.length > 0) {
      errors.push(...tagErrors);
      continue;
    }
    sym.tags = uniqueSorted(tags);
    sym.stale = false;
  }

  // 4. Upsert facts
  for (const incoming of patch.facts || []) {
    if (!incoming || typeof incoming !== 'object') {
      errors.push('Invalid entry in patch.facts: expected object.');
      continue;
    }
    if (!isValidFactIdForTaxonomy(incoming.id, taxonomy)) {
      const allowedCats = getFactCategoryNames(taxonomy).join(', ');
      errors.push(
        `Invalid fact ID '${incoming.id}'. Must match 'fact:<category>:<kebab-slug>' with configured category (${allowedCats}).`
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

    const dataErrors = validateFactDataByCategory(incoming.id, category, incoming.data, taxonomy);
    if (dataErrors.length > 0) {
      errors.push(...dataErrors);
      continue;
    }

    if (incoming.tags !== undefined) {
      const factTagErrors = validateEntityTags(incoming.id, incoming.tags, taxonomy, {
        required: false,
      });
      if (factTagErrors.length > 0) {
        errors.push(...factTagErrors);
        continue;
      }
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
    const mergedTags =
      incoming.tags !== undefined ? uniqueSorted(incoming.tags) : existing?.tags || [];

    const nextFact = {
      id: incoming.id,
      category,
      tags: mergedTags,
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

export function validateIndex(
  index,
  { strict = false, configPath = null, repoRoot = null } = {}
) {
  const errors = [];
  const warnings = [];

  if (!index || typeof index !== 'object') {
    return { ok: false, errors: ['Index root must be an object.'], warnings };
  }

  if (index.version !== INDEX_VERSION) {
    errors.push(`Expected index.version '${INDEX_VERSION}', got '${index.version}'.`);
  }

  errors.push(...validateResolvedTaxonomy(index.taxonomy));
  const taxonomy = getTaxonomyFromIndex(index);

  if (configPath) {
    const expectedTaxonomy = resolveTaxonomy(repoRoot || process.cwd(), configPath, null);
    if (expectedTaxonomy.hash !== index.taxonomy?.hash) {
      errors.push(
        `Index taxonomy hash (${index.taxonomy?.hash || 'missing'}) does not match config '${configPath}' (${expectedTaxonomy.hash}). Run 'sync --config' to update.`
      );
    }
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
    if (file.tags !== undefined) {
      errors.push(...validateEntityTags(file.id, file.tags, taxonomy, { required: false }));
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
    if (sym.tags !== undefined) {
      errors.push(...validateEntityTags(sym.id, sym.tags, taxonomy, { required: false }));
    }

    if (strict && sym.stale) {
      errors.push(`Stale symbol in strict mode: '${sym.id}'.`);
    }
  }

  const factIds = new Set();
  for (const fact of index.facts || []) {
    if (!isValidFactIdForTaxonomy(fact.id, taxonomy)) {
      errors.push(`Invalid fact ID '${fact.id}' for active taxonomy.`);
    }
    if (factIds.has(fact.id)) {
      errors.push(`Duplicate fact ID '${fact.id}'.`);
    }
    factIds.add(fact.id);

    if (!Object.prototype.hasOwnProperty.call(taxonomy.fact_categories || {}, fact.category)) {
      errors.push(`${fact.id}: invalid category '${fact.category}' for active taxonomy.`);
    } else if (fact.id && fact.id.split(':')[1] !== fact.category) {
      errors.push(`${fact.id}: category '${fact.category}' does not match ID prefix.`);
    }

    if (fact.tags !== undefined) {
      errors.push(...validateEntityTags(fact.id, fact.tags, taxonomy, { required: false }));
    }

    if (typeof fact.statement !== 'string' || !fact.statement.trim()) {
      errors.push(`${fact.id}: non-empty statement is required.`);
    }

    errors.push(...validateFactDataByCategory(fact.id, fact.category, fact.data, taxonomy));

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
    if ((index.files || []).length > 0 && (index.facts || []).length === 0) {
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

    if (gaps.untaggedFiles.length > 0) {
      const sample = gaps.untaggedFiles
        .slice(0, 12)
        .map((f) => f.id)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.untaggedFiles.length} code/config file(s) are missing valid tags (${sample}${gaps.untaggedFiles.length > 12 ? ', ...' : ''}).`
      );
    }

    if (gaps.untaggedSymbols.length > 0) {
      const sample = gaps.untaggedSymbols
        .slice(0, 12)
        .map((s) => s.id)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.untaggedSymbols.length} symbol(s) are missing valid tags (${sample}${gaps.untaggedSymbols.length > 12 ? ', ...' : ''}).`
      );
    }

    if (gaps.uncoveredEnvKeys.length > 0) {
      const sample = gaps.uncoveredEnvKeys
        .slice(0, 12)
        .map((e) => `${e.key} (${e.files[0]})`)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.uncoveredEnvKeys.length} process.env key(s) lack a covering fact in facts[] (${sample}${gaps.uncoveredEnvKeys.length > 12 ? ', ...' : ''}).`
      );
    }

    if (gaps.uncoveredScripts.length > 0) {
      const sample = gaps.uncoveredScripts
        .slice(0, 12)
        .map((s) => s.script)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.uncoveredScripts.length} package.json script(s) lack a covering fact in facts[] (${sample}${gaps.uncoveredScripts.length > 12 ? ', ...' : ''}).`
      );
    }

    if (gaps.uncoveredSchemaFiles.length > 0) {
      const sample = gaps.uncoveredSchemaFiles
        .slice(0, 12)
        .map((f) => f.id)
        .join(', ');
      errors.push(
        `Strict completeness gate: ${gaps.uncoveredSchemaFiles.length} schema file(s) lack a covering fact in facts[] (${sample}${gaps.uncoveredSchemaFiles.length > 12 ? ', ...' : ''}).`
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}
