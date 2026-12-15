#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readJsonFile, writeCanonicalIndex } from './lib/canonical.mjs';
import {
  buildPlan,
  buildStatus,
  buildTodo,
  linkLoadedIndexes,
  queryIndex,
} from './lib/link-query.mjs';
import { applyPatch, validateIndex } from './lib/patch-validate.mjs';
import { scanRepository, syncRepository } from './lib/repo-scan.mjs';

const DEFAULT_INDEX_REL = path.join('ai-docs', 'fact_index.json');

function inferRepoRootFromIndex(indexPath) {
  const dir = path.dirname(path.resolve(indexPath));
  return path.basename(dir) === 'ai-docs' ? path.dirname(dir) : dir;
}

const HELP_TEXT = `code-to-json CLI (v0.3)

Usage:
  node fact-cli.mjs <command> [options]

Commands:
  scan      Scan repository AST/files and generate initial fact_index.json
              --repo <dir>        Target repository root (default: .)
              --out <file>        Output JSON path (default: <repo>/ai-docs/fact_index.json)
              --repo-id <id>      Explicit repo ID override (e.g. org/service)
              --config <file>     Optional taxonomy config JSON (default: auto-discover fact-taxonomy.json)
              --include-tests     Include test, spec, mock, fixture, and story files (excluded by default)

  sync      Incrementally update existing fact_index.json after code/PR changes
              --repo <dir>        Target repository root (default: .)
              --index <file>      Existing fact_index.json (default: <repo>/ai-docs/fact_index.json)
              --config <file>     Optional taxonomy config JSON (default: auto-discover or preserve existing)
              --include-tests     Include test/fixture files (auto-preserved from existing index if omitted)

  status    Print coverage and staleness summary for fact_index.json
              --index <file>      Path to fact_index.json (default: ./ai-docs/fact_index.json)

  plan      Compute balanced work shards, tier counts, repo-wide gaps, and taxonomy
              --index <file>      Path to fact_index.json (default: ./ai-docs/fact_index.json)
              --shards <n>        Override recommended shard count

  todo      List unenriched or stale files, symbols, and facts in directory batches
              --index <file>      Path to fact_index.json (default: ./ai-docs/fact_index.json)
              --limit <n>         Max files per batch (default: 25)
              --max-lines <n>     Max cumulative file lines per batch (default: 3000)
              --dir <prefix>      Filter queue to a specific directory subtree
              --shard <k/N>       Filter queue to balanced shard k of N (e.g. 1/4)
              --offset <n>        Skip first n files in the filtered queue (default: 0)
              --all               Return all files in the filtered queue (ignores limit/max-lines)
              --no-taxonomy       Omit taxonomy object from output
              --pretty            Pretty-print JSON output (compact single-line by default)

  patch     Apply semantic summaries, details, tags, facts, and links
              --index <file>      Path to fact_index.json (default: ./ai-docs/fact_index.json)
              --input <file|->    JSON patch file path (repeatable), or '-' to read stdin
              --input-dir <dir>   Directory of *.json patch files to merge in sorted order
              --partial           Apply valid entries even if some fail validation (exits 1 on errors)
              --dry-run           Validate and compute counts without writing fact_index.json

  validate  Validate structure, IDs, taxonomy tags, required concrete data, and source bounds
              --index <file>      Path to fact_index.json (default: ./ai-docs/fact_index.json)
              --config <file>     Optional taxonomy config JSON to verify hash match against index
              --repo <dir>        Repository root for relative config paths (default: inferred repo root from index path)
              --strict            Fail if any file, symbol, or fact is stale or completeness gates fail

  link      Resolve cross-repo package and linkable provider/consumer facts
              <index1> <index2> [...]   Paths to two or more fact_index.json files

  query     Slice fact_index.json for downstream Document Contracts
              --index <file>      Path to fact_index.json (default: ./ai-docs/fact_index.json)
              --section <name>    all | repo | taxonomy | files | symbols | facts (default: all)
              --category <cat>    Filter facts by category
              --tag <tag>         Filter files, symbols, and facts by tag
              --id <id>           Filter exact entity ID
              --file <path>       Filter by source file path or file: ID
              --exported-only     Only return exported symbols
              --role <role>       provider | consumer (for linkable interface facts)
              --identifier <str>  Match interface identifier
              --search <text>     Case-insensitive substring filter
`;

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function printCompactJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function collectPatchSources(inputArgs, inputDirArg) {
  const sources = [];
  for (const inputArg of inputArgs || []) {
    if (inputArg === '-') {
      sources.push({
        label: 'stdin',
        payload: JSON.parse(fs.readFileSync(0, 'utf8')),
      });
    } else {
      const abs = path.resolve(inputArg);
      sources.push({
        label: path.basename(abs),
        payload: readJsonFile(abs),
      });
    }
  }

  if (inputDirArg) {
    const absDir = path.resolve(inputDirArg);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      throw new Error(`Patch input directory not found: '${absDir}'.`);
    }
    const jsonFiles = fs
      .readdirSync(absDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort();
    if (jsonFiles.length === 0) {
      throw new Error(`No .json patch files found in directory '${absDir}'.`);
    }
    for (const fileName of jsonFiles) {
      const absFile = path.join(absDir, fileName);
      sources.push({
        label: fileName,
        payload: readJsonFile(absFile),
      });
    }
  }

  if (sources.length === 0) {
    sources.push({
      label: 'stdin',
      payload: JSON.parse(fs.readFileSync(0, 'utf8')),
    });
  }

  return sources;
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const command = rawArgs[0];

  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  const { values, positionals } = parseArgs({
    args: rawArgs.slice(1),
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      out: { type: 'string' },
      'repo-id': { type: 'string' },
      config: { type: 'string' },
      index: { type: 'string' },
      input: { type: 'string', multiple: true },
      'input-dir': { type: 'string' },
      limit: { type: 'string' },
      'max-lines': { type: 'string' },
      dir: { type: 'string' },
      shards: { type: 'string' },
      shard: { type: 'string' },
      offset: { type: 'string' },
      all: { type: 'boolean', default: false },
      'no-taxonomy': { type: 'boolean', default: false },
      pretty: { type: 'boolean', default: false },
      partial: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'include-tests': { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      'no-overwrite': { type: 'boolean', default: false },
      section: { type: 'string' },
      category: { type: 'string' },
      tag: { type: 'string' },
      id: { type: 'string' },
      file: { type: 'string' },
      'exported-only': { type: 'boolean', default: false },
      role: { type: 'string' },
      identifier: { type: 'string' },
      search: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  if (command === 'scan') {
    const repoRoot = path.resolve(values.repo || '.');
    const outPath = path.resolve(values.out || path.join(repoRoot, DEFAULT_INDEX_REL));
    const index = await scanRepository(repoRoot, {
      outPath,
      repoId: values['repo-id'] || null,
      configPath: values.config ? path.resolve(values.config) : null,
      includeTests: values['include-tests'],
    });
    writeCanonicalIndex(outPath, index);
    printJson({
      ok: true,
      action: 'scan',
      index_path: outPath,
      status: buildStatus(index),
    });
    return;
  }

  if (command === 'sync') {
    const repoRoot = path.resolve(values.repo || '.');
    const indexPath = path.resolve(values.index || path.join(repoRoot, DEFAULT_INDEX_REL));
    if (!fs.existsSync(indexPath)) {
      throw new Error(`Existing index not found at '${indexPath}'. Run 'scan' first.`);
    }
    const existing = readJsonFile(indexPath);
    const hasIncludeTestsFlag = rawArgs.some(
      (a) => a === '--include-tests' || a === '--no-include-tests' || a.startsWith('--include-tests=')
    );
    const { index, report } = await syncRepository(repoRoot, existing, {
      outPath: indexPath,
      configPath: values.config ? path.resolve(values.config) : null,
      includeTests: hasIncludeTestsFlag ? values['include-tests'] : undefined,
    });
    writeCanonicalIndex(indexPath, index);
    printJson({
      ok: true,
      action: 'sync',
      index_path: indexPath,
      report,
      status: buildStatus(index),
    });
    return;
  }

  if (command === 'status') {
    const indexPath = path.resolve(values.index || DEFAULT_INDEX_REL);
    const index = readJsonFile(indexPath);
    printJson(buildStatus(index));
    return;
  }

  if (command === 'plan') {
    const indexPath = path.resolve(values.index || DEFAULT_INDEX_REL);
    const index = readJsonFile(indexPath);
    let parsedShards = null;
    if (values.shards !== undefined) {
      parsedShards = Number.parseInt(values.shards, 10);
      if (Number.isNaN(parsedShards) || parsedShards < 1) {
        throw new Error(`Invalid --shards value '${values.shards}'. Expected a positive integer.`);
      }
    }
    printJson(buildPlan(index, { shards: parsedShards }));
    return;
  }

  if (command === 'todo') {
    const indexPath = path.resolve(values.index || DEFAULT_INDEX_REL);
    const index = readJsonFile(indexPath);
    const parsedLimit = values.limit ? Number.parseInt(values.limit, 10) : 25;
    const limit = Number.isNaN(parsedLimit) ? 25 : parsedLimit;
    const parsedMaxLines = values['max-lines'] ? Number.parseInt(values['max-lines'], 10) : 3000;
    const maxLines = Number.isNaN(parsedMaxLines) ? 3000 : parsedMaxLines;
    const parsedOffset = values.offset ? Number.parseInt(values.offset, 10) : 0;
    const offset = Number.isNaN(parsedOffset) || parsedOffset < 0 ? 0 : parsedOffset;

    const todoOut = buildTodo(index, {
      limit,
      maxLines,
      dir: values.dir || null,
      shard: values.shard || null,
      offset,
      all: values.all,
      includeTaxonomy: !values['no-taxonomy'],
    });
    if (values.pretty) {
      printJson(todoOut);
    } else {
      printCompactJson(todoOut);
    }
    return;
  }

  if (command === 'patch') {
    const indexPath = path.resolve(values.index || DEFAULT_INDEX_REL);
    let currentIndex = readJsonFile(indexPath);
    const sources = collectPatchSources(values.input, values['input-dir']);

    const totalApplied = {
      files: 0,
      symbols: 0,
      facts: 0,
      deleted_facts: 0,
      links: 0,
      marked_fresh: 0,
    };
    const allErrors = [];
    const multiSource = sources.length > 1;

    for (const src of sources) {
      const result = applyPatch(currentIndex, src.payload, {
        allowOverwriteFacts: !values['no-overwrite'],
        partial: values.partial,
      });
      if (result.ok || values.partial) {
        currentIndex = result.index;
        for (const key of Object.keys(totalApplied)) {
          totalApplied[key] += result.applied?.[key] || 0;
        }
      }
      if (result.errors.length > 0) {
        for (const errMsg of result.errors) {
          allErrors.push(multiSource ? `[${src.label}] ${errMsg}` : errMsg);
        }
      }
    }

    const allOk = allErrors.length === 0;
    if (!values['dry-run'] && (allOk || values.partial)) {
      writeCanonicalIndex(indexPath, currentIndex);
    }

    printJson({
      ok: allOk,
      action: 'patch',
      index_path: indexPath,
      dry_run: values['dry-run'],
      partial: values.partial,
      files_processed: sources.length,
      applied: totalApplied,
      errors: allErrors,
      status: buildStatus(currentIndex),
    });

    if (!allOk) {
      process.exit(1);
    }
    return;
  }

  if (command === 'validate') {
    const indexPath = path.resolve(values.index || DEFAULT_INDEX_REL);
    const index = readJsonFile(indexPath);
    const result = validateIndex(index, {
      strict: values.strict,
      configPath: values.config ? path.resolve(values.config) : null,
      repoRoot: values.repo ? path.resolve(values.repo) : inferRepoRootFromIndex(indexPath),
    });
    printJson({
      ok: result.ok,
      strict: values.strict,
      errors: result.errors,
      warnings: result.warnings,
      status: buildStatus(index),
    });
    if (!result.ok) {
      process.exit(1);
    }
    return;
  }

  if (command === 'link') {
    if (positionals.length < 2) {
      throw new Error('Provide at least two fact_index.json paths to link.');
    }
    const loaded = positionals.map((p) => {
      const abs = path.resolve(p);
      return { key: abs, index: readJsonFile(abs) };
    });
    const { entries, report } = linkLoadedIndexes(loaded);
    for (const item of entries) {
      writeCanonicalIndex(item.key, item.index);
    }
    printJson({
      ok: true,
      action: 'link',
      ...report,
    });
    return;
  }

  if (command === 'query') {
    const indexPath = path.resolve(values.index || DEFAULT_INDEX_REL);
    const index = readJsonFile(indexPath);
    const slice = queryIndex(index, {
      section: values.section || 'all',
      category: values.category || null,
      tag: values.tag || null,
      id: values.id || null,
      file: values.file || null,
      exportedOnly: values['exported-only'],
      role: values.role || null,
      identifier: values.identifier || null,
      search: values.search || null,
    });
    printJson(slice);
    return;
  }

  throw new Error(`Unknown command '${command}'. Run with --help for usage.`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
