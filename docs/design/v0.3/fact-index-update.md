# Design Document: `fact-index-update` (v0.3 Incremental Sync Skill)

* **Artifact**: Existing `<repo_root>/ai-docs/fact_index.json` (`version: "0.3"`)
* **CLI**: `fact-cli.mjs` (`sync`, `link`, `plan`, `todo`, `patch`, `validate`, `status`, `query`)
* **Runtime**: Node.js `>=20`, `web-tree-sitter`, `tree-sitter-wasms`

---

## 1. Purpose & Incremental Lifecycle

`fact-index-update` synchronizes an existing `fact_index.json` (`v0.3`) after PR edits, file renames, taxonomy updates, or sibling-repository contract changes while preserving all unchanged semantic work. It shares the `fact-cli.mjs` engine with `code-to-json` v0.3, running `sync` (never `scan`) so prior summaries, details, tags, facts, and manual links survive:

```mermaid
flowchart LR
  S1["Step 1: sync\n(re-scan AST, preserve unchanged,\nmigrate renames, diff taxonomy,\ncascade staleness)"] --> S2["Step 2: link (optional)\n(match linkable facts,\ndetect remote target_hash drift)"]
  S2 --> S3["Step 3: topological todo -> patch\n(resolve dependency_depth 0..N;\nupdate, delete_facts, or mark_fresh)"]
  S3 --> S4["Step 4: validate --strict\n(0 stale, AST-backed details,\ncoverage gates)"]
```

---

## 2. Incremental Sync Algorithm (`syncRepository`)

1. **Test-Inclusion Auto-Preservation**: Unless `--include-tests` is explicitly passed, `sync` checks whether the existing index contains any test/fixture file paths and reuses that boolean automatically.
2. **File Matching & Exact-Hash Rename Migration**:
   * **Unchanged (`path` + `sha256` match)**: Keeps `summary`, `details`, `tags`, and `stale: false`.
   * **Renamed (deleted `oldPath` + added `newPath` with identical `sha256`)**:
     * Migrates `summary`, `details`, and `tags` to `file:<newPath>` and `sym:<newPath>#...`.
     * Automatically rewrites embedded `file:<oldPath>` and `sym:<oldPath>#...` strings inside `files[].details`, `symbols[].details`, `facts[].sources`, and `facts[].data` so facts don't break on pure file moves.
   * **Modified (`path` matches, `sha256` differs)**: Keeps prior `summary`/`details`/`tags` (surfaced in `todo` as `existing_summary`/`existing_details`/`existing_tags`) and sets `stale: true`.
3. **Shift-Tolerant Symbol Preservation**:
   * Matches existing symbols by `id` (`sym:<path>#<qualified_name>:<kind>`).
   * If `oldSym.hash === newSym.hash` (CRLF-normalized trimmed span SHA-256), updates `lines` to the new line range while preserving `summary`, `details`, `tags`, and `stale: false` with zero agent work.
   * If `hash` changed, preserves prior semantic fields for auditing and marks `stale: true`.
4. **Taxonomy Evolution Diff (`diffTaxonomies`)**:
   * Compares old vs. new `taxonomy.hash`, `fact_categories`, and `entity_tags`.
   * Detects removed categories, modified category rules (`required_data`, `linkable`, `require_coverage`), and invalidated strict tags, marking affected facts/files/symbols stale with explicit taxonomy reasons.
5. **Cross-Repo State Preservation**:
   * Copies `resolved_repo` onto surviving `repo.dependencies[]` entries.
   * Preserves all `facts[].links[]` (`origin: "linked"` and `"manual"`) on surviving facts.

---

## 3. Deterministic Multi-Layer Staleness Cascade

Instead of full-index invalidation or asking the LLM to guess blast radius, `sync` and `link` propagate `stale: true` and structured `stale_reason` tags deterministically across four dependency layers:

```mermaid
flowchart TD
  Change["Code / File / Taxonomy / Remote Change"] --> Direct["Layer 1: Direct Sources\nmodified_symbol / modified_file /\ndeleted_file / deleted_symbol"]
  Change --> Contract["Layer 2a: Contract Change\n(signature, exported, or value changed)\nTransitive AST calls/refs cascade"]
  Change --> Body["Layer 2b: Body-Only Change\n(signature, exported, value unchanged)\nBounded 1-hop caller cascade"]
  Direct --> FactGraph["Layer 3: Fact-to-Fact Chains\nEmbedded fact:* IDs inside fact.data"]
  Contract --> FactGraph
  Body --> FactGraph
  Remote["Layer 4: Sibling Repo link\nRemote target_hash drift or deletion"] --> FactGraph
```

### Complete `stale_reason` Matrix (All 12 Prefixes)

