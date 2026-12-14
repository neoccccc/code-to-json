---
name: code-to-json
description: >-
  Bootstrap a new fact_index.json for an unindexed repository, or regenerate
  one from scratch.
---

# Code-to-JSON

Explore an unindexed repository and generate its initial `fact_index.json` (`v0.3`) single source of truth.

> **Scope Guardrail:** If `<repo_root>/fact_index.json` already exists and the user wants an incremental update, use `fact-index-update` instead (`scan` overwrites prior summaries, tags, and manual cross-repo links).

Resolve `<skill_dir>` to the directory containing this `SKILL.md`. If `fact-cli.mjs` fails with `Cannot find package 'web-tree-sitter'`, run `npm install --prefix <skill_dir>` once.

## Bootstrap Workflow

### Step 1: Run Deterministic Scan
Generate the initial `fact_index.json` (auto-discovers `<repo_root>/fact-taxonomy.json` or `.fact-index/taxonomy.json` when `--config` is omitted, otherwise uses built-in defaults):

```bash
node <skill_dir>/scripts/fact-cli.mjs scan --repo <repo_root> --out <repo_root>/fact_index.json [--config <taxonomy.json>]
```

### Step 2: Loop `todo` -> `patch` Until `todo.progress.complete === true`
Fetch the next batch and active `taxonomy` rules:

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json --limit 15 --max-lines 1500
```

For repos with `> 50` files, partition top-level directories with `todo --dir <prefix>` across parallel read-only subagents, then apply returned patches sequentially.

For each batch, read the full source of every file in `files_by_directory` and apply a patch covering all files, symbols, and cross-cutting facts:

```bash
node <skill_dir>/scripts/fact-cli.mjs patch --index <repo_root>/fact_index.json --input - <<'EOF'
{
  "file_summaries": { "file:<path>": "..." },
  "file_details": { "file:<path>": { "role": "...", "responsibilities": ["..."], "side_effects": ["..."], "internal_flow": "..." } },
  "file_tags": { "file:<path>": ["..."] },
  "symbol_summaries": { "sym:<path>#<name>:<kind>": "..." },
  "symbol_details": { "sym:<path>#<name>:<kind>": { "purpose": "...", "behavior": ["..."], "inputs": {}, "outputs": "...", "side_effects": [], "errors": [] } },
  "symbol_tags": { "sym:<path>#<name>:<kind>": ["..."] },
  "facts": [
    { "id": "fact:<category>:<slug>", "category": "...", "tags": ["..."], "statement": "...", "data": {}, "sources": [{ "file": "file:<path>", "symbol": "sym:...", "lines": [1, 10] }] }
  ]
}
EOF
```

### Step 3: Optional Cross-Repo Link
If sibling repositories already have `fact_index.json`, resolve cross-repo package dependencies and `linkable` facts:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/fact_index.json <sibling_repo>/fact_index.json
```

### Step 4: Strict Validation Gate
**You are done only when `todo.progress.complete === true` and `validate --strict` exits `0` (`"ok": true`):**

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict [--config <taxonomy.json>]
```

## Rules

* Mutate `fact_index.json` exclusively through [fact-cli.mjs](./scripts/fact-cli.mjs) (`scan`, `patch`, `link`).
* Follow `todo.taxonomy` dynamically for active `fact_categories` (`required_data`, `require_coverage`) and `entity_tags`.
* Document 100% of code/config files and 100% of public and internal/private symbols (all kinds, including primitive constants, variables, and properties) with `summary`, `details`, and `tags` regardless of docstrings.
* Reserve `facts[]` for cross-cutting truths (interfaces, flows, config, operations, persistent/external data schemas) populated with verbatim literals, identifiers, env var names, commands, and `sym:`/`file:`/`fact:` IDs; put per-file roles in `files[].details` and per-symbol specs/TS types in `symbols[].details`.

## References

* Read [schema-and-ids.md](./references/schema-and-ids.md) for `file_details`/`symbol_details` shapes, ID grammar, default Scoped 5 taxonomy, and a full `patch` payload example.
* Read [fact_index.schema.json](./references/fact_index.schema.json) or [taxonomy.schema.json](./references/taxonomy.schema.json) only when diagnosing a schema validation error or authoring a custom `fact-taxonomy.json`.
