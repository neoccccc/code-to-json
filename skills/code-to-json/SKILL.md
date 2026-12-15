---
name: code-to-json
description: >-
  Bootstrap a new fact_index.json for an unindexed repository, or regenerate
  one from scratch.
---

# Code-to-JSON

Explore an unindexed repository and generate its initial `fact_index.json` (`v0.3`) single source of truth.

> **Scope Guardrail:** If `<repo_root>/ai-docs/fact_index.json` already exists and the user wants an incremental update, use `fact-index-update` instead (`scan` overwrites prior summaries, tags, and manual cross-repo links).

Resolve `<skill_dir>` to the directory containing this `SKILL.md`. If `fact-cli.mjs` fails with `Cannot find package 'web-tree-sitter'`, run `npm install --prefix <skill_dir>` once.

## Bootstrap Workflow

### Step 1: Run Deterministic Scan
Generate the initial `fact_index.json` (defaults `--out` to `<repo_root>/ai-docs/fact_index.json`; auto-discovers `<repo_root>/fact-taxonomy.json` or `.fact-index/taxonomy.json` when `--config` is omitted; excludes test/fixture/mock/story/minified files by default unless `--include-tests` is passed, and auto-enriches pure barrel re-export modules):

```bash
node <skill_dir>/scripts/fact-cli.mjs scan --repo <repo_root> [--out <repo_root>/ai-docs/fact_index.json] [--config <taxonomy.json>] [--include-tests]
```

### Step 2: Plan Work Shards & Fetch Taxonomy Once
Inspect `recommended_shards`, active `taxonomy`, and `repo_wide_gaps`:

```bash
node <skill_dir>/scripts/fact-cli.mjs plan --index <repo_root>/ai-docs/fact_index.json
```

### Step 3: Enrich Files, Symbols & Facts (`todo` -> `patch`)
Use the compact per-entity `patch` shape (`files` and `symbols` keyed once by ID) plus `facts[]`, and pass `--partial` so valid entries commit even if one item fails validation:

```bash
node <skill_dir>/scripts/fact-cli.mjs patch --index <repo_root>/ai-docs/fact_index.json --partial --input - <<'EOF'
{
  "files": {
    "file:<path>": {
      "summary": "...",
      "tags": ["..."],
      "details": { "role": "...", "responsibilities": ["..."], "side_effects": [], "internal_flow": "..." }
    }
  },
  "symbols": {
    "sym:<path>#<name>:<kind>": {
      "summary": "...",
      "tags": ["..."],
      "details": { "purpose": "...", "behavior": ["..."], "inputs": {}, "outputs": "...", "side_effects": [], "errors": [] }
    }
  },
  "facts": [
    { "id": "fact:<category>:<slug>", "category": "...", "tags": ["..."], "statement": "...", "data": {}, "sources": [{ "file": "file:<path>", "symbol": "sym:...", "lines": [1, 10] }] }
  ]
}
EOF
```

* **If `recommended_shards === 1`**: loop `todo --no-taxonomy --limit 25 --max-lines 3000`, read every listed file in `files_by_directory`, and apply `patch --partial` until `todo.progress.complete === true` (fixing only reported `errors` on retry).
* **If `recommended_shards > 1`**: spawn `N` parallel subagents (one per shard `1/N .. N/N`). Each subagent runs `todo --index <repo_root>/ai-docs/fact_index.json --shard <k>/<N> --all --no-taxonomy` (or paginates with `--offset`), reads its shard files, writes `<repo_root>/.fact_work/patch-shard-<k>.json`, and verifies it via `patch --index <repo_root>/ai-docs/fact_index.json --input <repo_root>/.fact_work/patch-shard-<k>.json --dry-run` before returning. Then the coordinator runs one merge command, patches any remaining `repo_wide_gaps` (`uncovered_env_keys`, `uncovered_scripts`, `uncovered_schema_files`, cross-directory `flow` facts), and removes `<repo_root>/.fact_work`:

```bash
node <skill_dir>/scripts/fact-cli.mjs patch --index <repo_root>/ai-docs/fact_index.json --input-dir <repo_root>/.fact_work --partial
```

### Step 4: Optional Cross-Repo Link
If sibling repositories already have `fact_index.json`, resolve cross-repo package dependencies and `linkable` facts:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/ai-docs/fact_index.json <sibling_repo>/ai-docs/fact_index.json
```

### Step 5: Strict Validation Gate
**You are done only when `todo.progress.complete === true` and `validate --strict` exits `0` (`"ok": true`):**

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/ai-docs/fact_index.json --strict [--config <taxonomy.json>]
```

## Rules

* Mutate `fact_index.json` exclusively through [fact-cli.mjs](./scripts/fact-cli.mjs) (`scan`, `patch`, `link`).
* Follow `plan.taxonomy` dynamically for active `fact_categories` (`required_data`, `require_coverage`) and `entity_tags`.
* Fulfill `needs` for every file and symbol returned by `todo`: supply `symbol.details` only when `"details"` is in `needs` (`detail_tier: "full"`), omit `details` for `"summary"`-tier internal helpers and exported primitive constants, and skip `"ast_only"` symbols omitted from `todo`.
* Reserve `facts[]` for cross-cutting truths (interfaces, flows, config, operations, persistent/external data schemas) populated with verbatim literals, identifiers, env var names, commands, and `sym:`/`file:`/`fact:` IDs; put per-file roles in `files[].details` and per-symbol specs/TS types in `symbols[].details`.

## References

* Read [schema-and-ids.md](./references/schema-and-ids.md) for `file.details`/`symbol.details` shapes, 3-tier symbol rules, ID grammar, default Scoped 5 taxonomy, and compact `patch` examples.
* Read [fact_index.schema.json](./references/fact_index.schema.json) or [taxonomy.schema.json](./references/taxonomy.schema.json) only when diagnosing a schema validation error or authoring a custom `fact-taxonomy.json`.
