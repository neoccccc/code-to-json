---
name: code-to-json
description: >-
  Scan, sync, validate, or traverse a TypeScript codebase as a lean deterministic
  AST relationship graph (code_graph.json v0.4) with unified nodes, typed edges,
  and stable IDs for decoupled enrichment.
---

# Code-to-JSON (TypeScript AST Graph)

Generate, incrementally sync, and traverse a deterministic `ai-docs/code_graph.json` (`v0.4`) for TypeScript repositories (`.ts`, `.tsx`, `.mts`, `.cts`).

Resolve `<skill_dir>` to the directory containing this `SKILL.md`. If `graph-cli.mjs` fails with `Cannot find package 'web-tree-sitter'`, run `npm install --prefix <skill_dir>` once.

## Workflow

### Step 1: Scan or Sync the Graph
* **Initial build** (creates `<repo_root>/ai-docs/code_graph.json`; excludes tests/fixtures/minified files unless `--include-tests` is passed):

```bash
node <skill_dir>/scripts/graph-cli.mjs scan --repo <repo_root> [--out <repo_root>/ai-docs/code_graph.json] [--include-tests]
```

* **Incremental refresh** (when `code_graph.json` already exists; emits `nodes_added`, `nodes_modified`, `nodes_shifted`, `nodes_deleted` for downstream enrichment staleness checks):

```bash
node <skill_dir>/scripts/graph-cli.mjs sync --repo <repo_root> [--graph <repo_root>/ai-docs/code_graph.json]
```

### Step 2: Validate Graph Integrity
Run the validator and confirm it exits `0` (`"ok": true`):

```bash
node <skill_dir>/scripts/graph-cli.mjs validate --graph <repo_root>/ai-docs/code_graph.json
```

### Step 3: Traverse Relationships
Use `traverse` to inspect nodes, callers/callees, dependencies, transitive impact, type hierarchies, or shortest paths (`node <skill_dir>/scripts/graph-cli.mjs --help` for all flags):

```bash
node <skill_dir>/scripts/graph-cli.mjs traverse --graph <repo_root>/ai-docs/code_graph.json --search <name>
node <skill_dir>/scripts/graph-cli.mjs traverse --graph <repo_root>/ai-docs/code_graph.json --node <node_id>
node <skill_dir>/scripts/graph-cli.mjs traverse --graph <repo_root>/ai-docs/code_graph.json --impact <node_id> --depth 3
node <skill_dir>/scripts/graph-cli.mjs traverse --graph <repo_root>/ai-docs/code_graph.json --hierarchy <node_id>
node <skill_dir>/scripts/graph-cli.mjs traverse --graph <repo_root>/ai-docs/code_graph.json --from <id1> --to <id2>
```

## Rules

* Mutate `code_graph.json` exclusively through [graph-cli.mjs](./scripts/graph-cli.mjs) (`scan`, `sync`).
* Keep LLM-authored summaries, tags, or facts in a separate enrichment file joined on `node.id` and checked against `node.hash`, keeping `code_graph.json` 100% deterministic.

## References

* Read [graph-schema.md](./references/graph-schema.md) when designing downstream traversal consumers or linking a separate enrichment file via `id` and `hash`.
* Read [code_graph.schema.json](./references/code_graph.schema.json) when diagnosing a schema validation error.