| `stale_reason` Prefix | Exact Trigger Condition | Required Agent Action |
| :--- | :--- | :--- |
| `modified_symbol:<sym>` | Symbol in `fact.sources[]` or `fact.data` changed its AST span `hash`. | Read updated lines; upsert `facts` if behavior/literals changed, or `mark_fresh`. |
| `modified_file:<file>` | Non-symbol file in `fact.sources[]` or `fact.data` (e.g., `.sql`, config) changed `sha256`. | Read updated file; update `statement`/`data`/`sources.lines` or `mark_fresh`. |
| `deleted_file:<file>` / `deleted_symbol:<sym>` | Cited file or symbol was removed (not renamed). | Re-anchor `sources`/`data` via `facts` upsert, or remove via `delete_facts`. |
| `upstream_symbol_changed:<root>-><sym>` | `<root>` changed `signature`, `exported`, or constant `value`, and `<sym>` transitively calls/references `<root>`. | Check if `<root>`'s contract/value change alters `<sym>`'s fact; upsert or `mark_fresh`. |
| `deleted_upstream_symbol:<root>-><sym>` | `<root>` was deleted while `<sym>` called/referenced it. | Inspect `<sym>`; update or delete impacted fact. |
| `callee_body_changed:<callee>-><caller>` | Direct 1-hop `<callee>` changed internal body only (same signature/export/value). Bounded to 1 hop to avoid repo-wide storms. | Verify if behavior change affects `<caller>`'s documented contract; upsert or `mark_fresh`. |
| `upstream_fact_stale:<fact>` / `upstream_fact_updated:<fact>` | Upstream `<fact>` embedded in this fact's `data` went stale or changed `{ statement, tags, data }` content hash. | Resolve `<fact>` first (`dependency_depth` lower), then update or `mark_fresh`. |
| `deleted_fact:<fact>` | Upstream `<fact>` embedded in this fact's `data` was deleted. | Remove `<fact>` from `data` via upsert, or delete via `delete_facts`. |
| `linked_repo_fact_changed:<repo>::<fact>` / `linked_target_deleted:<repo>::<fact>` | Remote repo's linked fact changed its `target_hash` or was removed during `fact-cli link`. | Query remote index (`fact-cli query --index <remote> --id <fact>`) and align or `mark_fresh`. |
| `taxonomy_category_removed:<cat>` | Category `<cat>` was disabled/removed in active `fact-taxonomy.json`. | Migrate fact to an active category (`facts` upsert + `delete_facts`) or delete it. |
| `taxonomy_category_changed:<cat>` | Category `<cat>` changed `required_data`, `linkable`, or `require_coverage`. | Upsert `data` to satisfy new spec, or `mark_fresh` if already compliant. |
| `taxonomy_tags_invalid` | One or more `fact.tags` are no longer in strict `entity_tags.values`. | Upsert fact with valid tags from `todo.taxonomy.entity_tags.values`. |

---

## 4. Cross-Repo Linking (`fact-cli link`)

Given two or more `fact_index.json` paths (`fact-cli link repoA/ai-docs/fact_index.json repoB/ai-docs/fact_index.json`):
1. **Package Dependency Resolution**: Matches each repo's `repo.dependencies[].name` against sibling repos' `repo.packages[].name` (within same `ecosystem`) and writes `resolved_repo: "<sibling.repo.id>"`.
2. **Linkable Fact Matching**: For every category where `taxonomy.fact_categories[cat].linkable === true` (default: `interface`):
   * Pairs `role: "provider"` facts in Repo A with `role: "consumer"` facts in Repo B sharing a `channel` and overlapping `identifiers` (or `callback_identifiers`).
   * Writes bidirectional `links[]` entries with `origin: "linked"` and `target_hash = hashFactContent(remoteFact)` (SHA-256 of canonical `{ statement, tags, data }`).
   * Preserves all `origin: "manual"` links untouched while checking their `target_hash` for drift.
3. **Cross-Repo Staleness Detection**: If an existing link's stored `target_hash` differs from the remote fact's current `hashFactContent()`, marks the local fact `stale: true` with `linked_repo_fact_changed:<repo>::<fact>`.

---

## 5. Topological `todo` Ordering & Surgical `patch` Payload

`fact-cli.mjs todo` computes `dependency_depth` over embedded `fact:*` chains (depth `0` = leaf/root facts, depth `1+` = facts referencing depth `0` facts in `data`) so updates proceed bottom-up. When an upstream fact is patched without changing its `{ statement, tags, data }` hash, downstream facts avoid unnecessary churn.

### Surgical `patch` Shape

```jsonc
{
  "files": {
    "file:src/upload.ts": {
      "summary": "Handles multipart upload validation and persistence.",
      "tags": ["interface", "security"],
      "details": {
        "role": "HTTP upload handler module",
        "responsibilities": ["Defines MAX_BYTES ceiling", "Validates payload sizes in handleUpload"],
        "side_effects": ["Persists accepted uploads to storage"],
        "internal_flow": "handleUpload checks byte length against MAX_BYTES before writing."
      }
      // Or simply: { "mark_fresh": true } when existing_* is 100% accurate and detail_errors/tag_errors are []
    }
  },
  "symbols": {
    "sym:src/upload.ts#MAX_BYTES:constant": { "mark_fresh": true },
    "sym:src/upload.ts#handleUpload:function": {
      "summary": "Validates payload against 50MB MAX_BYTES limit.",
      "tags": ["interface", "security"],
      "details": {
        "purpose": "Validates and stores uploaded payloads.",
        "behavior": ["Rejects payloads exceeding MAX_BYTES", "Writes validated payload to storage"],
        "inputs": { "req": "Incoming upload request" },
        "outputs": "Promise resolving to stored upload descriptor",
        "side_effects": ["Writes upload object to storage"],
        "errors": ["Throws PayloadTooLargeError when payload exceeds MAX_BYTES"]
      }
    }
  },
  "facts": [
    {
      "id": "fact:interface:provider-upload",
      "category": "interface",
      "tags": ["interface", "security"],
      "statement": "handleUpload enforces a 50MB payload ceiling.",
      "data": { "role": "provider", "channel": "HTTP", "identifiers": ["POST /upload"], "values": { "maxMb": 50 } },
      "sources": [{ "file": "file:src/upload.ts", "symbol": "sym:src/upload.ts#handleUpload:function", "lines": [2, 8] }]
    }
  ],
  "delete_facts": ["fact:interface:removed-endpoint"],
  "mark_fresh": ["fact:config:env-bucket"],
  "add_links": [
    {
      "fact_id": "fact:interface:provider-upload",
      "repo": "acme/web-app",
      "target_id": "fact:interface:consumer-upload",
      "relation": "consumed_by"
    }
  ]
}
```
