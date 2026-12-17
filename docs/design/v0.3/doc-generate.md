# Design Document: `doc-generate` (v0.1 for `fact_index.json` v0.3)

* **Lockfile Schema**: `ai-docs/.doc-contracts/<contract.id>.lock.json` (`version: "0.1"`)
* **CLI**: `doc-cli.mjs` (`discover`, `status`, `prepare`, `todo`, `patch`, `assemble`, `validate`)
* **Runtime**: Pure Node.js `>=20` (zero external npm dependencies)
* **Default Output Path**: `<repo_root>/ai-docs/generated/<doc>.md`

---

## 1. Purpose & Workflow

`doc-generate` turns a portable `*.contract.json` (`v0.1`) and a `fact_index.json` (`v0.3`) into clean, incrementally maintained Markdown documentation. Only sections whose underlying facts/symbols or contract definitions actually changed are re-synthesized by the LLM.

```mermaid
flowchart LR
  Disc["1. discover\n(scan contracts + action_hint)"] --> Prep["2. prepare\n(lint, render deterministic,\ncompare section_hash + input_hash)"]
  Prep --> Lock["ai-docs/.doc-contracts/\n<id>.lock.json"]
  Lock --> Todo["3. todo -> patch\n(synthesize stale/new sections\nwith Level 2 focus + gates)"]
  Todo --> Lock
  Lock --> Asm["4. assemble\n(render .md + preserve\nmanual blocks + provenance)"]
  Asm --> Val["5. validate --strict\n(lockfile + Markdown checks)"]
```

---

## 2. Contract Discovery & User Confirmation (`discover`)

Before mutating any lockfile or Markdown output, `doc-cli.mjs discover` scans `<repo_root>` (or `--contracts-dir`) for `*.contract.json` files while excluding installed skill presets (`.github/`, `.agents/`, `skills/`). For each contract it lints the spec, inspects `fact_index.json` and any existing lockfile/output, and emits:
* `contract_path` and resolved target `output_path`
* `action_hint`: `generate_new` | `update_stale` | `up_to_date` | `invalid`
* `index_stale_count` (warns if `fact_index.json` itself needs `fact-index-update` first)

---

## 3. Incremental Lockfile Caching (`prepare` & `status`)

Every section instance (expanded by `repeat_by`) is tracked in `<repo_root>/ai-docs/.doc-contracts/<contract.id>.lock.json` with two deterministic SHA-256 hashes:
1. **`section_hash`**: Hash of the contract section's own definition (heading, level, mode, select, expand, focus, format/render, provenance).
2. **`input_hash`**: Hash of the canonicalized Level 1 selected + expanded slice from `fact_index.json` (plus any `--sibling-index` targets).

During `prepare`:
* **Deterministic & placeholder sections** render immediately with zero LLM tokens.
* **Synthesized sections** whose `section_hash` and `input_hash` match the prior lockfile (and `stale === false`, without `--force`) reuse their cached Markdown and Level 2 `focus` bindings verbatim.
* Only new, changed, or force-reset synthesized instances enter the `todo` queue.
* `doc-cli.mjs status` provides a read-only drift report (`fresh`, `stale`, `new`, `removed`, `index_stale_count`).

---

## 4. Deterministic Rendering Engine (7 Templates)

`doc-cli.mjs` deterministically renders all 7 templates defined in `doc-contract`:

| Template | Data Source & Output |
| :--- | :--- |
| `table` | Custom `render.columns` (`header` + `from` field path) over `render.source`, sorted by `render.sort_by` |
| `list` | Sorted Markdown bullet list from `render.source` / `render.columns` |
| `signature_index` | `Symbol \| Kind \| File \| Signature \| Summary` table from matched `symbols[]` |
| `scripts_table` | Merges `operations` facts (`data.commands`) with `repo.scripts` into `Script / Command \| Invocation \| Description` |
| `dependencies_table` | Languages/packages summary + `Package \| Version \| Scope \| Ecosystem \| Linked Repo` |
| `env_table` | Expands `config` facts (`keys`, `defaults`, `required`, `statement`) into `Variable \| Default \| Required \| Description` (with `env_keys` fallback) |
| `linked_repo_table` | Combines cross-repo `fact.links[]` (hydrated with `--sibling-index`) and `dependencies` carrying `resolved_repo` |

---

## 5. Synthesized Sections, Level 2 `focus`, and Quality Gates

### 5.1 Level 2 `focus` Binding
When a contract section specifies `focus: { include, exclude }`, `todo` marks `needs_focus_binding: true` and supplies `allowed_ids`. During `patch`, the agent commits:
* `focus_selected_ids` (subset of `allowed_ids` matching `focus.include` and not `focus.exclude`)
* optional `focus_excluded_ids` (disjoint subset of `allowed_ids`)
* `content` (empty string permitted when `focus_selected_ids` is `[]` and `on_empty` is `"omit"` or `"placeholder"`).

These bindings are persisted in the lockfile for auditability and future provenance.

### 5.2 Deterministic Validation Gates (`patch` & `validate --strict`)
Every synthesized section must pass six structural checks before committing:
1. **Balanced code fences & zero unresolved template tokens** (`{{repo.name}}`, `{{group}}`).
2. **Heading nesting**: Body headings must be strictly deeper than `section.level`.
3. **Word budget (`format.max_words`)**: Counts prose words outside fenced code blocks and HTML comments.
4. **Required GFM table columns (`format.required_table_columns`)**: Verifies at least one pipe table containing every required normalized column header.
5. **Required Mermaid diagram (`format.required_mermaid`)**: Verifies a closed ```` ```mermaid ```` fence starting with the declared diagram type (`flowchart`/`graph`, `sequenceDiagram`, `erDiagram`, `classDiagram`, `stateDiagram-v2`).
6. **`lockfile_only` ID hygiene**: Rejects raw `file:*`, `sym:*`, or `fact:*` IDs in reader-facing Markdown prose when `output.provenance === "lockfile_only"`.

### 5.3 Parallel Sharding
When `prepare` reports `recommended_shards > 1`, synthesis fans out across `N` subagents via `todo --shard <k>/<N> --max-tokens 100000`, validates each shard in `.doc_work/patch-shard-<k>.json` with `patch --dry-run`, and merges all shards atomically via `patch --input-dir .doc_work --partial`.

---

## 6. Document Assembly, Manual Blocks & Provenance (`assemble`)

* **Manual block preservation (`allow_manual_blocks: true`)**: Reads any existing target `.md` file and preserves human-written blocks delimited by `<!-- doc-contract:manual:start -->` ... `<!-- doc-contract:manual:end -->` (including named islands `<!-- doc-contract:manual:start:<name> -->`). Existing manual blocks are also exposed in `todo` as `existing_manual_blocks` so synthesized prose stays coherent without duplicating them.
* **Provenance rendering (`output.provenance`)**:
  * `"lockfile_only"` *(default)*: Zero raw IDs in Markdown; full provenance stored in `*.lock.json`.
  * `"inline"`: Appends `_Sources: \`...\`_` beneath each section.
  * `"footnote"`: Appends `[^<instance>]` footnote markers to headings with a consolidated reference block at document end.
