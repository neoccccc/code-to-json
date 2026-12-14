---
name: fact-index-update
description: >-
  Incrementally sync an existing fact_index.json after code changes,
  taxonomy config updates, or linked-repo contract changes.
---

# Fact Index Update

Incrementally synchronize an existing `fact_index.json` (`v0.3`) across changed files, taxonomy updates, and linked repositories.

> **Precondition:** `<repo_root>/fact_index.json` must already exist (use `code-to-json` to bootstrap an unindexed repo). Run `sync`, never `scan`, on an existing index.

Resolve `<skill_dir>` to the directory containing this `SKILL.md`. If `fact-cli.mjs` fails with `Cannot find package 'web-tree-sitter'`, run `npm install --prefix <skill_dir>` once.

## Incremental Update Workflow

### Step 1: Sync AST, Taxonomy & Staleness Cascade
Run `sync` against `<repo_root>/fact_index.json` (pass `--config` if using a taxonomy path outside `fact-taxonomy.json` or `.fact-index/taxonomy.json`):

```bash
node <skill_dir>/scripts/fact-cli.mjs sync --repo <repo_root> --index <repo_root>/fact_index.json [--config <taxonomy.json>]
```

### Step 2: Optional Cross-Repo Link
If sibling repositories' `fact_index.json` files are present, run `link` to resolve `linkable` `provider`/`consumer` facts and check `target_hash` for upstream contract changes:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/fact_index.json <sibling_repo>/fact_index.json [...]
```

### Step 3: Loop `todo` -> `patch` Until `todo.progress.complete === true`
Fetch stale/added items, active `taxonomy`, and any completeness gaps:

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json --limit 15 --max-lines 1500
```

For each batch, read the modified/added files cited in `todo`, resolve stale items in topological order (`dependency_depth: 0` upward), audit `existing_summary`/`existing_details`/`existing_tags`, and apply a targeted patch:

* **`file_summaries` / `symbol_summaries`**: Update summaries for added or modified files and symbols.
* **`file_details` / `symbol_details`**: Supply or audit structured `details` against AST metadata (`params`, `throws`, `branches`, `line_count`, `env_keys`).
* **`file_tags` / `symbol_tags`**: Assign valid tags from `todo.taxonomy.entity_tags.values` (and replace any removed strict tags flagged by `tag_errors`).
* **`facts` (upsert)**: Rewrite `statement`, `tags`, `data`, and `sources` for stale facts, or migrate/replace facts flagged with `taxonomy_category_removed:<cat>` or `taxonomy_category_changed:<cat>`.
* **`delete_facts`**: Pass `["fact:..."]` for obsolete or removed-category facts.
* **`mark_fresh`**: Pass `["file:...", "sym:...", "fact:..."]` only when `existing_summary`, `existing_details`, `existing_tags`, and `detail_errors`/`tag_errors` are 100% accurate and valid.
* **`add_links`**: Attach `"origin": "manual"` cross-repo links when needed.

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
  ],
  "delete_facts": [],
  "mark_fresh": []
}
EOF
```

### Step 4: Strict Validation Gate
**You are done only when `todo.progress.complete === true` and `validate --strict` exits `0` (`"ok": true`):**

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict [--config <taxonomy.json>]
```

## Rules

* Mutate `fact_index.json` exclusively through [fact-cli.mjs](./scripts/fact-cli.mjs) (`sync`, `patch`, `link`).
* Follow `todo.taxonomy` dynamically and keep `summary`, `details`, and `tags` complete for 100% of code/config files and 100% of symbols (all kinds, including primitive constants, variables, and properties).
* Populate updated or newly added `facts[]` with verbatim values satisfying `todo.taxonomy.fact_categories[category].required_data` and valid `sources`.

## References

* Read [update-and-cascade.md](./references/update-and-cascade.md) when `todo` reports an unfamiliar `stale_reason` prefix, when auditing `existing_details`/`detail_errors`, or for a full `patch` payload example.
* Read [fact_index.schema.json](./references/fact_index.schema.json) or [taxonomy.schema.json](./references/taxonomy.schema.json) only when diagnosing a schema validation error or custom `fact-taxonomy.json` issue.
