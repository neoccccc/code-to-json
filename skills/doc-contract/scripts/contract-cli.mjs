#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CONTRACT_SCHEMA_VERSION,
  DEFAULT_ENTITY_TAGS,
  DEFAULT_FACT_CATEGORIES,
  FACT_INDEX_VERSION,
  KEBAB_REGEX,
  compareStrings,
  readJsonFile,
  resolveTaxonomyConfig,
  writeJsonFile,
} from './lib/canonical.mjs';
import { previewContract } from './lib/preview-selector.mjs';
import { lintContract } from './lib/validate-lint.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PRESETS_DIR = path.resolve(__dirname, '..', 'presets');

const HELP_TEXT = `doc-contract CLI (v0.1 for fact_index v0.3)

Usage:
  node contract-cli.mjs <command> [options]

Commands:
  list-presets   List built-in plug-and-play Document Contract presets

  init           Initialize a contract from a preset or a blank v0.3 template
                   --preset <name>       Preset id (e.g. architecture, api-reference, runbook, onboarding, data-dictionary)
                   --blank               Scaffold a blank portable contract instead of a preset
                   --id <kebab-id>       Contract id for --blank (default: custom-doc)
                   --title <text>        Document title for --blank (default: {{repo.name}} Documentation)
                   --out-doc <rel.md>    Output markdown path for --blank (default: ai-docs/generated/CUSTOM.md)
                   --out <file>          Destination *.contract.json path (default: ai-docs/contracts/<preset-or-id>.contract.json)
                   --force               Overwrite destination file if it already exists

  lint           Validate contract schema, taxonomy compatibility, zero-ID portability, and repo leaks
                   --contract <file>     Path to *.contract.json (required)
                   --taxonomy <file>     Optional fact-taxonomy.json to check custom category/tag support
                   --source-index <file> Optional reference repo fact_index.json to detect leaked repo names/paths/symbols/env_keys

  preview        Dry-run Level 1 selectors, graph expansion, and repeat_by against a fact_index.json (v0.3)
                   --contract <file>       Path to *.contract.json (required)
                   --index <file>          Path to target repo fact_index.json (required)
                   --sibling-index <file>  Optional sibling repo fact_index.json (repeatable)
`;

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function fail(message, extra = {}) {
  printJson({ ok: false, error: message, ...extra });
  process.exit(1);
}

function loadPresets() {
  if (!fs.existsSync(PRESETS_DIR)) return [];
  const files = fs
    .readdirSync(PRESETS_DIR)
    .filter((f) => f.endsWith('.contract.json'))
    .sort(compareStrings);

  return files.map((file) => {
    const abs = path.join(PRESETS_DIR, file);
    const data = readJsonFile(abs);
    return {
      file,
      path: abs,
      id: data.id,
      preset_name: file.replace(/\.contract\.json$/, ''),
      title: data.title,
      description: data.description,
      default_path: data.output?.default_path || null,
      provenance: data.output?.provenance || 'lockfile_only',
      requires_taxonomy: data.requires_taxonomy,
      section_count: Array.isArray(data.sections) ? data.sections.length : 0,
      contract: data,
    };
  });
}

function buildBlankContract({ id, title, outDoc }) {
  return {
    schema_version: CONTRACT_SCHEMA_VERSION,
    id,
    title,
    description: 'Portable custom documentation contract generated for fact_index.json v0.3.',
    audience: 'engineers',
    fact_index_version: FACT_INDEX_VERSION,
    output: {
      format: 'markdown',
      default_path: outDoc,
      provenance: 'lockfile_only',
    },
    requires_taxonomy: {
      fact_categories: [],
      optional_fact_categories: [...DEFAULT_FACT_CATEGORIES],
      entity_tags: [],
      optional_entity_tags: [...DEFAULT_ENTITY_TAGS],
    },
    sections: [
      {
        id: 'repository-overview',
        heading: 'Repository Overview',
        level: 2,
        mode: 'synthesized',
        on_empty: 'error',
        allow_manual_blocks: true,
        select: {
          repo: ['metadata', 'packages'],
          files: { exclude_non_code: true },
        },
        format: {
          coverage: 'highlight',
          max_words: 250,
          instructions:
            'Summarize the repository purpose, runtime stack, packages, and primary modules from repo metadata and file details.',
        },
      },
    ],
  };
}

