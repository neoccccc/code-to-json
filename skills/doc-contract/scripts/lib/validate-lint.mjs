import {
  ALLOWED_RENDER_FIELD_PATHS,
  CONTRACT_SCHEMA_VERSION,
  DEFAULT_ENTITY_TAGS,
  DEFAULT_FACT_CATEGORIES,
  FACT_INDEX_VERSION,
  FILE_DETAIL_FIELDS,
  KEBAB_REGEX,
  MERMAID_TYPES,
  PROVENANCE_STYLES,
  RENDER_TEMPLATES,
  REPEAT_BY_VALUES,
  REPO_SELECTORS,
  SYMBOL_DETAIL_FIELDS,
  SYMBOL_KINDS,
  compareStrings,
  hashCanonical,
  uniqueSorted,
} from './canonical.mjs';

const DEFAULT_FACT_CAT_SET = new Set(DEFAULT_FACT_CATEGORIES);
const DEFAULT_ENTITY_TAG_SET = new Set(DEFAULT_ENTITY_TAGS);
const SYMBOL_KIND_SET = new Set(SYMBOL_KINDS);
const REPO_SELECTOR_SET = new Set(REPO_SELECTORS);
const REPEAT_BY_SET = new Set(REPEAT_BY_VALUES);
const RENDER_TEMPLATE_SET = new Set(RENDER_TEMPLATES);
const MERMAID_TYPE_SET = new Set(MERMAID_TYPES);
const PROVENANCE_SET = new Set(PROVENANCE_STYLES);
const SYMBOL_DETAIL_FIELD_SET = new Set(SYMBOL_DETAIL_FIELDS);
const FILE_DETAIL_FIELD_SET = new Set(FILE_DETAIL_FIELDS);

const FORBIDDEN_SELECTOR_KEYS = ['ids', 'paths', 'file_ids', 'symbol_ids', 'fact_ids'];

const TOP_LEVEL_KEYS = new Set([
  '$schema',
  'schema_version',
  'id',
  'title',
  'description',
  'audience',
  'fact_index_version',
  'output',
  'requires_taxonomy',
  'sections',
]);

const SECTION_KEYS = new Set([
  'id',
  'heading',
  'level',
  'mode',
  'on_empty',
  'empty_message',
  'repeat_by',
  'allow_manual_blocks',
  'select',
  'expand',
  'focus',
  'render',
  'format',
]);

const SELECT_KEYS = new Set(['repo', 'facts', 'symbols', 'files']);
const EXPAND_KEYS = new Set(['follow_sources', 'follow_data_refs', 'call_depth', 'follow_links']);
const FOCUS_KEYS = new Set(['include', 'exclude']);
const RENDER_KEYS = new Set(['template', 'source', 'columns', 'sort_by']);
const FORMAT_KEYS = new Set([
  'coverage',
  'instructions',
  'max_words',
  'required_table_columns',
  'required_mermaid',
]);

const FACT_FILTER_KEYS = new Set([
  'categories',
  'linkable_only',
  'role',
  'has_links',
  'tags_any',
  'tags_all',
  'tags_none',
]);

const SYMBOL_FILTER_KEYS = new Set([
  'exported',
  'kinds',
  'tags_any',
  'tags_all',
  'tags_none',
  'has_throws',
  'has_env_keys',
  'has_invariants',
  'has_side_effects',
  'min_branches',
  'detail_fields',
]);

const FILE_FILTER_KEYS = new Set([
  'languages',
  'tags_any',
  'tags_all',
  'tags_none',
  'has_env_keys',
  'has_side_effects',
  'exclude_non_code',
  'detail_fields',
]);

