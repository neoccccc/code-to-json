# Design Document: `doc-generate` (v0.1 for `fact_index.json` v0.3)

* **Lockfile Artifact**: `<repo_root>/ai-docs/.doc-contracts/<contract.id>.lock.json` (`schema_version: "0.1"`)
* **Markdown Artifact**: `<repo_root>/ai-docs/generated/<doc>.md` (or `--out <file>`)
* **Formal Lockfile Schema**: `skills/doc-generate/references/doc_lock.schema.json`
* **CLI**: `doc-cli.mjs` (`discover`, `status`, `prepare`, `todo`, `patch`, `assemble`, `validate`)
* **Runtime**: Pure Node.js `>=20` (zero external npm dependencies)

---

## 1. Purpose & End-to-End Pipeline

`doc-generate` renders and incrementally maintains Markdown documentation from portable `*.contract.json` (`v0.1`) specs and `fact_index.json` (`v0.3`). By hashing both each contract section definition (`section_hash`) and its selected/expanded input slice (`input_hash`), unchanged synthesized sections are reused verbatim from the lockfile with zero LLM tokens.

```mermaid
flowchart LR
  S1["Step 1: discover\n(find contracts, lint,\ncompute action_hint +\nuser confirmation)"] --> S2["Step 2: prepare\n(render deterministic,\ncache-reuse unchanged,\nqueue stale/new in lockfile)"]
  S2 --> Lock["ai-docs/.doc-contracts/\n<id>.lock.json"]
  Lock --> S3["Step 3: todo -> patch --partial\n(synthesize pending sections\nwith Level 2 focus + 6 gates;\nsupports parallel --shard)"]
  S3 --> Lock
  Lock --> S4["Step 4: assemble\n(render Markdown, preserve\nmanual islands, apply provenance)"]
  S4 --> S5["Step 5: validate --strict\n(lockfile, format gates,\nindex freshness, output sha256)"]
```

---

## 2. Lockfile Schema Specification (`doc_lock.schema.json` v0.1)

Every generated document has a companion lockfile tracking exact hashes, matched IDs, Level 2 focus bindings, cached content, and output integrity:

```jsonc
{
  "$schema": "string (optional)",
  "schema_version": "0.1",                // required, const
  "contract_id": "architecture",          // required, ^[a-z][a-z0-9-]*$
  "contract_hash": "<64-char hex>",       // required, SHA-256 of canonical contract JSON
  "contract_path": "ai-docs/contracts/architecture.contract.json", // string | null
  "repo_id": "acme/order-service",        // string | null
  "index_snapshot": {                     // copied from fact_index.json snapshot
    "commit": "abc1234",
    "dirty": false,
    "generated_at": "2026-12-15T01:00:00.000Z"
  },
  "taxonomy_hash": "<64-char hex | null>",
  "output_path": "ai-docs/generated/ARCHITECTURE.md",
  "provenance": "lockfile_only",          // "lockfile_only" | "footnote" | "inline"
  "updated_at": "2026-12-15T01:10:00.000Z",
  "assembled_at": "2026-12-15T01:12:00.000Z", // string | null
  "output_sha256": "<64-char hex | null>",    // verified by validate against disk .md file
  "instance_order": ["system-overview", "exposed-boundaries::HTTP", "env-configuration"],
  "instances": {
    "exposed-boundaries::HTTP": {
      "instance_id": "exposed-boundaries::HTTP", // section.id or "<section.id>::<group>"
      "section_id": "exposed-boundaries",
      "group": "HTTP",                    // string | null (raw repeat_by bucket)
      "display_group": "HTTP",            // string | null (human-readable heading interpolation)
      "heading": "Exposed Boundaries (HTTP)",
      "level": 2,                         // 2..4
      "mode": "synthesized",              // "deterministic" | "synthesized"
      "on_empty": "omit",                 // "omit" | "placeholder" | "error"
      "allow_manual_blocks": true,
      "status": "ready",                  // "ready" | "omitted_empty" | "placeholder_empty" | "error_empty"
      "section_hash": "<64-char hex>",    // hash of contract section definition
      "input_hash": "<64-char hex>",      // hash of selected + expanded fact_index slice
      "matched_ids": [                    // Level 1 matched & expanded IDs
        "fact:interface:provider-create-order",
        "file:src/api/server.ts",
        "sym:src/internal.ts#helper:function"
      ],
      "needs_focus_binding": true,        // true when contract section declares `focus`
      "focus_selected_ids": ["fact:interface:provider-create-order", "file:src/api/server.ts"],
      "focus_excluded_ids": ["sym:src/internal.ts#helper:function"],
      "estimated_tokens": 840,            // used for --max-tokens batching & balanced --shard split
      "stale": false,
      "stale_reason": null,               // e.g. "new_instance", "input_hash_changed", "section_hash_changed", "forced"
      "content": "| Identifier | Inputs | ... |",
      "content_hash": "<64-char hex>",
      "existing_content": null,           // prior content surfaced during incremental re-synthesis
      "existing_focus_selected_ids": null,
      "existing_focus_excluded_ids": null
    }
  }
}
```

