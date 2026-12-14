import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TAXONOMY_VERSION = '0.1';
export const KEBAB_NAME_REGEX = /^[a-z][a-z0-9-]*$/;
export const FACT_SLUG_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const ALLOWED_COVERAGE_RULES = new Set(['env_keys', 'scripts', 'schema_files']);
const ALLOWED_PRIMITIVE_TYPES = new Set([
  'string',
  'string[]',
  'array',
  'object',
  'boolean',
  'number',
]);

export const DEFAULT_FACT_CATEGORIES = {
  interface: {
    description:
      'External boundaries: HTTP/RPC routes, CLI commands, queues/topics/events, exported SDK/API contracts, or custom infra constructs (provider or consumer).',
    required_data: {
      role: 'enum:provider|consumer',
      channel: 'string',
      identifiers: 'string[]',
    },
    optional_data: ['inputs', 'outputs', 'callback_identifiers', 'values'],
    linkable: true,
    require_coverage: [],
  },
  flow: {
    description:
      'Multi-step end-to-end execution pipelines (request handling, background jobs, callbacks, build/sync pipelines).',
    required_data: {
      trigger: 'string',
      steps: 'string[]',
    },
    optional_data: ['outputs', 'values'],
    linkable: false,
    require_coverage: [],
  },
  config: {
    description:
      'Environment variables (process.env.*), config file keys, defaults, and required runtime settings.',
    required_data: {
      keys: 'string[]',
    },
    optional_data: ['defaults', 'required', 'values'],
    linkable: false,
    require_coverage: ['env_keys'],
  },
  operations: {
    description:
      'Runnable CLI/npm scripts, build/test/lint/deploy/CI workflows, Dockerfiles, and Makefiles.',
    required_data: {
      commands: 'object|string[]',
    },
    optional_data: ['files', 'values'],
    linkable: false,
    require_coverage: ['scripts'],
  },
  data: {
    description:
      'Persistent stores and non-JS/external schemas (DB tables, .sql, .prisma, .graphql, .proto, *.schema.json, DynamoDB/Redis schemas; do not duplicate TS interfaces/types already detailed in symbols[]).',
    required_data: {
      name: 'string',
      fields: 'object|array',
    },
    optional_data: ['format', 'values'],
    linkable: false,
    require_coverage: ['schema_files'],
  },
};

export const DEFAULT_ENTITY_TAGS = {
  required_on_files: true,
  required_on_symbols: true,
  mode: 'strict',
  values: {
    config: 'Configuration loading, environment variables, constants, or runtime settings',
    data: 'Data schemas, persistence, storage access, serialization, or DTOs',
    domain: 'Core business logic, domain rules, and domain models',
    interface:
      'External API endpoints, routes, CLI entrypoints, event/queue handlers, or outbound clients',
    operations: 'Build, test, lint, deploy, CI/CD, container, or tooling scripts',
    security: 'Authentication, authorization, validation, access control, or cryptography',
    state: 'Stateful services, caches, stores, or lifecycle management',
    utility: 'Shared helpers, formatting, logging, parsing, or general-purpose utilities',
  },
};

function compareLocalStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainObj(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isNonEmptyStr(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort(compareLocalStrings)) {
      out[k] = sortDeep(value[k]);
    }
    return out;
  }
  return value;
}

function uniqueSortedLocal(arr) {
  return Array.from(new Set(arr)).sort(compareLocalStrings);
}

/**
 * Validates a type spec string (`enum:a|b` or pipe-separated union of primitives).
 */
export function isValidTypeSpec(spec) {
  if (!isNonEmptyStr(spec)) return false;
  const trimmed = spec.trim();
  if (trimmed.startsWith('enum:')) {
    const opts = trimmed.slice(5).split('|').map((s) => s.trim());
    return opts.length > 0 && opts.every((o) => o.length > 0);
  }
  const parts = trimmed.split('|').map((s) => s.trim());
  return parts.length > 0 && parts.every((p) => ALLOWED_PRIMITIVE_TYPES.has(p));
}

/**
 * Checks whether a runtime value satisfies a taxonomy `required_data` type spec.
 */