function main() {
  const rawArgs = process.argv.slice(2);
  const command = rawArgs[0];

  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  const { values } = parseArgs({
    args: rawArgs.slice(1),
    allowPositionals: true,
    options: {
      preset: { type: 'string' },
      blank: { type: 'boolean', default: false },
      id: { type: 'string' },
      title: { type: 'string' },
      'out-doc': { type: 'string' },
      out: { type: 'string' },
      force: { type: 'boolean', default: false },
      contract: { type: 'string' },
      taxonomy: { type: 'string' },
      'source-index': { type: 'string' },
      index: { type: 'string' },
      'sibling-index': { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  if (command === 'list-presets') {
    const presets = loadPresets().map((p) => ({
      preset: p.preset_name,
      id: p.id,
      title: p.title,
      description: p.description,
      default_path: p.default_path,
      provenance: p.provenance,
      section_count: p.section_count,
      requires_taxonomy: p.requires_taxonomy,
    }));
    printJson({ ok: true, count: presets.length, presets });
    return;
  }

  if (command === 'init') {
    if (values.preset && values.blank) {
      fail('Choose either --preset or --blank, not both.');
    }
    if (!values.preset && !values.blank) {
      fail('Specify either --preset <name> or --blank.');
    }

    let contractObj;
    let defaultOutRel;
    if (values.preset) {
      const presets = loadPresets();
      const match = presets.find(
        (p) => p.preset_name === values.preset || p.id === values.preset
      );
      if (!match) {
        const available = presets.map((p) => p.preset_name).join(', ');
        fail(`Unknown preset '${values.preset}'. Available presets: ${available}`);
      }
      contractObj = match.contract;
      defaultOutRel = path.join('ai-docs', 'contracts', `${match.preset_name}.contract.json`);
    } else {
      const id = values.id || 'custom-doc';
      if (!KEBAB_REGEX.test(id)) {
        fail(`Invalid --id '${id}': must match ^[a-z][a-z0-9-]*$.`);
      }
      const title = values.title || '{{repo.name}} Documentation';
      const outDoc = values['out-doc'] || 'ai-docs/generated/CUSTOM.md';
      contractObj = buildBlankContract({ id, title, outDoc });
      defaultOutRel = path.join('ai-docs', 'contracts', `${id}.contract.json`);
    }

    const outPath = path.resolve(values.out || defaultOutRel);
    if (fs.existsSync(outPath) && !values.force) {
      fail(`Destination '${outPath}' already exists. Pass --force to overwrite.`);
    }

    const lint = lintContract(contractObj);
    if (!lint.ok) {
      fail('Generated contract failed lint validation.', { errors: lint.errors });
    }

    writeJsonFile(outPath, contractObj);
    printJson({
      ok: true,
      action: 'init',
      contract_path: outPath,
      contract_id: contractObj.id,
      default_taxonomy_compatible: lint.default_taxonomy_compatible,
    });
    return;
  }

  if (command === 'lint') {
    if (!values.contract) fail('Missing required --contract <file>.');
    const contract = readJsonFile(values.contract);
    const taxonomy = values.taxonomy ? resolveTaxonomyConfig(values.taxonomy) : null;
    const sourceIndex = values['source-index'] ? readJsonFile(values['source-index']) : null;
    const result = lintContract(contract, { taxonomy, sourceIndex });
    printJson(result);
    process.exit(result.ok ? 0 : 1);
  }

  if (command === 'preview') {
    if (!values.contract) fail('Missing required --contract <file>.');
    if (!values.index) fail('Missing required --index <file>.');
    const contract = readJsonFile(values.contract);
    const index = readJsonFile(values.index);
    const siblingIndexes = (values['sibling-index'] || []).map((p) => readJsonFile(p));
    const result = previewContract(contract, index, { siblingIndexes });
    printJson(result);
    process.exit(result.ok ? 0 : 1);
  }

  fail(`Unknown command '${command}'. Run with --help for usage.`);
}

try {
  main();
} catch (err) {
  fail(err?.message || String(err));
}
