#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readJsonFile, writeCanonicalGraph } from './lib/canonical.mjs';
import { scanRepository, syncRepository } from './lib/repo-scan.mjs';
import { buildStats, traverseGraph, validateGraph } from './lib/traverse-validate.mjs';

const DEFAULT_GRAPH_REL = path.join('ai-docs', 'code_graph.json');

const HELP_TEXT = `code-to-json CLI (v0.4 — Lean TypeScript AST Graph)

Usage:
  node graph-cli.mjs <command> [options]

Commands:
  scan      Scan TypeScript files (.ts/.tsx/.mts/.cts) into code_graph.json
              --repo <dir>        Target repository root (default: .)
              --out <file>        Output JSON path (default: <repo>/ai-docs/code_graph.json)
              --repo-id <id>      Explicit repo ID override (e.g. org/service)
              --include-tests     Include test/spec/mock/fixture files (excluded by default)

  sync      Re-scan repository and report added/modified/shifted/deleted nodes
              --repo <dir>        Target repository root (default: .)
              --graph <file>      Existing code_graph.json (default: <repo>/ai-docs/code_graph.json)
              --include-tests     Include test/fixture files (auto-preserved if omitted)

  traverse  Query and traverse nodes and typed edges in code_graph.json
              --graph <file>      Path to code_graph.json (default: ./ai-docs/code_graph.json)
              --search <text>     Find nodes by substring on id, name, qualified_name, or path
              --node-kind <kind>  Filter --search by node kind (class, method, enum_member, ...)
              --node <id>         Inspect node with immediate incoming/outgoing edges and unresolved refs
              --callers <id>      Reverse call graph traversal from node ID
              --callees <id>      Forward call graph traversal from node ID
              --deps <id>         Forward dependency traversal from node ID
              --dependents <id>   Reverse dependency traversal from node ID
              --impact <id>       Reverse transitive impact subgraph (default depth: 3)
              --hierarchy <id>    Ancestors and descendants along extends/implements
              --from <id> --to <id> Shortest directed path between two node IDs
              --depth <n>         Max traversal hops (default: 1; 3 for --impact; 10 for --hierarchy)
              --kinds <k1,k2>     Comma-separated edge kinds filter

  validate  Verify schema structure and graph referential integrity
              --graph <file>      Path to code_graph.json (default: ./ai-docs/code_graph.json)
`;

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

async function main() {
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
      repo: { type: 'string' },
      out: { type: 'string' },
      'repo-id': { type: 'string' },
      graph: { type: 'string' },
      'include-tests': { type: 'boolean', default: false },
      search: { type: 'string' },
      'node-kind': { type: 'string' },
      node: { type: 'string' },
      callers: { type: 'string' },
      callees: { type: 'string' },
      deps: { type: 'string' },
      dependents: { type: 'string' },
      impact: { type: 'string' },
      hierarchy: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      depth: { type: 'string' },
      kinds: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  if (command === 'scan') {
    const repoRoot = path.resolve(values.repo || '.');
    const outPath = path.resolve(values.out || path.join(repoRoot, DEFAULT_GRAPH_REL));
    const graph = await scanRepository(repoRoot, {
      repoId: values['repo-id'] || null,
      includeTests: values['include-tests'],
    });
    const canonical = writeCanonicalGraph(outPath, graph);
    printJson({
      ok: true,
      action: 'scan',
      graph_path: outPath,
      stats: buildStats(canonical),
    });
    return;
  }

  if (command === 'sync') {
    const repoRoot = path.resolve(values.repo || '.');
    const graphPath = path.resolve(values.graph || path.join(repoRoot, DEFAULT_GRAPH_REL));
    if (!fs.existsSync(graphPath)) {
      throw new Error(`Existing graph not found at '${graphPath}'. Run 'scan' first.`);
    }
    const existing = readJsonFile(graphPath);
    const hasIncludeTestsFlag = rawArgs.some(
      (a) => a === '--include-tests' || a === '--no-include-tests' || a.startsWith('--include-tests=')
    );
    const { graph, report } = await syncRepository(repoRoot, existing, {
      includeTests: hasIncludeTestsFlag ? values['include-tests'] : undefined,
    });
    const canonical = writeCanonicalGraph(graphPath, graph);
    printJson({
      ok: true,
      action: 'sync',
      graph_path: graphPath,
      report,
      stats: buildStats(canonical),
    });
    return;
  }

  if (command === 'traverse') {
    const graphPath = path.resolve(values.graph || DEFAULT_GRAPH_REL);
    const graph = readJsonFile(graphPath);
    let parsedDepth;
    if (values.depth !== undefined) {
      parsedDepth = Number.parseInt(values.depth, 10);
      if (Number.isNaN(parsedDepth) || parsedDepth < 1) {
        throw new Error(`Invalid --depth value '${values.depth}'. Expected a positive integer.`);
      }
    }
    const result = traverseGraph(graph, {
      search: values.search || null,
      nodeKind: values['node-kind'] || null,
      node: values.node || null,
      callers: values.callers || null,
      callees: values.callees || null,
      deps: values.deps || null,
      dependents: values.dependents || null,
      impact: values.impact || null,
      hierarchy: values.hierarchy || null,
      from: values.from || null,
      to: values.to || null,
      depth: parsedDepth,
      kinds: values.kinds || null,
    });
    printJson(result);
    return;
  }

  if (command === 'validate') {
    const graphPath = path.resolve(values.graph || DEFAULT_GRAPH_REL);
    const graph = readJsonFile(graphPath);
    const result = validateGraph(graph);
    printJson({
      ok: result.ok,
      errors: result.errors,
      stats: buildStats(graph),
    });
    if (!result.ok) {
      process.exit(1);
    }
    return;
  }

  throw new Error(`Unknown command '${command}'. Run with --help for usage.`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