---

## 3. Discovery, Caching & Incremental Drift (`discover`, `status`, `prepare`)

### 3.1 `discover` Workflow
Scans `<repo_root>` (or `--contracts-dir`) for `*.contract.json` files while automatically excluding installed skill preset folders (`.github/`, `.agents/`, `skills/`). For each discovered contract it returns:
* `contract_path`, `output_path`, `index_exists`, `index_stale_count`
* `action_hint`:
  * `generate_new` — no assembled Markdown/lockfile exists yet
  * `update_stale` — lockfile or output drifted (`stale > 0`, `new > 0`, `removed > 0`, or missing output file)
  * `up_to_date` — every instance's `section_hash`, `input_hash`, and `output_sha256` match
  * `invalid` — contract failed `lint` or `requires_taxonomy` check

### 3.2 `prepare` Incremental Cache Reuse Rules
1. Lints the contract and checks `requires_taxonomy` against `fact_index.json`.
2. Evaluates Level 1 selectors, `expand`, and `repeat_by` identically to `doc-contract preview`.
3. For each instance:
   * **`mode: "deterministic"`** or **`on_empty: "placeholder"`**: renders Markdown directly with `stale: false`.
   * **`mode: "synthesized"`**: compares against prior lockfile entry. If `section_hash` matches, `input_hash` matches, prior `stale === false`, and `--force` is not set, reuses `content`, `focus_selected_ids`, and `focus_excluded_ids` verbatim. Otherwise preserves prior values in `existing_*` and marks `stale: true` with a `stale_reason`.
4. Computes `recommended_shards` from total pending `estimated_tokens` so large doc updates can fan out across parallel subagents.
5. `doc-cli.mjs status` runs the exact same diff read-only without modifying the lockfile or Markdown.

---

## 4. All 7 Deterministic Templates

| Template | Exact Output Format | Source & Fallback Notes |
| :--- | :--- | :--- |
| `table` | Custom GFM table from `render.columns` (`header` + `from`) sorted by `render.sort_by` | Supports any `v0.3` path on `repo`, `facts`, `symbols`, or `files`; falls back to sensible defaults if `columns` omitted |
| `list` | Sorted Markdown bullet list | Formats `render.source` entries (or custom `columns`) as concise bullets |
| `signature_index` | GFM table with columns: `Symbol`, `Kind`, `File`, `Signature`, `Summary` | Rendered from matched `symbols[]` |
| `scripts_table` | GFM table with columns: `Script / Command`, `Invocation`, `Description` | Merges `operations` facts (`fact.data.commands`) with `repo.scripts` |
| `dependencies_table` | Languages/packages header + GFM table with columns: `Package`, `Version`, `Scope`, `Ecosystem`, `Linked Repo` | Falls back to `empty_message` if no dependencies match |
| `env_table` | GFM table with columns: `Variable`, `Default`, `Required`, `Description` | Expands `config` facts (`data.keys`, `defaults`, `required`, `statement`); falls back to raw `env_keys` when no `config` facts exist |
| `linked_repo_table` | Cross-repo boundary + dependency link table | Combines `fact.links[]` (hydrated with remote statements when `--sibling-index` is passed) and `dependencies` carrying `resolved_repo` |

---

## 5. Synthesized Quality Gates, Level 2 `focus` & Parallel Sharding

### 5.1 Compact `patch` Payload
```jsonc
{
  "sections": {
    "system-overview": {
      "content": "This service handles order validation...\n\n```mermaid\nflowchart TD\n  API --> Store\n```"
    },
    "exposed-boundaries::HTTP": {
      "focus_selected_ids": ["fact:interface:provider-create-order", "file:src/api/server.ts"],
      "focus_excluded_ids": ["sym:src/internal.ts#helper:function"],
      "content": "| Identifier | Inputs | Outputs | Auth / Errors |\n| :--- | :--- | :--- | :--- |\n| `POST /orders` | `customerId`, `items` | `orderId` | `ValidationError` |"
    }
  }
}
```

