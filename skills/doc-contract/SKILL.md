---
name: doc-contract
description: >-
  Author, customize, lint, or preview portable Document Contracts
  (*.contract.json) against fact_index.json (v0.3).
---

# Document Contract (`doc-contract`)

Author, customize, lint, and preview **portable** `*.contract.json` specifications against `fact_index.json` (`v0.3`).

> **Scope:** Authors and validates `*.contract.json` specs; use `doc-generate` to render Markdown from them.

Resolve `<skill_dir>` to the directory containing this `SKILL.md` (pure Node.js `>=20`, zero dependencies).

## Workflow

### Step 1: Choose Starting Path
If the user already named a preset, an example document, or a target outline, proceed directly to Step 2. Otherwise, list the built-in presets and ask the user to choose one path:

```bash
node <skill_dir>/scripts/contract-cli.mjs list-presets
```

1. **Use a preset as-is** — pick one of the listed presets and write it to `ai-docs/contracts/<name>.contract.json`.
2. **Customize a preset** — pick a preset as a starting point, then add, remove, or adjust sections.
3. **Create a custom contract step by step** — build from scratch or generalize an existing example document.

### Step 2: Initialize & Confirm Design Decisions
Initialize the starting contract from the chosen preset or a blank scaffold (defaults `--out` to `ai-docs/contracts/<preset-or-id>.contract.json` and `--out-doc` to `ai-docs/generated/CUSTOM.md`):

```bash
node <skill_dir>/scripts/contract-cli.mjs init --preset <name> [--out ai-docs/contracts/<name>.contract.json]
# or
node <skill_dir>/scripts/contract-cli.mjs init --blank --id <kebab-id> --title "{{repo.name}} <Title>" [--out-doc ai-docs/generated/<NAME>.md] [--out ai-docs/contracts/<kebab-id>.contract.json]
```

When **customizing a preset** or **creating step by step**, read [contract-spec.md](./references/contract-spec.md) and confirm any unspecified choices concisely with the user before writing sections:

1. **Doc identity**: purpose, audience, destination `*.contract.json` path, and output `.md` path (keep `output.provenance` as `"lockfile_only"` unless requested otherwise).
2. **Section outline**: propose sections mapped to `v0.3` primitives (`deterministic` tables vs. `synthesized` narratives/Mermaid, `repeat_by`, `on_empty`, optional `focus`) and confirm the outline.
3. **Taxonomy & verification**: confirm default Scoped 5 + 8 tags vs. a custom `fact-taxonomy.json`, plus any `fact_index.json` / sibling indexes for leak checking and preview.

### Step 3: Author Portable Sections
When writing or editing sections in `<dest.contract.json>`:

* **Bind solely to `v0.3` schema primitives** (`repo`, `facts`, `symbols`, `files`, `expand`, `repeat_by`) so concrete `file:`/`sym:`/`fact:` IDs live exclusively in each target repo's downstream lockfile.
* **Declare every used category and tag** in `requires_taxonomy` (`fact_categories`, `optional_fact_categories`, `entity_tags`, `optional_entity_tags`).
* **Generalize repo nouns** with `{{repo.name}}` in `title` and `{{group}}` in repeated headings, and reserve `focus` for semantic intent narrower than `entity_tags`.

### Step 4: Lint for Portability & Leaks
Validate schema rules, taxonomy consistency, and zero-ID/zero-path portability (pass `--source-index` whenever authoring from an example repo, and `--taxonomy` when targeting custom categories/tags):

```bash
node <skill_dir>/scripts/contract-cli.mjs lint --contract <dest.contract.json> [--taxonomy <fact-taxonomy.json>] [--source-index <repo/ai-docs/fact_index.json>]
```

Fix every reported error and re-run until `lint` exits `0` (`"ok": true`).

### Step 5: Preview Against `fact_index.json`
When a target `fact_index.json` (`v0.3`) is available, dry-run selectors, graph expansion, `repeat_by` buckets, and taxonomy compatibility:

```bash
node <skill_dir>/scripts/contract-cli.mjs preview --contract <dest.contract.json> --index <repo/ai-docs/fact_index.json> [--sibling-index <other/ai-docs/fact_index.json>]
```

**You are done only when `lint` exits `0` (`"ok": true`) and any requested `preview` exits `0` (`"ok": true`, `taxonomy_compatibility.compatible === true`).**

## Rules

* Keep contracts **portable**: express every section via `v0.3` structural filters, `repeat_by`, and optional `focus` so the same contract runs across unrelated repositories and survives code edits.
* Target `fact_index.json` `v0.3` data boundaries: persistent/external schemas live in `facts` (`data`), code-level types/interfaces live in `symbols`, and cross-repo boundaries select `linkable_only: true`.

## References

* Read [contract-spec.md](./references/contract-spec.md) when authoring or customizing sections (`select`, `expand`, `repeat_by`, `render.columns[].from`, complete example).
* Read [doc_contract.schema.json](./references/doc_contract.schema.json) only when diagnosing a schema validation error.