const EMBEDDED_ID_PATTERNS = [
  { label: 'file: ID', regex: /(?:^|[\s`'"(\[{])file:[A-Za-z0-9._\/-]+/ },
  { label: 'sym: ID', regex: /(?:^|[\s`'"(\[{])sym:[^\s"'`,;()\]}]+/ },
  { label: 'fact: ID', regex: /(?:^|[\s`'"(\[{])fact:[a-z][a-z0-9-]*:[a-z0-9]+(?:-[a-z0-9]+)*/ },
];

const SOURCE_PATH_PATTERNS = [
  {
    label: 'repo-relative directory path',
    regex: /(?:^|[\s`'"(])(?:src|lib|app|apps|packages|services|cmd|internal)\/[A-Za-z0-9._\/-]+/,
  },
  {
    label: 'source file path literal',
    regex:
      /(?:^|[\s`'"(])[A-Za-z0-9_.-]+\/[A-Za-z0-9._\/-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|rb|php)\b/,
  },
  {
    label: 'absolute filesystem path',
    regex: /(?:^|[\s`'"(])(?:\/(?:home|Users|var|etc|opt|tmp|srv)\/|[A-Za-z]:\\)/,
  },
];

const GENERIC_FILENAMES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'README.md',
  'Dockerfile',
  'Makefile',
  '.env',
  '.gitignore',
]);

const GENERIC_TYPE_NAMES = new Set([
  'Error',
  'Promise',
  'String',
  'Number',
  'Boolean',
  'Object',
  'Array',
  'Date',
  'Map',
  'Set',
  'Buffer',
  'Record',
  'Partial',
  'Required',
]);

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function checkUnknownKeys(obj, allowed, prefix, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix}: unexpected property '${key}'.`);
    }
  }
}

function isValidRenderFieldPath(source, fieldPath) {
  const spec = ALLOWED_RENDER_FIELD_PATHS[source];
  if (!spec) return false;
  if (spec.exact.has(fieldPath)) return true;
  return spec.prefixes.some((pfx) => fieldPath.startsWith(pfx) && fieldPath.length > pfx.length);
}

function validateTagFilterObject(obj, prefix, declaredTags, errors) {
  for (const field of ['tags_any', 'tags_all', 'tags_none']) {
    if (obj[field] === undefined) continue;
    if (!Array.isArray(obj[field]) || obj[field].length === 0) {
      errors.push(`${prefix}.${field}: must be a non-empty array of kebab-case tags.`);
      continue;
    }
    for (const tag of obj[field]) {
      if (typeof tag !== 'string' || !KEBAB_REGEX.test(tag)) {
        errors.push(`${prefix}.${field}: invalid tag '${tag}' (must match ^[a-z][a-z0-9-]*$).`);
      } else {
        declaredTags.add(tag);
      }
    }
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectProseStrings(contract) {
  const entries = [];
  const push = (loc, val) => {
    if (typeof val === 'string' && val.length > 0) {
      entries.push({ location: loc, text: val });
    }
  };

  push('title', contract.title);
  push('description', contract.description);
  push('audience', contract.audience);

  if (Array.isArray(contract.sections)) {
    for (let i = 0; i < contract.sections.length; i += 1) {
      const sec = contract.sections[i];
      if (!isPlainObject(sec)) continue;
      const pfx = `sections[${i}](${sec.id || '?'})`;
      push(`${pfx}.heading`, sec.heading);
      push(`${pfx}.empty_message`, sec.empty_message);
      if (isPlainObject(sec.focus)) {
        push(`${pfx}.focus.include`, sec.focus.include);
        push(`${pfx}.focus.exclude`, sec.focus.exclude);
      }
      if (isPlainObject(sec.format)) {
        push(`${pfx}.format.instructions`, sec.format.instructions);
        if (Array.isArray(sec.format.required_table_columns)) {
          sec.format.required_table_columns.forEach((col, j) =>
            push(`${pfx}.format.required_table_columns[${j}]`, col)
          );
        }
      }
      if (isPlainObject(sec.render) && Array.isArray(sec.render.columns)) {
        sec.render.columns.forEach((col, j) => {
          if (isPlainObject(col)) push(`${pfx}.render.columns[${j}].header`, col.header);
        });
      }
    }
  }

  return entries;
}

function scanAllContractStrings(node, pathStr, cb) {
  if (typeof node === 'string') {
    cb(pathStr, node);
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      scanAllContractStrings(node[i], `${pathStr}[${i}]`, cb);
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const [k, v] of Object.entries(node)) {
      const next = pathStr ? `${pathStr}.${k}` : k;
      if (next === '$schema') continue;
      scanAllContractStrings(v, next, cb);
    }
  }
}

function isDistinctiveSymbolName(name) {
  if (typeof name !== 'string' || name.length < 4) return false;
  if (GENERIC_TYPE_NAMES.has(name)) return false;
  const isCamel = /^[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*$/.test(name);
  const isPascal = /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(name);
  const isUpperSnake = /^[A-Z]{2,}_[A-Z0-9_]+$/.test(name);
  return isCamel || isPascal || isUpperSnake;
}

function extractSourceIndexLeakTokens(sourceIndex) {
  const tokens = [];
  const seen = new Set();

  const add = (kind, value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length < 3) return;
    const key = `${kind}:${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    tokens.push({ kind, value: trimmed });
  };

  if (sourceIndex.repo) {
    if (sourceIndex.repo.id && sourceIndex.repo.id.length >= 4) {
      add('repo.id', sourceIndex.repo.id);
    }
    if (
      sourceIndex.repo.name &&
      sourceIndex.repo.name.length >= 4 &&
      !['app', 'repo', 'service', 'server', 'client'].includes(
        sourceIndex.repo.name.toLowerCase()
      )
    ) {
      add('repo.name', sourceIndex.repo.name);
    }
    for (const pkg of sourceIndex.repo.packages || []) {
      if (pkg?.name && pkg.name.length >= 4) add('package', pkg.name);
    }
  }

  for (const f of sourceIndex.files || []) {
    if (f?.path && !GENERIC_FILENAMES.has(f.path)) {
      if (f.path.includes('/') || !GENERIC_FILENAMES.has(f.path)) {
        add('file.path', f.path);
      }
    }
    for (const envKey of f?.env_keys || []) {
      if (/^[A-Z][A-Z0-9_]{2,}$/.test(envKey)) {
        add('env_key', envKey);
      }
    }
  }

  for (const sym of sourceIndex.symbols || []) {
    if (isDistinctiveSymbolName(sym?.name)) {
      add('symbol.name', sym.name);
    }
  }

  return tokens;
}

/**
 * Validates and lints a Document Contract for schema correctness, taxonomy
 * consistency, and zero-ID / zero-leak cross-repo portability.
 */
export function lintContract(contract, { taxonomy = null, sourceIndex = null } = {}) {
  const errors = [];
  const warnings = [];

  if (!isPlainObject(contract)) {
    return {
      ok: false,
      contract_id: null,
      contract_hash: null,
      default_taxonomy_compatible: false,
      errors: ['Contract root must be a JSON object.'],
      warnings: [],
    };
  }

  checkUnknownKeys(contract, TOP_LEVEL_KEYS, 'contract', errors);

  if (contract.schema_version !== CONTRACT_SCHEMA_VERSION) {
    errors.push(`schema_version: must equal '${CONTRACT_SCHEMA_VERSION}'.`);
  }
  if (typeof contract.id !== 'string' || !KEBAB_REGEX.test(contract.id)) {
    errors.push(`id: must be kebab-case matching ^[a-z][a-z0-9-]*$.`);
  }
  for (const reqStr of ['title', 'description', 'audience']) {
    if (!isNonEmptyString(contract[reqStr])) {
      errors.push(`${reqStr}: must be a non-empty string.`);
    }
  }
  if (contract.fact_index_version !== FACT_INDEX_VERSION) {
    errors.push(`fact_index_version: must equal '${FACT_INDEX_VERSION}'.`);
  }

  // Output validation
  if (!isPlainObject(contract.output)) {
    errors.push('output: required object.');
  } else {
    checkUnknownKeys(contract.output, new Set(['format', 'default_path', 'provenance']), 'output', errors);
    if (contract.output.format !== 'markdown') {
      errors.push("output.format: must equal 'markdown'.");
    }
    const defPath = contract.output.default_path;
    if (
      !isNonEmptyString(defPath) ||
      !defPath.endsWith('.md') ||
      defPath.startsWith('/') ||
      /^[A-Za-z]:/.test(defPath) ||
      defPath.includes('..')
    ) {
      errors.push(
        "output.default_path: must be a safe relative Markdown path ending in '.md' without '..'."
      );
    }
    if (!PROVENANCE_SET.has(contract.output.provenance)) {
      errors.push(
        `output.provenance: must be one of ${PROVENANCE_STYLES.join(', ')}.`
      );
    } else if (contract.output.provenance !== 'lockfile_only') {
      warnings.push(
        `output.provenance is '${contract.output.provenance}' (recommended default is 'lockfile_only').`
      );
    }
  }

  // requires_taxonomy validation
  const reqFactCats = new Set();
  const optFactCats = new Set();
  const reqEntityTags = new Set();
  const optEntityTags = new Set();

  if (!isPlainObject(contract.requires_taxonomy)) {
    errors.push('requires_taxonomy: required object.');
  } else {
    const rt = contract.requires_taxonomy;
    checkUnknownKeys(
      rt,
      new Set([
        'fact_categories',
        'optional_fact_categories',
        'entity_tags',
        'optional_entity_tags',
      ]),
      'requires_taxonomy',
      errors
    );

    const readKebabArr = (field, targetSet, required) => {
      if (rt[field] === undefined) {
        if (required) errors.push(`requires_taxonomy.${field}: required array.`);
        return;
      }
      if (!Array.isArray(rt[field])) {
        errors.push(`requires_taxonomy.${field}: must be an array.`);
        return;
      }
      for (const item of rt[field]) {
        if (typeof item !== 'string' || !KEBAB_REGEX.test(item)) {
          errors.push(
            `requires_taxonomy.${field}: invalid entry '${item}' (must be kebab-case).`
          );
        } else {
          targetSet.add(item);
        }
      }
    };

    readKebabArr('fact_categories', reqFactCats, true);
    readKebabArr('optional_fact_categories', optFactCats, false);
    readKebabArr('entity_tags', reqEntityTags, true);
    readKebabArr('optional_entity_tags', optEntityTags, false);

    for (const c of reqFactCats) {
      if (optFactCats.has(c)) {
        errors.push(
          `requires_taxonomy: category '${c}' cannot appear in both fact_categories and optional_fact_categories.`
        );
      }
    }
    for (const t of reqEntityTags) {
      if (optEntityTags.has(t)) {
        errors.push(
          `requires_taxonomy: tag '${t}' cannot appear in both entity_tags and optional_entity_tags.`
        );
      }
    }
  }

  // Sections validation
  const usedFactCategories = new Set();
  const usedEntityTags = new Set();
  const seenSectionIds = new Set();

  if (!Array.isArray(contract.sections) || contract.sections.length === 0) {
    errors.push('sections: must be a non-empty array.');
  } else {
    for (let i = 0; i < contract.sections.length; i += 1) {
      const sec = contract.sections[i];
      const pfx = `sections[${i}]`;
      if (!isPlainObject(sec)) {
        errors.push(`${pfx}: must be an object.`);
        continue;
      }
      checkUnknownKeys(sec, SECTION_KEYS, pfx, errors);

      if (typeof sec.id !== 'string' || !KEBAB_REGEX.test(sec.id)) {
        errors.push(`${pfx}.id: must be kebab-case matching ^[a-z][a-z0-9-]*$.`);
      } else if (seenSectionIds.has(sec.id)) {
        errors.push(`${pfx}.id: duplicate section id '${sec.id}'.`);
      } else {
        seenSectionIds.add(sec.id);
      }

      if (!isNonEmptyString(sec.heading)) {
        errors.push(`${pfx}.heading: must be a non-empty string.`);
      }
      if (!Number.isInteger(sec.level) || sec.level < 2 || sec.level > 4) {
        errors.push(`${pfx}.level: must be an integer between 2 and 4.`);
      }
      if (!['deterministic', 'synthesized'].includes(sec.mode)) {
        errors.push(`${pfx}.mode: must be 'deterministic' or 'synthesized'.`);
      }
      if (!['omit', 'placeholder', 'error'].includes(sec.on_empty)) {
        errors.push(`${pfx}.on_empty: must be 'omit', 'placeholder', or 'error'.`);
      }
      if (sec.on_empty === 'placeholder' && !isNonEmptyString(sec.empty_message)) {
        errors.push(`${pfx}.empty_message: required when on_empty is 'placeholder'.`);
      }

      const repeatBy = sec.repeat_by ?? 'none';
      if (!REPEAT_BY_SET.has(repeatBy)) {
        errors.push(`${pfx}.repeat_by: invalid value '${sec.repeat_by}'.`);
      }
      if (
        typeof sec.heading === 'string' &&
        sec.heading.includes('{{group}}') &&
        repeatBy === 'none'
      ) {
        errors.push(
          `${pfx}.heading: '{{group}}' placeholder requires repeat_by !== 'none'.`
        );
      }
      if (
        sec.allow_manual_blocks !== undefined &&
        typeof sec.allow_manual_blocks !== 'boolean'
      ) {
        errors.push(`${pfx}.allow_manual_blocks: must be boolean.`);
      }

      // select
      if (!isPlainObject(sec.select) || Object.keys(sec.select).length === 0) {
        errors.push(`${pfx}.select: required non-empty object.`);
      } else {
        for (const badKey of FORBIDDEN_SELECTOR_KEYS) {
          if (Object.prototype.hasOwnProperty.call(sec.select, badKey)) {
            errors.push(
              `${pfx}.select.${badKey}: forbidden repo-specific selector; contracts must be ID- and path-free.`
            );
          }
        }
        checkUnknownKeys(sec.select, SELECT_KEYS, `${pfx}.select`, errors);

        if (sec.select.repo !== undefined) {
          if (!Array.isArray(sec.select.repo) || sec.select.repo.length === 0) {
            errors.push(`${pfx}.select.repo: must be a non-empty array.`);
          } else {
            for (const r of sec.select.repo) {
              if (!REPO_SELECTOR_SET.has(r)) {
                errors.push(`${pfx}.select.repo: invalid selector '${r}'.`);
              }
            }
          }
        }

        if (sec.select.facts !== undefined) {
          if (!isPlainObject(sec.select.facts)) {
            errors.push(`${pfx}.select.facts: must be an object.`);
          } else {
            const sf = sec.select.facts;
            for (const badKey of FORBIDDEN_SELECTOR_KEYS) {
              if (Object.prototype.hasOwnProperty.call(sf, badKey)) {
                errors.push(`${pfx}.select.facts.${badKey}: forbidden ID/path selector.`);
              }
            }
            checkUnknownKeys(sf, FACT_FILTER_KEYS, `${pfx}.select.facts`, errors);
            if (sf.categories !== undefined) {
              if (!Array.isArray(sf.categories) || sf.categories.length === 0) {
                errors.push(`${pfx}.select.facts.categories: must be a non-empty array.`);
              } else {
                for (const c of sf.categories) {
                  if (typeof c !== 'string' || !KEBAB_REGEX.test(c)) {
                    errors.push(`${pfx}.select.facts.categories: invalid category '${c}'.`);
                  } else {
                    usedFactCategories.add(c);
                  }
                }
              }
            }
            if (sf.linkable_only !== undefined && typeof sf.linkable_only !== 'boolean') {
              errors.push(`${pfx}.select.facts.linkable_only: must be boolean.`);
            }
            if (sf.role !== undefined && !['provider', 'consumer'].includes(sf.role)) {
              errors.push(`${pfx}.select.facts.role: must be 'provider' or 'consumer'.`);
            }
            if (sf.has_links !== undefined && typeof sf.has_links !== 'boolean') {
              errors.push(`${pfx}.select.facts.has_links: must be boolean.`);
            }
            validateTagFilterObject(sf, `${pfx}.select.facts`, usedEntityTags, errors);
          }
        }

        if (sec.select.symbols !== undefined) {
          if (!isPlainObject(sec.select.symbols)) {
            errors.push(`${pfx}.select.symbols: must be an object.`);
          } else {
            const ss = sec.select.symbols;
            for (const badKey of FORBIDDEN_SELECTOR_KEYS) {
              if (Object.prototype.hasOwnProperty.call(ss, badKey)) {
                errors.push(`${pfx}.select.symbols.${badKey}: forbidden ID/path selector.`);
              }
            }
            checkUnknownKeys(ss, SYMBOL_FILTER_KEYS, `${pfx}.select.symbols`, errors);
            if (ss.exported !== undefined && typeof ss.exported !== 'boolean') {
              errors.push(`${pfx}.select.symbols.exported: must be boolean.`);
            }
            if (ss.kinds !== undefined) {
              if (!Array.isArray(ss.kinds) || ss.kinds.length === 0) {
                errors.push(`${pfx}.select.symbols.kinds: must be a non-empty array.`);
              } else {
                for (const k of ss.kinds) {
                  if (!SYMBOL_KIND_SET.has(k)) {
                    errors.push(`${pfx}.select.symbols.kinds: invalid symbol kind '${k}'.`);
                  }
                }
              }
            }
            for (const boolKey of [
              'has_throws',
              'has_env_keys',
              'has_invariants',
              'has_side_effects',
            ]) {
              if (ss[boolKey] !== undefined && typeof ss[boolKey] !== 'boolean') {
                errors.push(`${pfx}.select.symbols.${boolKey}: must be boolean.`);
              }
            }
            if (
              ss.min_branches !== undefined &&
              (!Number.isInteger(ss.min_branches) || ss.min_branches < 0)
            ) {
              errors.push(`${pfx}.select.symbols.min_branches: must be integer >= 0.`);
            }
            if (ss.detail_fields !== undefined) {
              if (!Array.isArray(ss.detail_fields) || ss.detail_fields.length === 0) {
                errors.push(`${pfx}.select.symbols.detail_fields: must be a non-empty array.`);
              } else {
                for (const df of ss.detail_fields) {
                  if (!SYMBOL_DETAIL_FIELD_SET.has(df)) {
                    errors.push(
                      `${pfx}.select.symbols.detail_fields: invalid field '${df}'.`
                    );
                  }
                }
              }
            }
            validateTagFilterObject(ss, `${pfx}.select.symbols`, usedEntityTags, errors);
          }
        }

        if (sec.select.files !== undefined) {
          if (!isPlainObject(sec.select.files)) {
            errors.push(`${pfx}.select.files: must be an object.`);
          } else {
            const sfl = sec.select.files;
            for (const badKey of FORBIDDEN_SELECTOR_KEYS) {
              if (Object.prototype.hasOwnProperty.call(sfl, badKey)) {
                errors.push(`${pfx}.select.files.${badKey}: forbidden ID/path selector.`);
              }
            }
            checkUnknownKeys(sfl, FILE_FILTER_KEYS, `${pfx}.select.files`, errors);
            if (sfl.languages !== undefined) {
              if (
                !Array.isArray(sfl.languages) ||
                sfl.languages.length === 0 ||
                sfl.languages.some((l) => !isNonEmptyString(l))
              ) {
                errors.push(`${pfx}.select.files.languages: must be non-empty string[].`);
              }
            }
            for (const boolKey of ['has_env_keys', 'has_side_effects', 'exclude_non_code']) {
              if (sfl[boolKey] !== undefined && typeof sfl[boolKey] !== 'boolean') {
                errors.push(`${pfx}.select.files.${boolKey}: must be boolean.`);
              }
            }
            if (sfl.detail_fields !== undefined) {
              if (!Array.isArray(sfl.detail_fields) || sfl.detail_fields.length === 0) {
                errors.push(`${pfx}.select.files.detail_fields: must be a non-empty array.`);
              } else {
                for (const df of sfl.detail_fields) {
                  if (!FILE_DETAIL_FIELD_SET.has(df)) {
                    errors.push(`${pfx}.select.files.detail_fields: invalid field '${df}'.`);
                  }
                }
              }
            }
            validateTagFilterObject(sfl, `${pfx}.select.files`, usedEntityTags, errors);
          }
        }
      }

      // expand
      if (sec.expand !== undefined) {
        if (!isPlainObject(sec.expand)) {
          errors.push(`${pfx}.expand: must be an object.`);
        } else {
          checkUnknownKeys(sec.expand, EXPAND_KEYS, `${pfx}.expand`, errors);
          for (const bk of ['follow_sources', 'follow_data_refs', 'follow_links']) {
            if (sec.expand[bk] !== undefined && typeof sec.expand[bk] !== 'boolean') {
              errors.push(`${pfx}.expand.${bk}: must be boolean.`);
            }
          }
          if (
            sec.expand.call_depth !== undefined &&
            (!Number.isInteger(sec.expand.call_depth) ||
              sec.expand.call_depth < 0 ||
              sec.expand.call_depth > 2)
          ) {
            errors.push(`${pfx}.expand.call_depth: must be integer 0, 1, or 2.`);
          }
        }
      }

      // Mode-specific invariants
      if (sec.mode === 'deterministic') {
        if (sec.focus !== undefined) {
          errors.push(`${pfx}.focus: deterministic sections cannot use semantic focus.`);
        }
        if (sec.format !== undefined) {
          errors.push(`${pfx}.format: deterministic sections use 'render', not 'format'.`);
        }
        if (!isPlainObject(sec.render)) {
          errors.push(`${pfx}.render: required for deterministic sections.`);
        } else {
          checkUnknownKeys(sec.render, RENDER_KEYS, `${pfx}.render`, errors);
          if (!RENDER_TEMPLATE_SET.has(sec.render.template)) {
            errors.push(`${pfx}.render.template: invalid template '${sec.render.template}'.`);
          }
          if (sec.render.columns !== undefined) {
            if (!['repo', 'facts', 'symbols', 'files'].includes(sec.render.source)) {
              errors.push(
                `${pfx}.render.source: required ('repo'|'facts'|'symbols'|'files') when columns are specified.`
              );
            }
            if (!Array.isArray(sec.render.columns) || sec.render.columns.length === 0) {
              errors.push(`${pfx}.render.columns: must be a non-empty array.`);
            } else {
              sec.render.columns.forEach((col, j) => {
                if (!isPlainObject(col)) {
                  errors.push(`${pfx}.render.columns[${j}]: must be an object.`);
                  return;
                }
                checkUnknownKeys(
                  col,
                  new Set(['header', 'from']),
                  `${pfx}.render.columns[${j}]`,
                  errors
                );
                if (!isNonEmptyString(col.header)) {
                  errors.push(`${pfx}.render.columns[${j}].header: must be non-empty string.`);
                }
                if (!isNonEmptyString(col.from)) {
                  errors.push(`${pfx}.render.columns[${j}].from: must be non-empty string.`);
                } else if (
                  sec.render.source &&
                  !isValidRenderFieldPath(sec.render.source, col.from)
                ) {
                  errors.push(
                    `${pfx}.render.columns[${j}].from: '${col.from}' is not a valid v0.3 field path for source '${sec.render.source}'.`
                  );
                }
              });
            }
          }
        }
      } else if (sec.mode === 'synthesized') {
        if (sec.render !== undefined) {
          errors.push(`${pfx}.render: synthesized sections use 'format', not 'render'.`);
        }
        if (sec.focus !== undefined) {
          if (!isPlainObject(sec.focus)) {
            errors.push(`${pfx}.focus: must be an object.`);
          } else {
            checkUnknownKeys(sec.focus, FOCUS_KEYS, `${pfx}.focus`, errors);
            if (!isNonEmptyString(sec.focus.include)) {
              errors.push(`${pfx}.focus.include: required non-empty string.`);
            }
            if (sec.focus.exclude !== undefined && !isNonEmptyString(sec.focus.exclude)) {
              errors.push(`${pfx}.focus.exclude: must be non-empty string if provided.`);
            }
          }
        }
        if (!isPlainObject(sec.format)) {
          errors.push(`${pfx}.format: required for synthesized sections.`);
        } else {
          checkUnknownKeys(sec.format, FORMAT_KEYS, `${pfx}.format`, errors);
          if (!['exhaustive', 'highlight'].includes(sec.format.coverage)) {
            errors.push(`${pfx}.format.coverage: must be 'exhaustive' or 'highlight'.`);
          }
          if (!isNonEmptyString(sec.format.instructions)) {
            errors.push(`${pfx}.format.instructions: required non-empty string.`);
          }
          if (
            sec.format.max_words !== undefined &&
            (!Number.isInteger(sec.format.max_words) || sec.format.max_words < 20)
          ) {
            errors.push(`${pfx}.format.max_words: must be integer >= 20.`);
          }
          if (sec.format.required_table_columns !== undefined) {
            if (
              !Array.isArray(sec.format.required_table_columns) ||
              sec.format.required_table_columns.length === 0 ||
              sec.format.required_table_columns.some((c) => !isNonEmptyString(c))
            ) {
              errors.push(
                `${pfx}.format.required_table_columns: must be a non-empty string[].`
              );
            }
          }
          if (
            sec.format.required_mermaid !== undefined &&
            !MERMAID_TYPE_SET.has(sec.format.required_mermaid)
          ) {
            errors.push(
              `${pfx}.format.required_mermaid: must be one of ${MERMAID_TYPES.join(', ')}.`
            );
          }
        }
      }
    }
  }

  // Verify selector categories/tags are declared in requires_taxonomy
  const allDeclaredCats = new Set([...reqFactCats, ...optFactCats]);
  for (const cat of [...usedFactCategories].sort(compareStrings)) {
    if (!allDeclaredCats.has(cat)) {
      errors.push(
        `requires_taxonomy: selector uses category '${cat}' without declaring it in fact_categories or optional_fact_categories.`
      );
    }
  }

  const allDeclaredTags = new Set([...reqEntityTags, ...optEntityTags]);
  for (const tag of [...usedEntityTags].sort(compareStrings)) {
    if (!allDeclaredTags.has(tag)) {
      errors.push(
        `requires_taxonomy: selector uses tag '${tag}' without declaring it in entity_tags or optional_entity_tags.`
      );
    }
  }

  // Optional custom taxonomy check (--taxonomy)
  if (taxonomy) {
    const activeCats = new Set(Object.keys(taxonomy.fact_categories || {}));
    for (const cat of [...reqFactCats].sort(compareStrings)) {
      if (!activeCats.has(cat)) {
        errors.push(
          `taxonomy compatibility: required category '${cat}' is missing from taxonomy '${taxonomy.source}'.`
        );
      }
    }
    const activeTags = new Set(Object.keys(taxonomy.entity_tags?.values || {}));
    if (taxonomy.entity_tags?.mode !== 'open') {
      for (const tag of [...reqEntityTags].sort(compareStrings)) {
        if (!activeTags.has(tag)) {
          errors.push(
            `taxonomy compatibility: required entity_tag '${tag}' is missing from strict taxonomy '${taxonomy.source}'.`
          );
        }
      }
    }
  }

  // Static zero-ID & zero-path portability scan across all contract strings
  scanAllContractStrings(contract, '', (loc, val) => {
    for (const pat of EMBEDDED_ID_PATTERNS) {
      if (pat.regex.test(val)) {
        errors.push(
          `portability (${loc}): contains repo-specific ${pat.label} in '${val}'.`
        );
      }
    }
    if (loc !== 'output.default_path') {
      for (const pat of SOURCE_PATH_PATTERNS) {
        if (pat.regex.test(val)) {
          errors.push(
            `portability (${loc}): contains ${pat.label} in '${val}'.`
          );
        }
      }
    }
  });

  // Reference-repo leak check (--source-index)
  if (sourceIndex) {
    const leakTokens = extractSourceIndexLeakTokens(sourceIndex);
    const proseStrings = collectProseStrings(contract);
    for (const { location, text } of proseStrings) {
      for (const tok of leakTokens) {
        const flags = tok.kind === 'env_key' || tok.kind === 'symbol.name' ? '' : 'i';
        const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(tok.value)}(?![A-Za-z0-9_-])`, flags);
        if (re.test(text)) {
          errors.push(
            `repo-leak (${location}): leaked ${tok.kind} '${tok.value}' from reference index '${sourceIndex.repo?.id || 'source'}'.`
          );
        }
      }
    }
  }

  const defaultTaxonomyCompatible =
    [...reqFactCats].every((c) => DEFAULT_FACT_CAT_SET.has(c)) &&
    [...reqEntityTags].every((t) => DEFAULT_ENTITY_TAG_SET.has(t));

  return {
    ok: errors.length === 0,
    contract_id: typeof contract.id === 'string' ? contract.id : null,
    contract_hash: hashCanonical(contract),
    default_taxonomy_compatible: defaultTaxonomyCompatible,
    declared_taxonomy: {
      fact_categories: uniqueSorted([...reqFactCats]),
      optional_fact_categories: uniqueSorted([...optFactCats]),
      entity_tags: uniqueSorted([...reqEntityTags]),
      optional_entity_tags: uniqueSorted([...optEntityTags]),
    },
    errors,
    warnings,
  };
}
