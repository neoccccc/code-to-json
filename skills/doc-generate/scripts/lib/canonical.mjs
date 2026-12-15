import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CONTRACT_SCHEMA_VERSION = '0.1';
export const DOC_LOCK_SCHEMA_VERSION = '0.1';
export const FACT_INDEX_VERSION = '0.3';
export const KEBAB_REGEX = /^[a-z][a-z0-9-]*$/;

export const DEFAULT_FACT_CATEGORIES = ['config', 'data', 'flow', 'interface', 'operations'];
export const DEFAULT_ENTITY_TAGS = [
  'config',
  'data',
  'domain',
  'interface',
  'operations',
  'security',
  'state',
  'utility',
];

export const SYMBOL_KINDS = [
  'function',
  'method',
  'constructor',
  'class',
  'constant',
  'variable',
  'property',
  'interface',
  'type',
  'enum',
  'namespace',
];

export const REPO_SELECTORS = [
  'metadata',
  'packages',
  'scripts',
  'dependencies:all',
  'dependencies:runtime',
  'dependencies:dev',
  'dependencies:peer',
  'dependencies:optional',
  'dependencies:resolved_repo_only',
];

export const REPEAT_BY_VALUES = [
  'none',
  'top_level_dir',
  'fact',
  'fact_channel',
  'entity_tag',
  'package',
  'linked_repo',
];

export const RENDER_TEMPLATES = [
  'table',
  'list',
  'signature_index',
  'scripts_table',
  'dependencies_table',
  'env_table',
  'linked_repo_table',
];

export const MERMAID_TYPES = [
  'flowchart',
  'sequenceDiagram',
  'erDiagram',
  'classDiagram',
  'stateDiagram-v2',
];

export const PROVENANCE_STYLES = ['lockfile_only', 'footnote', 'inline'];

export const SYMBOL_DETAIL_FIELDS = [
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
];

export const FILE_DETAIL_FIELDS = [
  'role',
  'responsibilities',
  'side_effects',
  'internal_flow',
  'notes',
];

export const ALLOWED_RENDER_FIELD_PATHS = {
  repo: {
    exact: new Set([
      'id',
      'name',
      'languages',
      'packages[].name',
      'packages[].ecosystem',
      'packages[].version',
      'packages[].path',
      'dependencies[].name',
      'dependencies[].ecosystem',
      'dependencies[].version',
      'dependencies[].scope',
      'dependencies[].resolved_repo',
    ]),
    prefixes: ['scripts.'],
  },
  facts: {
    exact: new Set([
      'id',
      'category',
      'tags',
      'statement',
      'links[].repo',
      'links[].target_id',
      'links[].relation',
      'sources[].file',
      'sources[].symbol',
    ]),
    prefixes: ['data.'],
  },
  symbols: {
    exact: new Set([
      'id',
      'file',
      'name',
      'qualified_name',
      'kind',
      'exported',
      'signature',
      'return_type',
      'async',
      'generator',
      'value',
      'throws',
      'env_keys',
      'branches',
      'tags',
      'summary',
    ]),
    prefixes: ['details.'],
  },
  files: {
    exact: new Set([
      'id',
      'path',
      'language',
      'lines',
      'exports',
      'env_keys',
      'tags',
      'summary',
    ]),
    prefixes: ['details.'],
  },
};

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

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hashCanonical(obj) {
  return sha256Text(JSON.stringify(sortObjectKeysDeep(obj)));
}

export function readJsonFile(filePath) {
  const abs = path.resolve(filePath);
  const raw = fs.readFileSync(abs, 'utf8');
  return JSON.parse(raw);
}

export function writeJsonFile(filePath, data) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function writeTextFile(filePath, text) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf8');
}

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
      for (const val of Object.values(node)) walk(val);
    }
  }

  walk(value);
  return {
    files: [...files].sort(compareStrings),
    symbols: [...symbols].sort(compareStrings),
    facts: [...facts].sort(compareStrings),
  };
}

function getBuiltinDefaultTaxonomy() {
  const factCategories = {};
  for (const cat of DEFAULT_FACT_CATEGORIES) {
    factCategories[cat] = {
      linkable: cat === 'interface',
    };
  }
  const tagValues = {};
  for (const tag of DEFAULT_ENTITY_TAGS) {
    tagValues[tag] = tag;
  }
  return {
    source: 'builtin:defaults',
    fact_categories: factCategories,
    entity_tags: {
      mode: 'strict',
      values: tagValues,
    },
  };
}

/**
 * Resolves a standalone `fact-taxonomy.json` config into active categories and tags,
 * mirroring `code-to-json`'s `extends_defaults` and `null`-disable semantics.
 */
export function resolveTaxonomyConfig(configPath) {
  const raw = readJsonFile(configPath);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Taxonomy config at '${configPath}' must be a JSON object.`);
  }

  const defaults = getBuiltinDefaultTaxonomy();
  const extendsDefaults = raw.extends_defaults !== false;

  const categories = extendsDefaults ? { ...defaults.fact_categories } : {};
  if (raw.fact_categories && typeof raw.fact_categories === 'object') {
    for (const [cat, def] of Object.entries(raw.fact_categories)) {
      if (def === null) {
        delete categories[cat];
      } else if (def && typeof def === 'object') {
        categories[cat] = {
          linkable: Boolean(def.linkable),
          required_data: def.required_data || {},
          optional_data: def.optional_data || [],
          require_coverage: Array.isArray(def.require_coverage)
            ? def.require_coverage
            : def.require_coverage
              ? [def.require_coverage]
              : [],
        };
      }
    }
  }

  const tagCfg = raw.entity_tags && typeof raw.entity_tags === 'object' ? raw.entity_tags : {};
  const tagExtends =
    typeof tagCfg.extends_defaults === 'boolean' ? tagCfg.extends_defaults : extendsDefaults;
  const tagValues = tagExtends ? { ...defaults.entity_tags.values } : {};
  if (tagCfg.values && typeof tagCfg.values === 'object') {
    for (const [tag, desc] of Object.entries(tagCfg.values)) {
      if (desc === null) {
        delete tagValues[tag];
      } else if (typeof desc === 'string') {
        tagValues[tag] = desc;
      }
    }
  }

  return {
    source: path.basename(configPath),
    fact_categories: categories,
    entity_tags: {
      mode: tagCfg.mode === 'open' ? 'open' : 'strict',
      values: tagValues,
    },
  };
}
