#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  compareStrings,
  readJsonFile,
  writeJsonFile,
  writeTextFile,
} from './lib/canonical.mjs';
import {
  applySectionPatch,
  assembleDocument,
  buildTodoBatch,
  discoverContracts,
  getDocumentStatus,
  inferRepoRootFromIndex,
  prepareDocument,
  resolveDocPaths,
  validateDocument,
} from './lib/doc-engine.mjs';

const HELP_TEXT = `doc-generate CLI (v0.1 for Document Contracts v0.1 + fact_index v0.3)

Usage:
  node doc-cli.mjs <command> [options]

Commands:
  discover   Discover available *.contract.json files in the repo and report generation/update status
               --repo <dir>            Repo root to scan (default: inferred from --index or .)
               --index <file>          Path to repo fact_index.json (default: <repo>/ai-docs/fact_index.json)
               --contracts-dir <dir>   Optional explicit directory to scan for *.contract.json files
               --sibling-index <file>  Optional sibling repo fact_index.json (repeatable)

  prepare    Lint contract, render deterministic sections, reuse unchanged synthesized
             sections in the lockfile, and mark stale/new sections for synthesis
               --contract <file>       Path to *.contract.json (required)
               --index <file>          Path to repo fact_index.json (default: <repo>/ai-docs/fact_index.json)
               --sibling-index <file>  Optional sibling repo fact_index.json (repeatable)
               --out <file>            Override output Markdown path (default: <repo>/ai-docs/generated/<doc>.md)
               --lock <file>           Override lockfile path (default: <repo>/ai-docs/.doc-contracts/<id>.lock.json)
               --repo <dir>            Override repo root directory
               --force                 Mark all synthesized sections stale for full regeneration

  todo       Emit pending synthesized sections with hydrated payloads, format rules, and manual blocks
               --contract <file>       Path to *.contract.json (required)
               --index <file>          Path to repo fact_index.json (default: <repo>/ai-docs/fact_index.json)
               --sibling-index <file>  Optional sibling repo fact_index.json (repeatable)
               --out <file>            Override output Markdown path (default: <repo>/ai-docs/generated/<doc>.md)
               --lock <file>           Override lockfile path (default: <repo>/ai-docs/.doc-contracts/<id>.lock.json)
               --repo <dir>            Override repo root directory
               --instance <id>         Fetch a single pending section instance_id
               --limit <n>             Max section instances to return
               --max-tokens <n>        Approximate payload token budget per batch (default: 12000)
               --shard <k>/<N>         Emit balanced shard k of N for parallel subagents

  patch      Validate and commit synthesized section outputs into the lockfile
               --contract <file>       Path to *.contract.json (required)
               --index <file>          Path to repo fact_index.json (default: <repo>/ai-docs/fact_index.json)
               --sibling-index <file>  Optional sibling repo fact_index.json (repeatable)
               --lock <file>           Override lockfile path (default: <repo>/ai-docs/.doc-contracts/<id>.lock.json)
               --repo <dir>            Override repo root directory
               --input <file|->        JSON patch file or '-' for stdin (repeatable)
               --input-dir <dir>       Directory of *.json shard patches to merge in sorted order
               --partial               Commit valid sections even if others fail validation
               --dry-run               Validate patch without writing the lockfile

  assemble   Assemble the final Markdown file from the lockfile, preserving manual blocks
               --contract <file>       Path to *.contract.json (required)
               --index <file>          Path to repo fact_index.json (default: <repo>/ai-docs/fact_index.json)
               --out <file>            Override output Markdown path (default: <repo>/ai-docs/generated/<doc>.md)
               --lock <file>           Override lockfile path (default: <repo>/ai-docs/.doc-contracts/<id>.lock.json)
               --repo <dir>            Override repo root directory

  validate   Verify lockfile freshness, section rules, index freshness, and output sync
               --contract <file>       Path to *.contract.json (required)
               --index <file>          Path to repo fact_index.json (default: <repo>/ai-docs/fact_index.json)
               --sibling-index <file>  Optional sibling repo fact_index.json (repeatable)
               --out <file>            Override output Markdown path (default: <repo>/ai-docs/generated/<doc>.md)
               --lock <file>           Override lockfile path (default: <repo>/ai-docs/.doc-contracts/<id>.lock.json)
               --repo <dir>            Override repo root directory
               --strict                Fail if fact_index.json has stale items (unless --allow-stale)
               --allow-stale           Allow stale fact_index.json items under --strict

  status     Read-only drift report comparing contract + fact_index.json against lockfile and Markdown
               --contract <file>       Path to *.contract.json (required)
               --index <file>          Path to repo fact_index.json (default: <repo>/ai-docs/fact_index.json)
               --sibling-index <file>  Optional sibling repo fact_index.json (repeatable)
               --out <file>            Override output Markdown path (default: <repo>/ai-docs/generated/<doc>.md)
               --lock <file>           Override lockfile path (default: <repo>/ai-docs/.doc-contracts/<id>.lock.json)
               --repo <dir>            Override repo root directory
`;

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function fail(message, extra = {}) {
  printJson({ ok: false, error: message, ...extra });
  process.exit(1);
}

