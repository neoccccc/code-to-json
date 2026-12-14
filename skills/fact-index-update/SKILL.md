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

1. **Always start with `sync` (and `link` if multi-repo), never `scan`.** `sync` preserves unchanged `summary` and `details`, shifts line numbers automatically via symbol `hash`, migrates renamed files (including rewriting renamed `file:` and `sym:` IDs inside `file.details`, `symbol.details`, and `fact.data`), and computes the exact deterministic staleness cascade via Tree-sitter (`calls` + `refs`) and `fact.data` references.
2. **Keep both `summary` (overview) and `details` (lossless supporting specification) complete for 100% of code/config files and 100% of symbols** (including primitive constants, variables, and properties — no primitive-value exemption).
3. **Never hand-edit `fact_index.json`.** Apply updates strictly via [fact-cli.mjs](./scripts/fact-cli.mjs) `patch` so ID validation, AST-backed `details` validation, `patch`-time cascade checks, and canonical sorting stay intact.
4. **Resolve `stale_facts` in topological order (`dependency_depth: 0` upward).** Update foundational config/data/interface facts first, then composite/flow facts that reference them.
5. **Keep concrete `data` values mandatory.** Updated or newly added `facts[]` must contain non-empty `data` with verbatim literals, identifiers, commands, field names, and `sym:`/`file:`/`fact:` IDs from the cited `sources`.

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
* `shifted_unchanged_symbols`: Line ranges already updated automatically (`summary`, `details`, and `stale: false` preserved — no agent action needed).
* `renamed_files`: `summary`, `details`, `sources`, and embedded `file:`/`sym:` IDs inside `details` and `fact.data` migrated automatically.
* `added_files` / `modified_files` / `added_symbols` / `modified_symbols` / `stale_facts`: Items flagged `stale: true` for review (`modified_*` items retain their previous `summary` and `details` for diff auditing).
* `deleted_files` / `deleted_symbols`: Already pruned from `files[]` and `symbols[]`; any `facts[]` referencing them are in `stale_facts` with `deleted_file:` / `deleted_symbol:` reasons.

### Step 2: Optional Cross-Repo Sync (`link`)
When sibling repositories' `fact_index.json` files are also present, run `link` to resolve newly added `provider`/`consumer` interfaces and check `target_hash` for upstream contract changes:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/fact_index.json <sibling_repo>/fact_index.json [...]
```

If a remote repo's contract changed (`target_hash` mismatch), `link` marks the affected local consumer facts (and downstream local facts) `stale: true` and lists them under `cross_repo_stale_facts`.

### Step 3: Inspect the Topological Work Queue (`todo`)
Fetch stale/added items and any completeness gaps requiring attention (default `--limit 15` files and `--max-lines 1500` cumulative file lines per batch):

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json --limit 15 --max-lines 1500
```

`todo.stale_facts` is sorted by `dependency_depth` (`0` = leaf/base facts first, `1+` = downstream facts referencing stale upstream facts), stale file/symbol entries include `existing_summary`, `existing_details`, `detail_errors`, and full AST metadata (`params`, `return_type`, `async`, `generator`, `throws`, `env_keys`, `branches`), and `todo.progress` tracks remaining unsummarized/undetailed files, undocumented/undetailed public/private symbols, uncovered `process.env` keys, and uncovered directories. Loop through batches until `todo.progress.complete === true`.

### Step 4: Read Changed Code, Audit Existing Details & Apply Targeted Patches
Read **only** the modified/added files and symbols cited in `todo`, working from `dependency_depth: 0` upward. For every stale file or symbol, **audit both `existing_summary` and every field of `existing_details`** (`role`, `responsibilities`, `purpose`, `behavior`, `inputs`, `outputs`, `side_effects`, `errors`, `edge_cases`, `fields`, `state`, `invariants`) against the changed code and AST metadata before updating or calling `mark_fresh`:

* **`file_summaries` / `symbol_summaries`**: Update summaries for added or modified files/symbols regardless of whether a `docstring` exists (always summarize from the actual code rather than relying on docstrings, which may be stale or inaccurate).
* **`file_details` / `symbol_details`**: Supply or update complete structured `details` for added/modified files and symbols (including constants, variables, and properties), ensuring callable `inputs` cover every AST `params` name, `errors` cover AST `throws`, `behavior` has at least 2 entries when `line_count >= 15` or `branches >= 2`, and `details` documents every AST `env_keys` entry.
* **`facts` (upsert)**: Rewrite `statement`, `data`, and `sources` for stale facts whose code behavior or literal values changed, plus add new facts for newly introduced features/endpoints/configs.
* **`delete_facts`**: Pass `["fact:..."]` for stale facts whose underlying code/feature was deleted.
* **`mark_fresh`**: Pass `["file:...", "sym:...", "fact:..."]` **only** for stale items whose `existing_summary` + every field of `existing_details` (or fact `statement` + `data`) you audited against the code diff and AST metadata and verified remain 100% accurate and schema-valid.
* **`add_links`**: Attach `"origin": "manual"` cross-repo links when an out-of-band external callback or gateway route connects two repos without shared code identifiers.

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
  "delete_facts": []
}
EOF
```

> **Cascade Safety Net:** If updating Fact A changes its `{ statement, data }` and you forget to update or `mark_fresh` a downstream Fact B that embeds `fact:...:A` in `data`, `patch` automatically flips Fact B to `stale: true` (`upstream_fact_updated:...`). Re-check `todo` if needed.

### Step 5: Strict Validation
Confirm zero `stale` files, symbols, or facts remain and all `summary`, AST-backed `details`, source bounds, and `data` contracts are valid:

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict
```
