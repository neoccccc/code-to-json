# Design Document: `v0.3` System Architecture (4-Skill Pipeline)

* **Index Schema**: `fact_index.json` (`version: "0.3"`), `fact-taxonomy.json` (`version: "0.1"`)
* **Contract & Lockfile Schema**: `*.contract.json` (`schema_version: "0.1"`), `*.lock.json` (`schema_version: "0.1"`)
* **Skills**: `code-to-json` (v0.3), `fact-index-update`, `doc-contract`, `doc-generate`

---

## 1. End-to-End Architecture & Data Flow

The `v0.3` system is a four-skill, drop-in documentation pipeline designed to be copied directly into any target repository's `.github/skills/` (or `.agents/skills/`) folder. Each skill owns one bounded phase of the lifecycle:

```mermaid
flowchart TD
  Repo["Target Repository\n(JS/TS/TSX + Config/Schemas)"] --> C2J["1. code-to-json (v0.3)\nBootstrap: scan -> plan -> todo/patch -> link -> validate"]
  C2J --> Index["ai-docs/fact_index.json\n(Single Source of Truth, v0.3)"]
  Tax["Optional fact-taxonomy.json\n(.fact-index/taxonomy.json)"] --> C2J
  Tax --> FIU

  Repo -. "PR / Commit Changes" .-> FIU["2. fact-index-update (v0.3)\nIncremental: sync -> link -> topological todo/patch -> validate"]
  FIU --> Index
  Siblings["Sibling Repo\nfact_index.json(s)"] -. "link (target_hash + resolved_repo)" .-> Index

  DC["3. doc-contract (v0.1)\nAuthor: list-presets -> init -> lint -> preview"] --> Contract["ai-docs/contracts/*.contract.json\n(Portable, ID-free spec)"]
  Index -. "optional leak check & preview" .-> DC

  Index --> DG["4. doc-generate (v0.1)\nRender: discover -> prepare -> todo/patch -> assemble -> validate"]
  Contract --> DG
  Siblings -. "optional --sibling-index" .-> DG
  DG --> Lock["ai-docs/.doc-contracts/<id>.lock.json\n(section_hash, input_hash, focus bindings, provenance)"]
  DG --> Docs["ai-docs/generated/*.md\n(Reader-facing Markdown + manual islands)"]
```

## 2. Responsibility Boundaries Across the 4 Skills

| Skill | Artifact Owned | Runtime Dependencies | Deterministic Work (CLI) | Semantic Work (Agent) |
| :--- | :--- | :--- | :--- | :--- |
| **`code-to-json` (v0.3)** | `ai-docs/fact_index.json` (initial) | Node `>=20`, `web-tree-sitter`, `tree-sitter-wasms` | File/AST scan, symbol hashes, call/ref resolution, barrel auto-enrichment, balanced sharding, strict AST-backed validation | File/symbol `summary`, `details`, `tags`; cross-cutting `facts[]` |
| **`fact-index-update`** | `ai-docs/fact_index.json` (incremental) | Node `>=20`, `web-tree-sitter`, `tree-sitter-wasms` | Diff & shift-tolerant line preservation, SHA-256 rename/ID migration, taxonomy diff, multi-hop staleness cascade, cross-repo `link` | Audit stale `existing_*` fields, surgical `patch` or `mark_fresh` in topological order |
| **`doc-contract`** | `ai-docs/contracts/*.contract.json` | Pure Node `>=20` (zero deps) | 5 presets, schema check, taxonomy compatibility, zero-ID & `--source-index` leak linter, dry-run `preview` (`input_hash` + bucket counts) | Author/customize portable sections (`select`, `expand`, `repeat_by`, `focus`, `format`/`render`) |
| **`doc-generate`** | `ai-docs/.doc-contracts/*.lock.json` + `ai-docs/generated/*.md` | Pure Node `>=20` (zero deps) | Contract `discover`, 7 deterministic templates, `section_hash` + `input_hash` reuse, Level 2 `focus` ID checks, Markdown format/hygiene gates, manual block preservation | Synthesize only new/stale `mode: "synthesized"` sections from hydrated `todo` slices |

## 3. Shared Architectural Invariants

1. **Exclusive CLI Mutation**: Every JSON index, lockfile, and generated Markdown file is written exclusively by its CLI (`fact-cli.mjs`, `contract-cli.mjs`, `doc-cli.mjs`) with canonical key/array sorting and atomic temp-file writes—preventing drift, malformed JSON, and noisy git diffs.
2. **Two-Level Selection & Portability Split**:
   * **Level 1 (Portable, deterministic)** lives in `*.contract.json` (`select`, `expand`, `repeat_by`) using only `v0.3` primitives and taxonomy categories/tags. Zero `file:*`, `sym:*`, or `fact:*` IDs are allowed in contracts.
   * **Level 2 (Repo-local, cached)** lives in `*.lock.json` (`matched_ids`, `focus_selected_ids`, `section_hash`, `input_hash`, cached `content`).
3. **Reader-Facing Provenance Hygiene**: Under the default `output.provenance: "lockfile_only"`, raw internal IDs (`file:*`, `sym:*`, `fact:*`) are actively rejected from Markdown prose by `doc-cli.mjs` while full source traceability stays in the lockfile.
4. **Canonical Workspace Layout (`ai-docs/`)**:
   ```text
   <repo_root>/
   ├── fact-taxonomy.json                      # Optional custom taxonomy (or .fact-index/taxonomy.json)
   └── ai-docs/
       ├── fact_index.json                     # v0.3 single source of truth
       ├── contracts/
       │   └── <id>.contract.json              # Portable v0.1 Document Contracts
       ├── .doc-contracts/
       │   └── <id>.lock.json                  # Incremental cache, hashes & provenance
       └── generated/
           └── <doc>.md                        # Generated Markdown with optional manual islands
   ```
5. **Cross-Repo Global Addressing**: Local IDs stay concise inside a single index (`sym:src/a.ts#run:function`); across repositories, entities address each other as `<repo.id>::<local_id>` (or `{ repo, target_id, relation, origin, target_hash }` inside `facts[].links[]`).

## 4. Detailed Skill Design Documents

* [code-to-json.md](./code-to-json.md) — `fact_index.json` v0.3 schema, Scoped 5 dynamic taxonomy, 3-tier completeness, AST-backed `details` validation, and parallel sharding.
* [fact-index-update.md](./fact-index-update.md) — Incremental `sync`, shift-tolerant matching, rename migration, all 12 `stale_reason` cascade rules, topological `todo`, and cross-repo `link`.
* [doc-contract.md](./doc-contract.md) — `*.contract.json` v0.1 schema, Level 1 selectors, graph `expand`, `repeat_by` bucketing, `render.columns[].from` paths, leak linter, and `preview`.
* [doc-generate.md](./doc-generate.md) — `discover`, `*.lock.json` schema, 7 deterministic templates, Level 2 `focus`, 6 synthesized validation gates, manual blocks, and provenance modes.
