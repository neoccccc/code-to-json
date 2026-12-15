---
name: doc-contract
description: >-
  Author, customize, lint, or preview portable Document Contracts
  (*.contract.json) against fact_index.json (v0.3).
---

# Document Contract (`doc-contract`)

Author, customize, lint, and preview **portable** `*.contract.json` specifications against `fact_index.json` (`v0.3`).

> **Scope:** Authors and validates `*.contract.json` specs; a separate doc-generation skill renders Markdown from them.

Resolve `<skill_dir>` to the directory containing this `SKILL.md` (pure Node.js `>=20`, zero dependencies).

## Workflow

### Step 1: Initialize from a Preset or Blank Scaffold
Inspect built-in presets, then initialize a contract from a preset or a blank scaffold:

```bash
node <skill_dir>/scripts/contract-cli.mjs list-presets
node <skill_dir>/scripts/contract-cli.mjs init --preset <name> --out <dest.contract.json>
# or
node <skill_dir>/scripts/contract-cli.mjs init --blank --id <kebab-id> --title "{{repo.name}} <Title>" --out-doc docs/<NAME>.md --out <dest.contract.json>
```

### Step 2: Author or Customize Sections
When adapting a preset, converting an example document, or building a custom contract, read [contract-spec.md](./references/contract-spec.md) and apply these portable authoring rules:

* **Bind solely to `v0.3` schema primitives** (`repo`, `facts`, `symbols`, `files`, `expand`, `repeat_by`) so concrete `file:`/`sym:`/`fact:` IDs live exclusively in each target repo's downstream lockfile.
* **Declare every used category and tag** in `requires_taxonomy` (`fact_categories`, `optional_fact_categories`, `entity_tags`, `optional_entity_tags`).
* **Generalize repo nouns** with `{{repo.name}}` in `title` and `{{group}}` in repeated headings, set `on_empty` deliberately, keep `output.provenance` as `"lockfile_only"` unless requested otherwise, and reserve `focus` for semantic intent narrower than `entity_tags`.

### Step 3: Lint for Portability & Leaks
Validate schema rules, taxonomy consistency, and zero-ID/zero-path portability (pass `--source-index` whenever authoring from an example repo, and `--taxonomy` when targeting custom categories/tags):

```bash
node <skill_dir>/scripts/contract-cli.mjs lint --contract <dest.contract.json> [--taxonomy <fact-taxonomy.json>] [--source-index <repo/fact_index.json>]
```

Fix every reported error and re-run until `lint` exits `0` (`"ok": true`).

### Step 4: Preview Against `fact_index.json`
When a target `fact_index.json` (`v0.3`) is available, dry-run selectors, graph expansion, `repeat_by` buckets, and taxonomy compatibility:

```bash
node <skill_dir>/scripts/contract-cli.mjs preview --contract <dest.contract.json> --index <repo/fact_index.json> [--sibling-index <other/fact_index.json>]
```

**You are done only when `lint` exits `0` (`"ok": true`) and any requested `preview` exits `0` (`"ok": true`, `taxonomy_compatibility.compatible === true`).**

## Rules

* Keep contracts **portable**: express every section via `v0.3` structural filters, `repeat_by`, and optional `focus` so the same contract runs across unrelated repositories and survives code edits.
* Target `fact_index.json` `v0.3` data boundaries: persistent/external schemas live in `facts` (`data`), code-level types/interfaces live in `symbols`, and cross-repo boundaries select `linkable_only: true`.

## References

* Read [contract-spec.md](./references/contract-spec.md) when authoring or customizing sections (`select`, `expand`, `repeat_by`, `render.columns[].from`, complete example).
* Read [doc_contract.schema.json](./references/doc_contract.schema.json) only when diagnosing a schema validation error.
