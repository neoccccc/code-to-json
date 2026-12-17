# Design Document: `doc-contract` (v0.1 for `fact_index.json` v0.3)

* **Schema Version**: `*.contract.json` (`schema_version: "0.1"`, `fact_index_version: "0.3"`)
* **CLI**: `contract-cli.mjs` (`list-presets`, `init`, `lint`, `preview`)
* **Runtime**: Pure Node.js `>=20` (zero external npm dependencies)
* **Default Output Path**: `<repo_root>/ai-docs/contracts/<id>.contract.json`

---

## 1. Purpose & Design Philosophy

`doc-contract` authors and validates **portable, repository-agnostic Markdown documentation specifications** (`*.contract.json`). A single contract—such as an organization-wide Architecture Spec or Runbook—can be dropped into dozens of unrelated repositories and run against each repo's `fact_index.json` (`v0.3`) without editing a single symbol name or file path.

### Portability Principle
* Contracts bind **only** to `v0.3` schema primitives (`repo`, `facts`, `symbols`, `files`, taxonomy categories/tags, graph expansion, dynamic bucketing, and semantic `focus`).
* Concrete `file:*`, `sym:*`, and `fact:*` bindings are **forbidden** in contracts and live solely inside each target repository's downstream lockfile (`ai-docs/.doc-contracts/<id>.lock.json`).

---

## 2. Built-In Presets

`contract-cli.mjs` ships 5 ready-to-use presets under `skills/doc-contract/presets/`:
1. `architecture.contract.json` — System overview, exposed boundaries, execution flows, module map, dependencies, cross-repo links.
2. `api-reference.contract.json` — Exported public signatures, interfaces/types, error surfaces, provider boundaries.
3. `runbook.contract.json` — Runtime env vars, runnable scripts/operations, operational flows, failure modes.
4. `onboarding.contract.json` — Repo layout, entrypoints, core domain modules, dev workflow scripts.
5. `data-dictionary.contract.json` — Persistent/external `data` schemas plus code-level DTOs/types/enums.

---

## 3. Contract Data Model (`doc_contract.schema.json`)

### 3.1 Top-Level Fields
* `schema_version`: `"0.1"`, `fact_index_version`: `"0.3"`
* `id` (kebab-case), `title` (supports `{{repo.name}}`), `description`, `audience`
* `output`: `{ format: "markdown", default_path: "<rel.md>", provenance: "lockfile_only" | "footnote" | "inline" }` (defaults to `"ai-docs/generated/..."` and `"lockfile_only"`)
* `requires_taxonomy`: `{ fact_categories[], optional_fact_categories[], entity_tags[], optional_entity_tags[] }` — checked for disjointness and compatibility against default Scoped 5 + 8 tags or a custom `fact-taxonomy.json`.
* `sections[]`: Ordered list of document sections.

### 3.2 Level 1 Structural Selectors (`select`)
Sections combine any subset of four structural selector objects (filters within an object are ANDed):
* **`repo`**: `"metadata"`, `"packages"`, `"scripts"`, `"dependencies:all|runtime|dev|peer|optional|resolved_repo_only"`.
* **`facts`**: `categories`, `linkable_only` (selects any category marked `linkable: true` in the target index's taxonomy), `role` (`provider | consumer`), `has_links`, `tags_any`, `tags_all`, `tags_none`.
* **`symbols`**: `exported`, `kinds`, `tags_any/all/none`, `has_throws`, `has_env_keys`, `has_invariants`, `has_side_effects`, `min_branches`, `detail_fields`.
* **`files`**: `languages`, `tags_any/all/none`, `has_env_keys`, `has_side_effects`, `exclude_non_code`, `detail_fields`.

### 3.3 Graph Expansion (`expand`) & Dynamic Repetition (`repeat_by`)
* **`expand`**:
  * `follow_sources`: Hydrate files/symbols referenced in matched `fact.sources[]`.
  * `follow_data_refs`: Hydrate `file:*`/`sym:*`/`fact:*` IDs embedded inside `fact.data`.
  * `call_depth` (`0..2`): Walk AST `calls` and `refs` up to 2 hops from matched/hydrated symbols.
  * `follow_links`: Attach `fact.links[]` and resolve sibling repo targets when `--sibling-index` is supplied.
* **`repeat_by`** (interpolates `{{group}}` into `heading`):
  * `"none"`, `"top_level_dir"` (buckets container roots like `src/orders/...` as `src/orders`, root files as `.root`), `"fact"`, `"fact_channel"`, `"entity_tag"`, `"package"`, `"linked_repo"`.
* **`on_empty`**: `"omit"`, `"placeholder"` (requires `empty_message`), or `"error"`.

### 3.4 Section Modes: `deterministic` vs. `synthesized`
* **`deterministic`**: Requires `render` (`template`: `table | list | signature_index | scripts_table | dependencies_table | env_table | linked_repo_table`, optional `source`, `sort_by`, and `columns: [{ header, from }]` validated against `v0.3` field paths); forbids `focus` and `format`.
* **`synthesized`**: Requires `format` (`coverage: "exhaustive" | "highlight"`, `instructions`, optional `max_words`, `required_table_columns`, `required_mermaid`); supports optional **Level 2 `focus`** (`{ include, exclude }` for semantic narrowing beyond tags) and `allow_manual_blocks: true`.

---

## 4. Portability Linter (`lint`) & Dry-Run Preview (`preview`)

### 4.1 Zero-Leak Linter (`contract-cli.mjs lint`)
1. Rejects non-portable selector keys (`ids`, `paths`, `file_ids`, `symbol_ids`, `fact_ids`).
2. Rejects any `file:*`, `sym:*`, `fact:<cat>:<slug>`, repo-relative source paths (`src/...`, `lib/...`, `packages/...`), or OS absolute paths anywhere in contract strings.
3. Validates that every category/tag referenced in `select` is declared in `requires_taxonomy`, and checks `default_taxonomy_compatible`.
4. **Source-index leak check (`--source-index <fact_index.json>`)**: When generalizing an existing repo's document into a contract, extracts `repo.id`, `repo.name`, `packages[].name`, non-boilerplate file paths, distinctive symbol names, and `env_keys` from that index and flags any leaked occurrence in contract prose, headings, instructions, focus rules, or table headers.

### 4.2 Dry-Run Preview (`contract-cli.mjs preview`)
Executes the full Level 1 selection, graph expansion, `repeat_by` bucketing, and `input_hash` computation against a target `fact_index.json` (plus optional `--sibling-index` files) to report exact matched counts, taxonomy compatibility, and deterministic hash stability before running `doc-generate`.
