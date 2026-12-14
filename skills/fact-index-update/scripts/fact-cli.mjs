#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readJsonFile, writeCanonicalIndex } from './lib/canonical.mjs';
import { buildStatus, buildTodo, linkLoadedIndexes, queryIndex } from './lib/link-query.mjs';
import { applyPatch, validateIndex } from './lib/patch-validate.mjs';
import { scanRepository, syncRepository } from './lib/repo-scan.mjs';

const HELP_TEXT = `code-to-json CLI (v0.3)

Usage:
  node fact-cli.mjs <command> [options]

Commands:
  scan      Scan repository AST/files and generate initial fact_index.json
              --repo <dir>        Target repository root (default: .)
              --out <file>        Output JSON path (default: <repo>/fact_index.json)
              --repo-id <id>      Explicit repo ID override (e.g. org/service)
              --config <file>     Optional taxonomy config JSON (default: auto-discover fact-taxonomy.json)

  sync      Incrementally update existing fact_index.json after code/PR changes
              --repo <dir>        Target repository root (default: .)
              --index <file>      Existing fact_index.json (default: <repo>/fact_index.json)
              --config <file>     Optional taxonomy config JSON (default: auto-discover or preserve existing)

  status    Print coverage and staleness summary for fact_index.json
              --index <file>      Path to fact_index.json (default: ./fact_index.json)

  todo      List unenriched or stale files, symbols, and facts in directory batches
              --index <file>      Path to fact_index.json (default: ./fact_index.json)
              --limit <n>         Max files per batch (default: 15)
              --max-lines <n>     Max cumulative file lines per batch (default: 1500)
              --dir <prefix>      Filter queue to a specific directory subtree (for parallel batches)

  patch     Apply semantic summaries, file_details, file_tags, symbol_details, symbol_tags, facts, and links
              --index <file>      Path to fact_index.json (default: ./fact_index.json)
              --input <file|->    JSON patch file path, or '-' to read stdin

  validate  Validate structure, IDs, taxonomy tags, required concrete data, and source bounds
              --index <file>      Path to fact_index.json (default: ./fact_index.json)
              --config <file>     Optional taxonomy config JSON to verify hash match against index
              --repo <dir>        Repository root for relative config paths (default: index parent dir)
              --strict            Fail if any file, symbol, or fact is stale or completeness gates fail

  link      Resolve cross-repo package and linkable provider/consumer facts
              <index1> <index2> [...]   Paths to two or more fact_index.json files

  query     Slice fact_index.json for downstream Document Contracts
              --index <file>      Path to fact_index.json (default: ./fact_index.json)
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

function readPatchPayload(inputArg) {
  if (!inputArg || inputArg === '-') {
    const raw = fs.readFileSync(0, 'utf8');
    return JSON.parse(raw);
  }
  return readJsonFile(path.resolve(inputArg));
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
      input: { type: 'string' },
      limit: { type: 'string' },
      'max-lines': { type: 'string' },
      dir: { type: 'string' },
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
    const outPath = path.resolve(values.out || path.join(repoRoot, 'fact_index.json'));
    const index = await scanRepository(repoRoot, {
      outPath,
      repoId: values['repo-id'] || null,
      configPath: values.config ? path.resolve(values.config) : null,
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
    const indexPath = path.resolve(values.index || path.join(repoRoot, 'fact_index.json'));
    if (!fs.existsSync(indexPath)) {
      throw new Error(`Existing index not found at '${indexPath}'. Run 'scan' first.`);
    }
    const existing = readJsonFile(indexPath);
    const { index, report } = await syncRepository(repoRoot, existing, {
      outPath: indexPath,
      configPath: values.config ? path.resolve(values.config) : null,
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
    const indexPath = path.resolve(values.index || './fact_index.json');
    const index = readJsonFile(indexPath);
    printJson(buildStatus(index));
    return;
  }

  if (command === 'todo') {
    const indexPath = path.resolve(values.index || './fact_index.json');
    const index = readJsonFile(indexPath);
    const parsedLimit = values.limit ? Number.parseInt(values.limit, 10) : 15;
    const limit = Number.isNaN(parsedLimit) ? 15 : parsedLimit;
    const parsedMaxLines = values['max-lines'] ? Number.parseInt(values['max-lines'], 10) : 1500;
    const maxLines = Number.isNaN(parsedMaxLines) ? 1500 : parsedMaxLines;
    printJson(buildTodo(index, { limit, maxLines, dir: values.dir || null }));
    return;
  }

  if (command === 'patch') {
    const indexPath = path.resolve(values.index || './fact_index.json');
    const existing = readJsonFile(indexPath);
    const patch = readPatchPayload(values.input);
    const result = applyPatch(existing, patch, {
      allowOverwriteFacts: !values['no-overwrite'],
    });
    if (!result.ok) {
      printJson({ ok: false, errors: result.errors });
      process.exit(1);
    }
    writeCanonicalIndex(indexPath, result.index);
    printJson({
      ok: true,
      action: 'patch',
      index_path: indexPath,
      status: buildStatus(result.index),
    });
    return;
  }

  if (command === 'validate') {
    const indexPath = path.resolve(values.index || './fact_index.json');
    const index = readJsonFile(indexPath);
    const result = validateIndex(index, {
      strict: values.strict,
      configPath: values.config ? path.resolve(values.config) : null,
      repoRoot: values.repo ? path.resolve(values.repo) : path.dirname(indexPath),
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
    const indexPath = path.resolve(values.index || './fact_index.json');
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