### 5.2 Level 2 `focus` Validation Rules
When `needs_focus_binding === true`:
* `focus_selected_ids` is required and every ID must belong to `allowed_ids` (`matched_ids`).
* Optional `focus_excluded_ids` must also belong to `allowed_ids` and be strictly disjoint from `focus_selected_ids`.
* Empty selection (`focus_selected_ids: []` with `content: ""`):
  * `on_empty: "omit"` → marks instance `status: "omitted_empty"`, `stale: false`.
  * `on_empty: "placeholder"` → populates `empty_message`, marks `status: "placeholder_empty"`, `stale: false`.
  * `on_empty: "error"` → fails `patch` validation.

### 5.3 Six Deterministic Synthesized Content Gates (`patch` & `validate`)
1. **Balanced code fences & zero leftover placeholders**: Rejects unclosed ```` ``` ```` / `~~~` fences and any unreplaced `{{repo.name}}` or `{{group}}`.
2. **Strict heading nesting**: Any Markdown heading inside section body must be strictly deeper than `section.level` (e.g., inside a level-2 `##` section, only `###`–`######` are allowed; `#` and `##` fail).
3. **Word limit (`format.max_words`)**: Counts prose words outside fenced code blocks and HTML comments; fails if count exceeds `max_words`.
4. **Required table columns (`format.required_table_columns`)**: Requires at least one GFM pipe table whose normalized headers include every declared column.
5. **Required Mermaid diagram (`format.required_mermaid`)**: Requires a closed ```` ```mermaid ```` fence whose first non-empty line starts with the declared diagram directive (`flowchart`/`graph`, `sequenceDiagram`, `erDiagram`, `classDiagram`, `stateDiagram-v2`).
6. **`lockfile_only` ID hygiene**: Rejects raw `file:*`, `sym:*`, and `fact:*` IDs inside reader-facing Markdown whenever `output.provenance === "lockfile_only"`.

### 5.4 Parallel Sharding Protocol
When `prepare` reports `recommended_shards > 1`:
1. Each subagent (`k = 1..N`) runs `doc-cli.mjs todo --shard <k>/<N> --max-tokens 100000`, writes `.doc_work/patch-shard-<k>.json`, and verifies it via `doc-cli.mjs patch --input .doc_work/patch-shard-<k>.json --dry-run`.
2. The coordinator merges all shards in one lockfile write via `doc-cli.mjs patch --input-dir .doc_work --partial`, removes `.doc_work`, and runs `assemble` + `validate --strict`.

---

## 6. Document Assembly, Manual Blocks & Provenance (`assemble`)

### 6.1 Manual Block Preservation (`allow_manual_blocks: true`)
Existing human-authored islands in the target `.md` file survive every `assemble` run without duplication:
```markdown
<!-- doc-contract:manual:start -->
Custom operational caveats written by the team.
<!-- doc-contract:manual:end -->

<!-- doc-contract:manual:start:architecture-notes -->
### ADR-042 Notes
Named islands preserve multiple manual blocks in order.
<!-- doc-contract:manual:end:architecture-notes -->
```
`todo` surfaces `existing_manual_blocks` alongside section data so the agent knows what humans already wrote and avoids repeating it.

### 6.2 Provenance Rendering Modes (`output.provenance`)
* **`"lockfile_only"` (default)**: Clean Markdown with zero raw IDs; full `matched_ids` and `focus_selected_ids` remain queryable in `ai-docs/.doc-contracts/<id>.lock.json`.
* **`"inline"`**: Appends `_Sources: \`id1\`, \`id2\`_` beneath each rendered section.
* **`"footnote"`**: Appends `[^<instance>]` footnote references to section headings and emits a consolidated `---` footnote block at the bottom of the `.md` file.

### 6.3 Strict Validation Gate (`validate --strict`)
Verifies all of the following before exiting `0`:
1. Contract lints cleanly and matches `lock.contract_hash`.
2. Zero `stale: true` or `error_empty` instances remain in the lockfile.
3. Every synthesized section passes all 6 content gates and Level 2 `focus` rules.
4. Target `.md` exists on disk and its live SHA-256 matches `lock.output_sha256` (confirming `assemble` was run after the last `patch`).
5. Under `--strict`, fails if `fact_index.json` has stale items (unless `--allow-stale` is explicitly passed for drafts).
