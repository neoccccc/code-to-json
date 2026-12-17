# Design Document: `fact-index-update` (v0.3 Incremental Sync Skill)

* **Schema Version**: `fact_index.json` (`version: "0.3"`)
* **CLI**: `fact-cli.mjs` (`sync`, `link`, `plan`, `todo`, `patch`, `validate`, `status`, `query`)
* **Runtime**: Node.js `>=20`, `web-tree-sitter`, `tree-sitter-wasms`

---

## 1. Purpose & Responsibilities

`fact-index-update` maintains an existing `ai-docs/fact_index.json` across PRs, refactors, taxonomy config edits, and upstream sibling-repository contract changes—**without re-summarizing unchanged code**. It shares the exact `fact-cli.mjs` core library with `code-to-json` v0.3 while exposing an update-specific workflow (`sync` → optional `link` → topological `todo`/`patch` → `validate --strict`).

---

## 2. Incremental Sync Algorithm (`syncRepository`)

When `fact-cli.mjs sync` runs against an existing `fact_index.json`:

1. **Test-inclusion preservation**: If `--include-tests` is omitted, `sync` inspects whether the existing index contains test/fixture paths and preserves that policy automatically.
2. **Fresh AST rescan**: Re-scans the working tree to obtain current file hashes, symbol spans, AST metadata (`params`, `throws`, `env_keys`, `branches`, `calls`, `refs`), and resolved taxonomy.
3. **File matching & rename migration**:
   * **Unchanged path & `sha256`**: Preserves `summary`, `details`, `tags`, and `stale: false`.
   * **Renamed file (exact `sha256` match on a deleted + added path)**: Migrates `summary`, `details`, `tags`, and automatically rewrites embedded `file:<old>` / `sym:<old>#...` IDs inside `details` and `facts[].sources` / `facts[].data`.
   * **Modified file**: Preserves prior `summary`/`details`/`tags` as `existing_*` audit context and flags `stale: true`.
4. **Shift-tolerant symbol matching**:
   * Symbols match by `id` (`sym:<path>#<qualified_name>:<kind>`).
   * If a symbol's whitespace-normalized span **`hash`** is unchanged, its `lines` update silently while `summary`, `details`, `tags`, and `stale: false` are preserved—even if edits above shifted line numbers.
   * If `hash` changed, prior semantic fields are kept for auditing with `stale: true`.
5. **Taxonomy diffing (`diffTaxonomies`)**:
   * Compares old vs. new `taxonomy.hash`, `fact_categories`, and `entity_tags`.
   * Flags affected facts with `taxonomy_category_removed:<cat>`, `taxonomy_category_changed:<cat>`, or `taxonomy_tags_invalid`, and flags files/symbols whose `tags` violate the updated strict tag set.
6. **Dependency & Link Preservation**:
   * Preserves `repo.dependencies[].resolved_repo` on surviving dependencies and all `facts[].links[]` (`linked` and `manual`) on surviving facts.

---

## 3. Deterministic Staleness Cascade

Rather than blindly invalidating the entire index or relying on the LLM to guess downstream impact, `sync` and `link` propagate `stale: true` + structured `stale_reason` tags deterministically across four dependency layers:

```mermaid
flowchart LR
  SymEdit["Modified / Deleted\nFile or Symbol"] --> Direct["Direct Fact Sources\n(modified_symbol / modified_file /\ndeleted_symbol)"]
  SymEdit --> Contract["Signature / Export / Value Change\n(transitive AST calls/refs)\nupstream_symbol_changed"]
  SymEdit --> Body["Body-Only Change\n(bounded 1-hop caller)\ncallee_body_changed"]
  Direct --> FactChain["Downstream Facts referencing fact:*\n(upstream_fact_stale / deleted_fact)"]
  Contract --> FactChain
  Body --> FactChain
  Remote["Sibling Repo link\n(target_hash drift / deletion)"] --> RemoteStale["linked_repo_fact_changed /\nlinked_target_deleted"]
```

### Key Bounding Rules
* **Contract/value change vs. body-only change**:
  * If a symbol changes its `signature`, `exported` flag, or constant `value`, staleness cascades **transitively** along AST `calls` and `refs` (`upstream_symbol_changed:<root>-><sym>`).
  * If a helper only changes its internal body (same signature/export/value), staleness is **bounded to 1 hop** (`callee_body_changed:<callee>-><caller>`) to prevent whole-repo invalidation storms.
* **Fact-to-fact chaining**: Embedded `fact:*` IDs inside `fact.data` (e.g., `flow.data.steps`) cascade `upstream_fact_stale:<fact>` / `upstream_fact_updated:<fact>` / `deleted_fact:<fact>`.
* **Taxonomy changes**: `taxonomy_category_removed:<cat>`, `taxonomy_category_changed:<cat>`, `taxonomy_tags_invalid`.
* **Cross-repo contract drift (`fact-cli link`)**: Each `fact.links[]` entry stores `target_hash` (deterministic hash of remote `{ statement, tags, data }`). Re-running `link` compares live remote hashes and flags `linked_repo_fact_changed:<repo>::<fact>` or `linked_target_deleted:<repo>::<fact>`.

---

## 4. Topological Resolution & Surgical Patching

1. **Topological `todo` ordering**: `fact-cli.mjs todo` computes `dependency_depth` over embedded `fact:*` chains so agents resolve `dependency_depth: 0` upstream facts first before auditing dependent downstream facts.
2. **Audit context**: Each stale entry in `todo` surfaces `existing_summary`, `existing_details`, `existing_tags`, `detail_errors`, `tag_errors`, and `stale_reason`.
3. **Surgical `patch` operations**:
   * `files` / `symbols`: Update only changed semantic fields, or pass `"mark_fresh": true` when existing text remains accurate and passes AST-backed `detail_errors`/`tag_errors`.
   * `facts`: Upsert updated facts (recomputing content hash; if unchanged, downstream facts avoid unnecessary churn).
   * `delete_facts`: Remove obsolete or removed-category facts.
   * `mark_fresh`: Clear `stale: true` on verified files, symbols, or facts without rewriting unchanged prose.
   * `add_links`: Attach `"origin": "manual"` cross-repo links that persist across future `link` runs.
4. **Completion Gate**: Work ends only when `todo.progress.complete === true` and `validate --strict` exits `0`.