function readOptionalJson(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return readJsonFile(filePath);
}

function readOptionalText(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

function parseIntOpt(raw, name) {
  if (raw === undefined) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) {
    fail(`Invalid ${name} '${raw}': expected positive integer.`);
  }
  return n;
}

function loadMergedPatchInput(inputFiles, inputDir) {
  const sources = [];

  if (inputDir) {
    const absDir = path.resolve(inputDir);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      fail(`Input directory '${absDir}' does not exist.`);
    }
    const files = fs
      .readdirSync(absDir)
      .filter((f) => f.endsWith('.json'))
      .sort(compareStrings)
      .map((f) => path.join(absDir, f));
    if (files.length === 0) {
      fail(`No *.json patch files found in '${absDir}'.`);
    }
    for (const f of files) {
      sources.push({ label: path.basename(f), data: readJsonFile(f) });
    }
  }

  for (const inp of inputFiles || []) {
    if (inp === '-') {
      const raw = fs.readFileSync(0, 'utf8');
      sources.push({ label: 'stdin', data: JSON.parse(raw) });
    } else {
      sources.push({ label: inp, data: readJsonFile(inp) });
    }
  }

  if (sources.length === 0) {
    fail('Provide --input <file|-> or --input-dir <dir>.');
  }

  if (sources.length === 1) {
    return sources[0].data;
  }

  const mergedSections = {};
  for (const src of sources) {
    if (!src.data || typeof src.data !== 'object' || !src.data.sections || typeof src.data.sections !== 'object' || Array.isArray(src.data.sections)) {
      fail(`Patch source '${src.label}' must contain a 'sections' object.`);
    }
    for (const [instId, val] of Object.entries(src.data.sections)) {
      if (Object.prototype.hasOwnProperty.call(mergedSections, instId)) {
        fail(`Duplicate section instance_id '${instId}' across patch inputs (conflict in '${src.label}').`);
      }
      mergedSections[instId] = val;
    }
  }

  return { sections: mergedSections };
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
      contract: { type: 'string' },
      'contracts-dir': { type: 'string' },
      index: { type: 'string' },
      'sibling-index': { type: 'string', multiple: true },
      out: { type: 'string' },
      lock: { type: 'string' },
      repo: { type: 'string' },
      force: { type: 'boolean', default: false },
      instance: { type: 'string' },
      limit: { type: 'string' },
      'max-tokens': { type: 'string' },
      shard: { type: 'string' },
      input: { type: 'string', multiple: true },
      'input-dir': { type: 'string' },
      partial: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      'allow-stale': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  if (command === 'discover') {
    const repoRoot = path.resolve(
      values.repo || (values.index ? inferRepoRootFromIndex(values.index) : '.')
    );
    const indexPath = path.resolve(
      values.index || path.join(repoRoot, 'ai-docs', 'fact_index.json')
    );
    const index = readOptionalJson(indexPath);
    const siblingIndexes = (values['sibling-index'] || []).map((p) => readJsonFile(p));
    const result = discoverContracts({
      repoRoot,
      indexPath,
      index,
      siblingIndexes,
      contractsDir: values['contracts-dir'] || null,
    });
    printJson(result);
    return;
  }

  if (!values.contract) fail('Missing required --contract <file>.');

  const contractPath = path.resolve(values.contract);
  const indexPath = path.resolve(
    values.index || path.join(path.resolve(values.repo || '.'), 'ai-docs', 'fact_index.json')
  );
  const contract = readJsonFile(contractPath);
  const index = readJsonFile(indexPath);
  const siblingIndexes = (values['sibling-index'] || []).map((p) => readJsonFile(p));

  const paths = resolveDocPaths({
    contract,
    indexPath,
    outPath: values.out,
    lockPath: values.lock,
    repoRoot: values.repo,
  });

  if (command === 'prepare') {
    const existingLock = readOptionalJson(paths.lockPath);
    const existingMarkdown = readOptionalText(paths.outPath);
    const result = prepareDocument({
      contract,
      contractPath,
      index,
      siblingIndexes,
      existingLock,
      existingMarkdown,
      outPath: paths.outPath,
      lockPath: paths.lockPath,
      repoRoot: paths.repoRoot,
      force: values.force,
    });

    if (!result.ok) {
      printJson(result);
      process.exit(1);
    }

    writeJsonFile(paths.lockPath, result.lock);
    const { lock: _omitLock, ...summary } = result;
    printJson({
      action: 'prepare',
      ...summary,
    });
    return;
  }

  if (command === 'todo') {
    const lock = readOptionalJson(paths.lockPath);
    const existingMarkdown = readOptionalText(paths.outPath);
    const limit = parseIntOpt(values.limit, '--limit');
    const maxTokens =
      values['max-tokens'] !== undefined ? parseIntOpt(values['max-tokens'], '--max-tokens') : 12000;

    const result = buildTodoBatch({
      contract,
      index,
      siblingIndexes,
      lock,
      existingMarkdown,
      instanceId: values.instance || null,
      limit,
      maxTokens,
      shard: values.shard || null,
    });

    printJson(result);
    process.exit(result.ok ? 0 : 1);
  }

  if (command === 'patch') {
    const lock = readOptionalJson(paths.lockPath);
    const patchData = loadMergedPatchInput(values.input, values['input-dir']);
    const result = applySectionPatch({
      contract,
      index,
      siblingIndexes,
      lock,
      patchData,
      partial: values.partial,
      dryRun: values['dry-run'],
    });

    if (!values['dry-run'] && (result.ok || (values.partial && result.applied.length > 0))) {
      writeJsonFile(paths.lockPath, result.lock);
    }

    const { lock: _omitLock, ...summary } = result;
    printJson({
      action: 'patch',
      lock_path: paths.lockPath,
      ...summary,
    });
    process.exit(result.ok ? 0 : 1);
  }

  if (command === 'assemble') {
    const lock = readOptionalJson(paths.lockPath);
    const existingMarkdown = readOptionalText(paths.outPath);
    const result = assembleDocument({
      contract,
      index,
      lock,
      existingMarkdown,
    });

    if (!result.ok) {
      printJson(result);
      process.exit(1);
    }

    writeTextFile(paths.outPath, result.markdown);
    writeJsonFile(paths.lockPath, result.lock);

    printJson({
      ok: true,
      action: 'assemble',
      contract_id: contract.id,
      output_path: paths.outPath,
      lock_path: paths.lockPath,
      output_sha256: result.output_sha256,
      manual_blocks_preserved: result.manual_blocks_preserved,
    });
    return;
  }

  if (command === 'validate') {
    const lock = readOptionalJson(paths.lockPath);
    const existingMarkdown = readOptionalText(paths.outPath);
    const result = validateDocument({
      contract,
      index,
      siblingIndexes,
      lock,
      existingMarkdown,
      strict: values.strict,
      allowStale: values['allow-stale'],
    });

    printJson({
      action: 'validate',
      output_path: paths.outPath,
      lock_path: paths.lockPath,
      ...result,
    });
    process.exit(result.ok ? 0 : 1);
  }

  if (command === 'status') {
    const lock = readOptionalJson(paths.lockPath);
    const existingMarkdown = readOptionalText(paths.outPath);
    const result = getDocumentStatus({
      contract,
      index,
      siblingIndexes,
      lock,
      existingMarkdown,
    });

    printJson({
      action: 'status',
      output_path: paths.outPath,
      lock_path: paths.lockPath,
      ...result,
    });
    process.exit(result.ok ? 0 : 1);
  }

  fail(`Unknown command '${command}'. Run with --help for usage.`);
}

try {
  main();
} catch (err) {
  fail(err?.message || String(err));
}