export function matchesTypeSpec(value, spec) {
  if (!isValidTypeSpec(spec)) return false;
  const trimmed = spec.trim();
  if (trimmed.startsWith('enum:')) {
    const opts = trimmed.slice(5).split('|').map((s) => s.trim());
    return typeof value === 'string' && opts.includes(value);
  }
  const branches = trimmed.split('|').map((s) => s.trim());
  for (const branch of branches) {
    if (branch === 'string' && typeof value === 'string' && value.trim().length > 0) {
      return true;
    }
    if (
      branch === 'string[]' &&
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((v) => typeof v === 'string' && v.trim().length > 0)
    ) {
      return true;
    }
    if (branch === 'array' && Array.isArray(value) && value.length > 0) {
      return true;
    }
    if (branch === 'object' && isPlainObj(value) && Object.keys(value).length > 0) {
      return true;
    }
    if (branch === 'boolean' && typeof value === 'boolean') {
      return true;
    }
    if (branch === 'number' && typeof value === 'number' && Number.isFinite(value)) {
      return true;
    }
  }
  return false;
}

function normalizeCoverageRules(rawCoverage, contextLabel) {
  if (rawCoverage === undefined || rawCoverage === null) return [];
  const items = Array.isArray(rawCoverage) ? rawCoverage : [rawCoverage];
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string' || !ALLOWED_COVERAGE_RULES.has(item)) {
      throw new Error(
        `${contextLabel}: invalid require_coverage rule '${item}' (allowed: ${[...ALLOWED_COVERAGE_RULES].join(', ')}).`
      );
    }
    out.push(item);
  }
  return uniqueSortedLocal(out);
}

function normalizeCategoryDef(catName, def, contextLabel) {
  if (!isPlainObj(def)) {
    throw new Error(`${contextLabel}: category '${catName}' definition must be an object or null.`);
  }
  if (!isNonEmptyStr(def.description)) {
    throw new Error(`${contextLabel}: category '${catName}' requires a non-empty description.`);
  }
  if (!isPlainObj(def.required_data) || Object.keys(def.required_data).length === 0) {
    throw new Error(
      `${contextLabel}: category '${catName}' requires a non-empty required_data object.`
    );
  }
  const requiredData = {};
  for (const k of Object.keys(def.required_data).sort(compareLocalStrings)) {
    if (!isNonEmptyStr(k)) {
      throw new Error(`${contextLabel}: category '${catName}' has an empty required_data key.`);
    }
    const spec = def.required_data[k];
    if (!isValidTypeSpec(spec)) {
      throw new Error(
        `${contextLabel}: category '${catName}' required_data['${k}'] has invalid type spec '${spec}'.`
      );
    }
    requiredData[k] = spec.trim();
  }

  let optionalData = [];
  if (def.optional_data !== undefined) {
    if (!Array.isArray(def.optional_data) || !def.optional_data.every(isNonEmptyStr)) {
      throw new Error(
        `${contextLabel}: category '${catName}' optional_data must be a string[] of non-empty strings.`
      );
    }
    optionalData = uniqueSortedLocal(def.optional_data.map((s) => s.trim()));
  }

  if (def.linkable !== undefined && typeof def.linkable !== 'boolean') {
    throw new Error(`${contextLabel}: category '${catName}' linkable must be a boolean.`);
  }

  return {
    description: def.description.trim(),
    required_data: requiredData,
    optional_data: optionalData,
    linkable: Boolean(def.linkable),
    require_coverage: normalizeCoverageRules(
      def.require_coverage,
      `${contextLabel} category '${catName}'`
    ),
  };
}

/**
 * Computes a deterministic SHA-256 hash of `{ fact_categories, entity_tags }`.
 */
