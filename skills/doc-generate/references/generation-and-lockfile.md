# Document Generation, Incremental Lockfiles & Quality Gates (`v0.1`)

Formal Lockfile JSON Schema: [doc_lock.schema.json](./doc_lock.schema.json).

---

## 1. Lockfile Location & Incremental Cache Reuse

Every generated document defaults its Markdown output to `<repo_root>/ai-docs/generated/` (override with `--out`) and stores its provenance, section/input hashes, and cached section Markdown in `<repo_root>/ai-docs/.doc-contracts/<contract.id>.lock.json` (override with `--lock`). When `--index` is omitted, `doc-cli.mjs` defaults to `<repo_root>/ai-docs/fact_index.json`.

When `doc-cli.mjs discover` runs:
* Scans the repository (or `--contracts-dir`) for `*.contract.json` files while ignoring installed skill presets (`.github/`, `.agents/`, `skills/`), lints each contract, and reports `output_path` and `action_hint` (`generate_new`, `update_stale`, `up_to_date`, or `invalid`) so the user can choose which docs to generate or update.

When `doc-cli.mjs prepare` runs:
1. **Lint & Taxonomy Check**: Validates the `*.contract.json` spec and verifies `requires_taxonomy` compatibility against `fact_index.json` (`v0.3`).
2. **Deterministic Rendering**: Evaluates `mode: "deterministic"` sections and `on_empty: "placeholder"` sections directly with zero LLM synthesis.
3. **Incremental Reuse (`section_hash` + `input_hash`)**: Compares each `mode: "synthesized"` instance against the prior lockfile. If `section_hash`, `input_hash`, and `stale === false` match, the cached section content and Level 2 `focus` bindings are reused verbatim. Only changed, new, or `--force`-reset instances enter `todo`.
4. **Read-Only Drift Check (`status`)**: Run `doc-cli.mjs status` to inspect `fresh`, `stale`, `new`, `removed`, and `index_stale_count` without mutating the lockfile or Markdown output.

---

## 2. Deterministic Templates

`doc-cli.mjs` renders all 7 `render.template` types from `doc-contract`:

* **`table`**: Renders custom `render.columns` (`header` + `from` path against `render.source`) or sensible defaults, sorted by `render.sort_by`.
* **`list`**: Renders sorted Markdown bullet items from `render.source` (or custom `render.columns`).
* **`signature_index`**: Renders `Symbol | Kind | File | Signature | Summary` from matched `symbols`.
* **`scripts_table`**: Merges `operations` facts (`fact.data.commands`) with `repo.scripts` into `Script / Command | Invocation | Description`.
* **`dependencies_table`**: Emits `Languages` / `Packages` summary and `Package | Version | Scope | Ecosystem | Linked Repo` (or `empty_message` when no dependencies match).
* **`env_table`**: Expands `config` facts (`data.keys`, `data.defaults`, `data.required`, `statement`) into `Variable | Default | Required | Description` (falling back to `env_keys` when no config facts exist).
* **`linked_repo_table`**: Combines `linked_facts` (with resolved sibling facts when `--sibling-index` is passed) and `dependencies` with `resolved_repo`.

---

## 3. Synthesized Section Validation Gates

`doc-cli.mjs patch` and `validate` enforce deterministic gates on every synthesized section:

* **Balanced code fences & no unresolved placeholders**: Rejects unclosed ```` ``` ```` / `~~~` fences or leftover `{{repo.name}}` / `{{group}}`.
* **Heading nesting**: Section body headings must be strictly deeper than `section.level` (e.g., `###` or `####` inside a level-2 section; `#` and `##` are rejected).
* **`format.max_words`**: Counts prose words outside fenced code blocks and HTML comments.
* **`format.required_table_columns`**: Requires at least one GFM pipe table whose normalized headers include every required column.
* **`format.required_mermaid`**: Requires a closed ```` ```mermaid ```` block starting with the declared diagram directive (`flowchart`/`graph`, `sequenceDiagram`, `erDiagram`, `classDiagram`, `stateDiagram-v2`).
* **`lockfile_only` ID hygiene**: Rejects raw `file:...`, `sym:...`, and `fact:...` IDs in reader-facing Markdown when `output.provenance === "lockfile_only"`.

---

## 4. Level 2 `focus` Binding

When a contract section defines `focus` (`needs_focus_binding: true` in `todo`):

* Submit `focus_selected_ids` containing the subset of `allowed_ids` that satisfy `focus.include` and do not match `focus.exclude`.
* Optionally include `focus_excluded_ids` (disjoint from `focus_selected_ids`, also within `allowed_ids`).
* If zero entities match `focus`: submit `"focus_selected_ids": []` (with `content: ""`). Sections with `on_empty: "omit"` or `"placeholder"` commit cleanly; `"error"` fails validation.

---

## 5. Manual Blocks & Provenance Modes

* **Manual blocks (`allow_manual_blocks: true`)**: Preserve human-written sections wrapped in:
  ```markdown
  <!-- doc-contract:manual:start -->
  ...custom notes or ### subheadings...
  <!-- doc-contract:manual:end -->
  ```
  Named islands (`<!-- doc-contract:manual:start:architecture-notes -->` ... `<!-- doc-contract:manual:end:architecture-notes -->`) are also supported. `todo` surfaces `existing_manual_blocks` for context, and `assemble` preserves them automatically from the existing `.md` file without duplication.
* **`output.provenance`**:
  * `"lockfile_only"` (default): Clean reader-facing Markdown; IDs stay in `ai-docs/.doc-contracts/<id>.lock.json`.
  * `"inline"`: Appends `_Sources: \`...\`_` to each rendered section.
  * `"footnote"`: Adds `[^<instance>]` markers on section headings and a `---` footnote block at the bottom.

---

## 6. Compact `patch` Payload & Parallel Sharding

```json
{
  "sections": {
    "system-overview": {
      "content": "This service exposes HTTP endpoints...\n\n```mermaid\nflowchart TD\n  API --> Store\n```"
    },
    "exposed-boundaries::HTTP": {
      "focus_selected_ids": ["fact:interface:provider-create-order", "file:src/api/server.js"],
      "focus_excluded_ids": ["sym:src/internal.js#helper:function"],
      "content": "| Identifier | Inputs | Outputs | Auth / Errors |\n| :--- | :--- | :--- | :--- |\n| `POST /orders` | `customerId`, `items` | `orderId` | `ValidationError` |"
    }
  }
}
```

When `prepare` outputs `recommended_shards > 1`:
1. Spawn one subagent per shard `1/N .. N/N`.
2. Each subagent runs `todo --shard <k>/<N> --max-tokens 100000`, writes `<repo_root>/.doc_work/patch-shard-<k>.json`, and verifies it with `patch --input <repo_root>/.doc_work/patch-shard-<k>.json --dry-run`.
3. The coordinator commits all shards in one write via `patch --input-dir <repo_root>/.doc_work --partial`, handles any remaining `todo` items, removes `.doc_work`, and runs `assemble` + `validate --strict`.
