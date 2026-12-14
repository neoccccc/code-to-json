---
name: fact-index-update
description: >-
  Incrementally update an existing fact_index.json after code edits, commits, PR
  diffs, taxonomy config updates, or cross-repo contract changes using
  deterministic Tree-sitter AST diffing and cascading staleness resolution. Use
  when a repository already has fact_index.json and code, taxonomy config, or
  linked sibling repositories have changed. Do not use to bootstrap a brand-new
  fact_index.json from scratch (use code-to-json instead).
---

# Fact Index Update (`fact-index-update`)

Incrementally synchronize an existing **`fact_index.json`** (`v0.3`) after PRs, commits, local edits, `fact-taxonomy.json` updates, or upstream cross-repo contract changes — updating only impacted symbols, tags, and cascaded facts while keeping clean, conflict-free Git diffs.

> **Precondition:** `<repo_root>/fact_index.json` must already exist. If the repository has no `fact_index.json` yet, **use the `code-to-json` skill** to bootstrap it first. **Never run `scan` on an existing `fact_index.json`.**

Read detailed cascade reason codes, JSON Schema, and taxonomy rules as needed:
* [update-and-cascade.md](./references/update-and-cascade.md)
* [fact_index.schema.json](./references/fact_index.schema.json)
* [taxonomy.schema.json](./references/taxonomy.schema.json)

---

## Core Update Rules

1. **Always start with `sync` (and `link` if multi-repo), never `scan`.** `sync` preserves unchanged `summary`, `details`, and `tags`, shifts line numbers automatically via symbol `hash`, migrates renamed files (including rewriting renamed `file:` and `sym:` IDs inside `file.details`, `symbol.details`, and `fact.data`), reconciles `taxonomy` changes (`--config` or auto-discovered `fact-taxonomy.json`), and computes the exact deterministic staleness cascade via Tree-sitter (`calls` + `refs`) and `fact.data` references.
2. **Keep `summary`, `details`, and `tags` complete for 100% of code/config files and 100% of symbols** (including primitive constants, variables, and properties — no primitive-value exemption) per `todo.taxonomy`.
3. **Never hand-edit `fact_index.json`.** Apply updates strictly via [fact-cli.mjs](./scripts/fact-cli.mjs) `patch` so ID validation, AST-backed `details` validation, taxonomy tag/category checks, `patch`-time cascade checks, and canonical sorting stay intact.
4. **Resolve `stale_facts` in topological order (`dependency_depth: 0` upward).**
5. **Keep concrete `data` values mandatory.** Updated or newly added `facts[]` must satisfy `todo.taxonomy.fact_categories[category].required_data` and cite `sources`.

---

## Incremental Update Workflow

### Step 0: Verify CLI & Dependencies
Resolve `<skill_dir>` to the directory containing this `SKILL.md` and check the CLI:

```bash
node <skill_dir>/scripts/fact-cli.mjs --help
```

Only if Node reports `Cannot find package 'web-tree-sitter'`, install this skill's `package.json` dependencies once:

```bash
npm install --prefix <skill_dir>
```

### Step 1: Synchronize AST, Taxonomy & Compute Staleness Cascade
Run `sync` against the repository's existing `fact_index.json` (pass `--config` if using a custom taxonomy path outside `fact-taxonomy.json` / `.fact-index/taxonomy.json`):

```bash
node <skill_dir>/scripts/fact-cli.mjs sync --repo <repo_root> --index <repo_root>/fact_index.json [--config <taxonomy.json>]
```

Inspect `report` in stdout:
* `shifted_unchanged_symbols`: Line ranges already updated automatically (`summary`, `details`, `tags`, and `stale: false` preserved).
* `renamed_files`: `summary`, `details`, `tags`, `sources`, and embedded `file:`/`sym:` IDs inside `details` and `fact.data` migrated automatically.
* `added_files` / `modified_files` / `added_symbols` / `modified_symbols` / `stale_facts`: Items flagged `stale: true` for review.
* `taxonomy_changed` / `taxonomy_diff`: Reports added/removed/changed categories or tags; invalidated entities and facts are queued in `todo`.

### Step 2: Optional Cross-Repo Sync (`link`)
When sibling repositories' `fact_index.json` files are also present, run `link` to resolve `linkable` `provider`/`consumer` facts and check `target_hash` for upstream contract changes:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/fact_index.json <sibling_repo>/fact_index.json [...]
```

### Step 3: Inspect the Topological Work Queue (`todo`)
Fetch stale/added items, active `taxonomy`, and any completeness gaps (`untagged_files_remaining`, `untagged_symbols_remaining`, `uncovered_env_keys_remaining`, `uncovered_scripts_remaining`, `uncovered_schema_files_remaining`):

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json --limit 15 --max-lines 1500
```