export function computeTaxonomyHash({ fact_categories, entity_tags }) {
  const payload = JSON.stringify(sortDeep({ fact_categories, entity_tags }));
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function buildCanonicalTaxonomyObject({ version, source, fact_categories, entity_tags }) {
  const sortedCategories = {};
  for (const cat of Object.keys(fact_categories || {}).sort(compareLocalStrings)) {
    const def = fact_categories[cat];
    sortedCategories[cat] = {
      description: def.description,
      required_data: sortDeep(def.required_data || {}),
      optional_data: uniqueSortedLocal(def.optional_data || []),
      linkable: Boolean(def.linkable),
      require_coverage: uniqueSortedLocal(def.require_coverage || []),
    };
  }

  const sortedValues = {};
  for (const tag of Object.keys(entity_tags?.values || {}).sort(compareLocalStrings)) {
    sortedValues[tag] = entity_tags.values[tag];
  }

  const normalizedTags = {
    required_on_files: Boolean(entity_tags?.required_on_files),
    required_on_symbols: Boolean(entity_tags?.required_on_symbols),
    mode: entity_tags?.mode === 'open' ? 'open' : 'strict',
    values: sortedValues,
  };

  return {
    version: version || TAXONOMY_VERSION,
    source: source || 'builtin-default',
    hash: computeTaxonomyHash({
      fact_categories: sortedCategories,
      entity_tags: normalizedTags,
    }),
    fact_categories: sortedCategories,
    entity_tags: normalizedTags,
  };
}

/**
 * Returns the canonicalized built-in Scoped 5 + 8-tag default taxonomy.
 */
export function getDefaultTaxonomy() {
  return buildCanonicalTaxonomyObject({
    version: TAXONOMY_VERSION,
    source: 'builtin-default',
    fact_categories: structuredClone(DEFAULT_FACT_CATEGORIES),
    entity_tags: structuredClone(DEFAULT_ENTITY_TAGS),
  });
}

/**
 * Validates and merges a raw user taxonomy config over defaults (when `extends_defaults` is true).
 */
export function mergeAndValidateTaxonomyConfig(rawConfig, sourceLabel = 'custom-config') {
  if (!isPlainObj(rawConfig)) {
    throw new Error(`Taxonomy config (${sourceLabel}) must be a JSON object.`);
  }
  const extendsDefaults =
    rawConfig.extends_defaults !== undefined ? Boolean(rawConfig.extends_defaults) : true;

  const mergedCategories = extendsDefaults ? structuredClone(DEFAULT_FACT_CATEGORIES) : {};
  if (rawConfig.fact_categories !== undefined) {
    if (!isPlainObj(rawConfig.fact_categories)) {
      throw new Error(`Taxonomy config (${sourceLabel}): fact_categories must be an object.`);
    }
    for (const [catName, def] of Object.entries(rawConfig.fact_categories)) {
      if (!KEBAB_NAME_REGEX.test(catName)) {
        throw new Error(
          `Taxonomy config (${sourceLabel}): category name '${catName}' must match ${KEBAB_NAME_REGEX}.`
        );
      }
      if (def === null) {
        delete mergedCategories[catName];
      } else {
        mergedCategories[catName] = normalizeCategoryDef(
          catName,
          def,
          `Taxonomy config (${sourceLabel})`
        );
      }
    }
  }

  if (Object.keys(mergedCategories).length === 0) {
    throw new Error(
      `Taxonomy config (${sourceLabel}): resolved fact_categories must contain at least 1 category.`
    );
  }

  const rawTags = rawConfig.entity_tags;
  if (rawTags !== undefined && !isPlainObj(rawTags)) {
    throw new Error(`Taxonomy config (${sourceLabel}): entity_tags must be an object.`);
  }
  const tagsObj = rawTags || {};
  const tagsExtendDefaults =
    tagsObj.extends_defaults !== undefined ? Boolean(tagsObj.extends_defaults) : extendsDefaults;

  const requiredOnFiles =
    tagsObj.required_on_files !== undefined
      ? Boolean(tagsObj.required_on_files)
      : DEFAULT_ENTITY_TAGS.required_on_files;
  const requiredOnSymbols =
    tagsObj.required_on_symbols !== undefined
      ? Boolean(tagsObj.required_on_symbols)
      : DEFAULT_ENTITY_TAGS.required_on_symbols;

  const mode = tagsObj.mode !== undefined ? tagsObj.mode : DEFAULT_ENTITY_TAGS.mode;
  if (mode !== 'strict' && mode !== 'open') {
    throw new Error(
      `Taxonomy config (${sourceLabel}): entity_tags.mode must be 'strict' or 'open' (got '${mode}').`
    );
  }

  const mergedTagValues = tagsExtendDefaults ? structuredClone(DEFAULT_ENTITY_TAGS.values) : {};
  if (tagsObj.values !== undefined) {
    if (!isPlainObj(tagsObj.values)) {
      throw new Error(`Taxonomy config (${sourceLabel}): entity_tags.values must be an object.`);
    }
    for (const [tagName, desc] of Object.entries(tagsObj.values)) {
      if (!KEBAB_NAME_REGEX.test(tagName)) {
        throw new Error(
          `Taxonomy config (${sourceLabel}): tag name '${tagName}' must match ${KEBAB_NAME_REGEX}.`
        );
      }
      if (desc === null) {
        delete mergedTagValues[tagName];
      } else if (!isNonEmptyStr(desc)) {
        throw new Error(
          `Taxonomy config (${sourceLabel}): tag '${tagName}' description must be a non-empty string or null.`
        );
      } else {
        mergedTagValues[tagName] = desc.trim();
      }
    }
  }

  if (
    mode === 'strict' &&
    (requiredOnFiles || requiredOnSymbols) &&
    Object.keys(mergedTagValues).length === 0
  ) {
    throw new Error(
      `Taxonomy config (${sourceLabel}): strict entity_tags with required tags must define at least 1 tag in values.`
    );
  }

  return buildCanonicalTaxonomyObject({
    version: isNonEmptyStr(rawConfig.version) ? rawConfig.version.trim() : TAXONOMY_VERSION,
    source: sourceLabel,
    fact_categories: mergedCategories,
    entity_tags: {
      required_on_files: requiredOnFiles,
      required_on_symbols: requiredOnSymbols,
      mode,
      values: mergedTagValues,
    },
  });
}

/**
 * Returns a canonicalized taxonomy object (falling back to defaults if missing).
 */
export function canonicalizeTaxonomy(taxonomy) {
  if (!taxonomy || !isPlainObj(taxonomy)) {
    return getDefaultTaxonomy();
  }
  return buildCanonicalTaxonomyObject({
    version: taxonomy.version || TAXONOMY_VERSION,
    source: taxonomy.source || 'builtin-default',
    fact_categories: taxonomy.fact_categories || {},
    entity_tags: taxonomy.entity_tags || {},
  });
}

/**
 * Validates an already-resolved `index.taxonomy` object.
 */
export function validateResolvedTaxonomy(taxonomy) {
  const errors = [];
  if (!isPlainObj(taxonomy)) {
    errors.push('index.taxonomy must be an object.');
    return errors;
  }
  if (!isNonEmptyStr(taxonomy.version)) {
    errors.push('index.taxonomy.version must be a non-empty string.');
  }
  if (!isNonEmptyStr(taxonomy.source)) {
    errors.push('index.taxonomy.source must be a non-empty string.');
  }
  if (!isPlainObj(taxonomy.fact_categories) || Object.keys(taxonomy.fact_categories).length === 0) {
    errors.push('index.taxonomy.fact_categories must be a non-empty object.');
  } else {
    for (const [catName, def] of Object.entries(taxonomy.fact_categories)) {
      if (!KEBAB_NAME_REGEX.test(catName)) {
        errors.push(`index.taxonomy.fact_categories['${catName}'] has invalid category name.`);
        continue;
      }
      try {
        normalizeCategoryDef(catName, def, 'index.taxonomy');
      } catch (err) {
        errors.push(err.message);
      }
    }
  }

  if (!isPlainObj(taxonomy.entity_tags)) {
    errors.push('index.taxonomy.entity_tags must be an object.');
  } else {
    const et = taxonomy.entity_tags;
    if (typeof et.required_on_files !== 'boolean') {
      errors.push('index.taxonomy.entity_tags.required_on_files must be a boolean.');
    }
    if (typeof et.required_on_symbols !== 'boolean') {
      errors.push('index.taxonomy.entity_tags.required_on_symbols must be a boolean.');
    }
    if (et.mode !== 'strict' && et.mode !== 'open') {
      errors.push("index.taxonomy.entity_tags.mode must be 'strict' or 'open'.");
    }
    if (!isPlainObj(et.values)) {
      errors.push('index.taxonomy.entity_tags.values must be an object.');
    } else {
      for (const [tag, desc] of Object.entries(et.values)) {
        if (!KEBAB_NAME_REGEX.test(tag)) {
          errors.push(`index.taxonomy.entity_tags.values['${tag}'] has invalid tag name.`);
        }
        if (!isNonEmptyStr(desc)) {
          errors.push(
            `index.taxonomy.entity_tags.values['${tag}'] must be a non-empty description string.`
          );
        }
      }
      if (
        et.mode === 'strict' &&
        (et.required_on_files || et.required_on_symbols) &&
        Object.keys(et.values).length === 0
      ) {
        errors.push(
          'index.taxonomy.entity_tags.values must contain at least 1 tag when mode is strict and tags are required.'
        );
      }
    }
  }

  if (errors.length === 0) {
    const expectedHash = computeTaxonomyHash({
      fact_categories: taxonomy.fact_categories,
      entity_tags: taxonomy.entity_tags,
    });
    if (taxonomy.hash !== expectedHash) {
      errors.push(
        `index.taxonomy.hash mismatch (got '${taxonomy.hash}', expected '${expectedHash}').`
      );
    }
  }

  return errors;
}

function toPosixLabel(repoRoot, filePath) {
  const rel = path.relative(repoRoot, filePath).split(path.sep).join('/');
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return filePath.split(path.sep).join('/');
}

/**
 * Resolves the active taxonomy for `scan` / `sync` / `validate --config`:
 * 1. Explicit `configPath` (`--config`)
 * 2. Auto-discovered `<repoRoot>/fact-taxonomy.json` or `<repoRoot>/.fact-index/taxonomy.json`
 * 3. `existingTaxonomy` (preserved on `sync` when no config file is present)
 * 4. Built-in defaults (`getDefaultTaxonomy()`)
 */
export function resolveTaxonomy(repoRoot, configPath = null, existingTaxonomy = null) {
  if (configPath) {
    const resolved = path.resolve(configPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Taxonomy config file not found at '${resolved}'.`);
    }
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const label = repoRoot ? toPosixLabel(repoRoot, resolved) : resolved;
    return mergeAndValidateTaxonomyConfig(raw, label);
  }

  if (repoRoot) {
    const candidates = [
      { abs: path.join(repoRoot, 'fact-taxonomy.json'), label: 'fact-taxonomy.json' },
      { abs: path.join(repoRoot, '.fact-index', 'taxonomy.json'), label: '.fact-index/taxonomy.json' },
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate.abs)) {
        const raw = JSON.parse(fs.readFileSync(candidate.abs, 'utf8'));
        return mergeAndValidateTaxonomyConfig(raw, candidate.label);
      }
    }
  }

  if (existingTaxonomy) {
    return canonicalizeTaxonomy(existingTaxonomy);
  }

  return getDefaultTaxonomy();
}

export function getTaxonomyFromIndex(index) {
  return index?.taxonomy ? canonicalizeTaxonomy(index.taxonomy) : getDefaultTaxonomy();
}

export function isValidFactIdForTaxonomy(factId, taxonomy) {
  if (typeof factId !== 'string') return false;
  const parts = factId.split(':');
  if (parts.length !== 3 || parts[0] !== 'fact') return false;
  const [, category, slug] = parts;
  if (!Object.prototype.hasOwnProperty.call(taxonomy?.fact_categories || {}, category)) {
    return false;
  }
  return FACT_SLUG_REGEX.test(slug);
}

export function getFactCategoryNames(taxonomy) {
  return Object.keys(taxonomy?.fact_categories || {}).sort(compareLocalStrings);
}

export function isLinkableFactCategory(category, taxonomy) {
  return Boolean(taxonomy?.fact_categories?.[category]?.linkable);
}

/**
 * Compares two resolved taxonomies and reports category/tag changes for `sync`.
 */
export function diffTaxonomies(oldTax, newTax) {
  const oldCats = oldTax?.fact_categories || {};
  const newCats = newTax?.fact_categories || {};
  const oldTags = oldTax?.entity_tags || {};
  const newTags = newTax?.entity_tags || {};

  const addedCategories = [];
  const removedCategories = [];
  const changedCategories = [];

  for (const cat of Object.keys(newCats).sort(compareLocalStrings)) {
    if (!Object.prototype.hasOwnProperty.call(oldCats, cat)) {
      addedCategories.push(cat);
    } else {
      const a = JSON.stringify(
        sortDeep({
          required_data: oldCats[cat].required_data,
          linkable: Boolean(oldCats[cat].linkable),
          require_coverage: uniqueSortedLocal(oldCats[cat].require_coverage || []),
        })
      );
      const b = JSON.stringify(
        sortDeep({
          required_data: newCats[cat].required_data,
          linkable: Boolean(newCats[cat].linkable),
          require_coverage: uniqueSortedLocal(newCats[cat].require_coverage || []),
        })
      );
      if (a !== b) {
        changedCategories.push(cat);
      }
    }
  }

  for (const cat of Object.keys(oldCats).sort(compareLocalStrings)) {
    if (!Object.prototype.hasOwnProperty.call(newCats, cat)) {
      removedCategories.push(cat);
    }
  }

  const oldTagKeys = new Set(Object.keys(oldTags.values || {}));
  const newTagKeys = new Set(Object.keys(newTags.values || {}));
  const addedTags = [...newTagKeys].filter((t) => !oldTagKeys.has(t)).sort(compareLocalStrings);
  const removedTags = [...oldTagKeys].filter((t) => !newTagKeys.has(t)).sort(compareLocalStrings);
  const modeChanged =
    (oldTags.mode || 'strict') !== (newTags.mode || 'strict') ||
    Boolean(oldTags.required_on_files) !== Boolean(newTags.required_on_files) ||
    Boolean(oldTags.required_on_symbols) !== Boolean(newTags.required_on_symbols);

  const changed = (oldTax?.hash || null) !== (newTax?.hash || null);

  return {
    changed,
    added_categories: addedCategories,
    removed_categories: removedCategories,
    changed_categories: changedCategories,
    added_tags: addedTags,
    removed_tags: removedTags,
    mode_changed: modeChanged,
  };
}
