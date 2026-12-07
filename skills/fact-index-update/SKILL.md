---
name: fact-index-update
description: >-
  Incrementally update an existing fact_index.json after code edits, commits, PR
  diffs, or cross-repo contract changes using deterministic Tree-sitter AST
  diffing and cascading staleness resolution. Use when a repository already has
  fact_index.json and code or linked sibling repositories have changed. Do not
  use to bootstrap a brand-new fact_index.json from scratch (use code-to-json
  instead).
---

# Fact Index Update (`fact-index-update`)

Incrementally synchronize an existing **`fact_index.json`** after PRs, commits, local edits, or upstream cross-repo contract changes — updating only impacted symbols and cascaded facts while keeping clean, conflict-free Git diffs.

> **Precondition:** `<repo_root>/fact_index.json` must already exist. If the repository has no `fact_index.json` yet, **use the `code-to-json` skill** to bootstrap it first. **Never run `scan` on an existing `fact_index.json`.**

Read detailed cascade reason codes, JSON Schema, and category `data` rules as needed:
* [update-and-cascade.md](./references/update-and-cascade.md)
* [fact_index.schema.json](./references/fact_index.schema.json)

---

## Core Update Rules

1. **Always start with `sync` (and `link` if multi-repo), never `scan`.** `sync` preserves unchanged summaries, shifts line numbers automatically via symbol `hash`, migrates renamed files, and computes the exact deterministic staleness cascade via Tree-sitter (`calls` + `refs`) and `fact.data` references.
2. **Never hand-edit `fact_index.json`.** Apply updates strictly via [fact-cli.mjs](./scripts/fact-cli.mjs) `patch` so ID validation, `patch`-time cascade checks, and canonical sorting stay intact.
3. **Resolve `stale_facts` in topological order (`dependency_depth: 0` upward).** Update foundational config/data/interface facts first, then composite/flow facts that reference them.
4. **Keep concrete `data` values mandatory.** Updated or newly added `facts[]` must contain non-empty `data` with verbatim literals, identifiers, commands, field names, and `sym:`/`file:`/`fact:` IDs from the cited `sources`.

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

### Step 1: Synchronize AST & Compute Staleness Cascade
Run `sync` against the repository's existing `fact_index.json`:

```bash
node <skill_dir>/scripts/fact-cli.mjs sync --repo <repo_root> --index <repo_root>/fact_index.json
```

Inspect `report` in stdout:
* `shifted_unchanged_symbols`: Line ranges already updated automatically (`stale: false` — no agent action needed).
* `renamed_files`: Summaries and `sources` already migrated automatically.
* `added_files` / `modified_files` / `added_symbols` / `modified_symbols` / `stale_facts`: Items flagged `stale: true` for review.
* `deleted_files` / `deleted_symbols`: Already pruned from `files[]` and `symbols[]`; any `facts[]` referencing them are in `stale_facts` with `deleted_file:` / `deleted_symbol:` reasons.

### Step 2: Optional Cross-Repo Sync (`link`)
When sibling repositories' `fact_index.json` files are also present, run `link` to resolve newly added `provider`/`consumer` interfaces and check `target_hash` for upstream contract changes:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/fact_index.json <sibling_repo>/fact_index.json [...]
```

If a remote repo's contract changed (`target_hash` mismatch), `link` marks the affected local consumer facts (and downstream local facts) `stale: true` and lists them under `cross_repo_stale_facts`.

### Step 3: Inspect the Topological Work Queue (`todo`)
Fetch stale/added items and any completeness gaps requiring attention:

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json --limit 15
```

`todo.stale_facts` is sorted by `dependency_depth` (`0` = leaf/base facts first, `1+` = downstream facts referencing stale upstream facts), and `todo.progress` tracks remaining unsummarized files, undocumented public/private symbols, uncovered `process.env` keys, and uncovered directories. Loop through batches until `todo.progress.complete === true`.

### Step 4: Read Changed Code & Apply Targeted Patches
Read **only** the modified/added files and symbols cited in `todo`, working from `dependency_depth: 0` upward, and apply a minimal patch:

* **`file_summaries` / `symbol_summaries`**: Update summaries for added or modified files/symbols.
* **`facts` (upsert)**: Rewrite `statement`, `data`, and `sources` for stale facts whose code behavior or literal values changed, plus add new facts for newly introduced features/endpoints/configs.
* **`delete_facts`**: Pass `["fact:..."]` for stale facts whose underlying code/feature was deleted.
* **`mark_fresh`**: Pass `["file:...", "sym:...", "fact:..."]` for stale items you inspected and verified remain 100% accurate (for example, an internal refactor or formatting edit that did not alter external behavior or `data` values).
* **`add_links`**: Attach `"origin": "manual"` cross-repo links when an out-of-band external callback or gateway route connects two repos without shared code identifiers.

```bash
node <skill_dir>/scripts/fact-cli.mjs patch --index <repo_root>/fact_index.json --input - <<'EOF'
{
  "symbol_summaries": {
    "sym:src/upload.js#handleUpload:function": "Validates payload against 50MB MAX_BYTES limit."
  },
  "facts": [
    {
      "id": "fact:interface:provider-upload",
      "category": "interface",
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
  "delete_facts": [],
  "mark_fresh": ["file:src/upload.js"]
}
EOF
```

> **Cascade Safety Net:** If updating Fact A changes its `{ statement, data }` and you forget to update or `mark_fresh` a downstream Fact B that embeds `fact:...:A` in `data`, `patch` automatically flips Fact B to `stale: true` (`upstream_fact_updated:...`). Re-check `todo` if needed.

### Step 5: Strict Validation
Confirm zero `stale` files, symbols, or facts remain and all source bounds and `data` contracts are valid:

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict
```
