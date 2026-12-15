---
name: doc-generate
description: >-
  Generate new Markdown documentation or incrementally update existing docs
  from a Document Contract (*.contract.json) and fact_index.json (v0.3).
---

# Document Generate (`doc-generate`)

Generate and incrementally update Markdown documents from a portable `*.contract.json` (`v0.1`) and `fact_index.json` (`v0.3`), defaulting outputs to `<repo_root>/ai-docs/generated/` and caching unchanged sections and provenance in `<repo_root>/ai-docs/.doc-contracts/<contract.id>.lock.json`.

> **Preconditions:** Requires an existing `*.contract.json` (author with `doc-contract`, default `<repo_root>/ai-docs/contracts/`) and a fresh `fact_index.json` `v0.3` (bootstrap with `code-to-json` or sync with `fact-index-update`, default `<repo_root>/ai-docs/fact_index.json`).

Resolve `<skill_dir>` to the directory containing this `SKILL.md` (pure Node.js `>=20`, zero dependencies).

## Generation Workflow

### Step 1: Prepare Lockfile & Render Deterministic Sections
Lint the contract, render `deterministic` and `placeholder` sections, reuse unchanged `synthesized` sections, and mark stale/new synthesized sections in `ai-docs/.doc-contracts/<id>.lock.json`:

```bash
node <skill_dir>/scripts/doc-cli.mjs prepare --contract <repo_root>/ai-docs/contracts/<file>.contract.json [--index <repo_root>/ai-docs/fact_index.json] [--sibling-index <other/ai-docs/fact_index.json>] [--out <repo_root>/ai-docs/generated/<doc>.md] [--force]
```

If `index_stale_count > 0`, run `fact-index-update` first unless generating a draft.

### Step 2: Synthesize Pending Sections (`todo` -> `patch`)
Loop until `todo.progress.complete === true`:

* **If `recommended_shards === 1`**: fetch batches via `todo`, synthesize each section strictly from its `data`, `format`, `focus`, and `existing_content`, and commit via `patch --partial`:

```bash
node <skill_dir>/scripts/doc-cli.mjs todo --contract <repo_root>/ai-docs/contracts/<file>.contract.json [--index <repo_root>/ai-docs/fact_index.json] [--sibling-index <other/ai-docs/fact_index.json>] --limit 5 --max-tokens 12000
node <skill_dir>/scripts/doc-cli.mjs patch --contract <repo_root>/ai-docs/contracts/<file>.contract.json [--index <repo_root>/ai-docs/fact_index.json] [--sibling-index <other/ai-docs/fact_index.json>] --partial --input - <<'EOF'
{
  "sections": {
    "<instance_id>": {
      "focus_selected_ids": ["..."],
      "content": "..."
    }
  }
}
EOF
```

* **If `recommended_shards > 1`**: spawn `N` parallel subagents (`1/N .. N/N`). Each subagent runs `todo --shard <k>/<N> --max-tokens 100000`, writes `<repo_root>/.doc_work/patch-shard-<k>.json`, and verifies via `patch --input <repo_root>/.doc_work/patch-shard-<k>.json --dry-run`. Then the coordinator merges all shards, removes `.doc_work`, and retries any remaining `todo` items:

```bash
node <skill_dir>/scripts/doc-cli.mjs patch --contract <repo_root>/ai-docs/contracts/<file>.contract.json [--index <repo_root>/ai-docs/fact_index.json] --input-dir <repo_root>/.doc_work --partial
```

### Step 3: Assemble Markdown Document
Render the final `.md` file (default `<repo_root>/ai-docs/generated/<doc>.md`) from the lockfile, preserving `<!-- doc-contract:manual:start -->` islands and applying `output.provenance`:

```bash
node <skill_dir>/scripts/doc-cli.mjs assemble --contract <repo_root>/ai-docs/contracts/<file>.contract.json [--index <repo_root>/ai-docs/fact_index.json] [--out <repo_root>/ai-docs/generated/<doc>.md]
```

### Step 4: Strict Validation Gate
**You are done only when `todo.progress.complete === true` and `validate --strict` exits `0` (`"ok": true`):**

```bash
node <skill_dir>/scripts/doc-cli.mjs validate --contract <repo_root>/ai-docs/contracts/<file>.contract.json [--index <repo_root>/ai-docs/fact_index.json] [--sibling-index <other/ai-docs/fact_index.json>] [--out <repo_root>/ai-docs/generated/<doc>.md] --strict
```

## Rules

* Mutate the lockfile and target Markdown exclusively through [doc-cli.mjs](./scripts/doc-cli.mjs) (`prepare`, `patch`, `assemble`).
* Ground every statement, identifier, table cell, and diagram strictly in each `todo` item's `data` payload and `existing_manual_blocks`.
* Obey `format` constraints (`coverage`, `max_words`, `required_table_columns`, `required_mermaid`) and nest subheadings strictly deeper than `level`.
* Supply `focus_selected_ids` (subset of `allowed_ids`) whenever `needs_focus_binding === true`, and omit raw `file:`/`sym:`/`fact:` IDs from Markdown prose when `provenance === "lockfile_only"`.

## References

* Read [generation-and-lockfile.md](./references/generation-and-lockfile.md) for deterministic template details, Level 2 `focus` rules, manual block preservation, provenance modes, and `patch` examples.
* Read [doc_lock.schema.json](./references/doc_lock.schema.json) only when diagnosing a lockfile schema error.