Loop through batches until `todo.progress.complete === true`.

### Step 4: Read Changed Code, Audit Existing Details & Apply Targeted Patches
Read **only** the modified/added files and symbols cited in `todo`, working from `dependency_depth: 0` upward. Audit `existing_summary`, `existing_details`, and `existing_tags` before updating or calling `mark_fresh`:

* **`file_summaries` / `symbol_summaries`**: Update summaries for added/modified files and symbols.
* **`file_details` / `symbol_details`**: Supply or audit structured `details` against AST metadata (`params`, `throws`, `branches`, `line_count`, `env_keys`).
* **`file_tags` / `symbol_tags`**: Assign valid tags from `todo.taxonomy.entity_tags.values` (and replace any removed strict tags flagged by `tag_errors`).
* **`facts` (upsert)**: Rewrite `statement`, `tags`, `data`, and `sources` for stale facts, or migrate/replace facts whose category was removed (`taxonomy_category_removed:<cat>`) or whose `required_data` changed (`taxonomy_category_changed:<cat>`).
* **`delete_facts`**: Pass `["fact:..."]` for obsolete or removed-category facts.
* **`mark_fresh`**: Pass `["file:...", "sym:...", "fact:..."]` **only** when `existing_summary`, `existing_details`, `existing_tags`, and `detail_errors`/`tag_errors` are 100% accurate and valid.
* **`add_links`**: Attach `"origin": "manual"` cross-repo links when needed.

```bash
node <skill_dir>/scripts/fact-cli.mjs patch --index <repo_root>/fact_index.json --input - <<'EOF'
{
  "file_summaries": {
    "file:src/upload.js": "Handles multipart upload validation and persistence."
  },
  "file_details": {
    "file:src/upload.js": {
      "role": "HTTP upload handler module",
      "responsibilities": [
        "Defines MAX_BYTES upload size ceiling",
        "Validates incoming upload payload sizes in handleUpload"
      ],
      "side_effects": ["Persists accepted upload payloads to storage"],
      "internal_flow": "handleUpload checks payload byte length against MAX_BYTES before writing to storage."
    }
  },
  "file_tags": {
    "file:src/upload.js": ["interface", "security"]
  },
  "symbol_summaries": {
    "sym:src/upload.js#MAX_BYTES:constant": "Maximum permitted upload size in bytes (50MB).",
    "sym:src/upload.js#handleUpload:function": "Validates payload against 50MB MAX_BYTES limit."
  },
  "symbol_details": {
    "sym:src/upload.js#MAX_BYTES:constant": {
      "purpose": "Defines the 50MB (52428800 bytes) payload ceiling enforced by handleUpload."
    },
    "sym:src/upload.js#handleUpload:function": {
      "purpose": "Validates and stores uploaded payloads.",
      "behavior": [
        "Rejects payloads exceeding MAX_BYTES (50MB)",
        "Stores validated payload and returns upload metadata"
      ],
      "inputs": {
        "req": "Incoming upload request object"
      },
      "outputs": "Promise resolving to stored upload descriptor",
      "side_effects": ["Writes upload object to storage"],
      "errors": ["Throws PayloadTooLargeError when payload exceeds MAX_BYTES"]
    }
  },
  "symbol_tags": {
    "sym:src/upload.js#MAX_BYTES:constant": ["config", "security"],
    "sym:src/upload.js#handleUpload:function": ["interface", "security"]
  },
  "facts": [
    {
      "id": "fact:interface:provider-upload",
      "category": "interface",
      "tags": ["interface", "security"],
      "statement": "handleUpload enforces a 50MB payload ceiling.",
      "data": {
        "role": "provider",
        "channel": "HTTP",
        "identifiers": ["POST /upload"],
        "values": { "maxMb": 50 }
      },
      "sources": [
        { "file": "file:src/upload.js", "symbol": "sym:src/upload.js#handleUpload:function", "lines": [2, 8] }
      ]
    }
  ],
  "delete_facts": []
}
EOF
```

### Step 5: Strict Validation
Confirm zero `stale` items remain and all `summary`, AST-backed `details`, `tags`, `require_coverage` gates, source bounds, and `data` contracts are valid:

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict [--config <taxonomy.json>]
```
