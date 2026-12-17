# Design Document: `v0.3` System Architecture (4-Skill Pipeline)

* **Index Schema**: `fact_index.json` (`version: "0.3"`)
* **Contract & Lockfile Schema**: `*.contract.json` (`v0.1`), `*.lock.json` (`v0.1`)
* **Skills**: `code-to-json`, `fact-index-update`, `doc-contract`, `doc-generate`

---

## 1. Overview & Architectural Vision

The `v0.3` system is a **four-skill, drop-in agent documentation pipeline** designed to be copied directly into any repository's `.github/skills/` or `.agents/skills/` folder. It separates **fact extraction**, **incremental maintenance**, **portable document specification**, and **cached document rendering** into four self-contained skills:

```mermaid
flowchart TD
  Repo["Target Repository\n(JS/TS/TSX + Config/Schemas)"] --> C2J["1. code-to-json (v0.3)\nBootstrap scan -> plan -> todo/patch -> link -> validate"]
  C2J --> Index["ai-docs/fact_index.json\n(Single Source of Truth, v0.3)"]
  Repo -. "PR / code changes" .-> FIU["2. fact-index-update (v0.3)\nsync -> link -> topological todo/patch -> validate"]
  FIU --> Index
  Siblings["Sibling Repo\nfact_index.json(s)"] -. "link (target_hash)" .-> Index

  DC["3. doc-contract (v0.1)\nlist-presets -> init -> lint -> preview"] --> Contract["ai-docs/contracts/*.contract.json\n(Portable, ID-free spec)"]
  Index -. "optional preview / leak check" .-> DC

  Index --> DG["4. doc-generate (v0.1)\ndiscover -> prepare -> todo/patch -> assemble -> validate"]
  Contract --> DG
  DG --> Lock["ai-docs/.doc-contracts/<id>.lock.json\n(section_hash + input_hash + provenance)"]
  DG --> Docs["ai-docs/generated/*.md\n(Reader-facing Markdown + manual islands)"]
```

## 2. Core Design Invariants

1. **CLI-only mutation**: Agents never hand-edit `fact_index.json`, `*.lock.json`, or generated Markdown files; all writes flow through `fact-cli.mjs`, `contract-cli.mjs`, or `doc-cli.mjs` with canonical sorting, schema enforcement, and atomic writes.
2. **Self-contained drop-in packaging**: Each skill folder ships its own `SKILL.md`, `package.json`, `references/`, and `scripts/`.
   * `code-to-json` and `fact-index-update` depend only on `web-tree-sitter` and `tree-sitter-wasms` (Node.js `>=20`).
   * `doc-contract` and `doc-generate` use pure Node.js `>=20` with **zero npm dependencies**.
3. **Deterministic vs. Semantic Split**:
   * **Deterministic code** handles AST parsing, hashing, import/call/ref resolution, staleness cascading, taxonomy enforcement, structural contract selection, deterministic tables, lockfile caching, and validation gates.
   * **LLM agents** focus strictly on bounded semantic tasks (`todo` → `patch`): writing summaries/details/facts in `code-to-json`/`fact-index-update`, authoring portable contracts in `doc-contract`, and synthesizing narrative/diagram sections in `doc-generate`.
4. **Portability via ID Isolation**: Concrete repository IDs (`file:*`, `sym:*`, `fact:*`) live inside `fact_index.json` and each repo's `.doc-contracts/<id>.lock.json`—never inside `*.contract.json` specs and (by default `lockfile_only` provenance) never inside reader-facing Markdown prose.
5. **Default Workspace Layout (`ai-docs/`)**:
   ```text
   <repo_root>/ai-docs/
   ├── fact_index.json                 # Single source of truth (v0.3)
   ├── contracts/*.contract.json       # Portable Document Contracts (v0.1)
   ├── .doc-contracts/<id>.lock.json   # Per-doc cache, hashes, focus bindings, provenance
   └── generated/*.md                  # Generated Markdown documents
   ```

## 3. Skill Design Documents

* [code-to-json.md](./code-to-json.md) — Initial `fact_index.json` (`v0.3`) bootstrap, dynamic taxonomy, 3-tier completeness, and sharding.
* [fact-index-update.md](./fact-index-update.md) — Incremental PR sync, rename migration, multi-hop staleness cascades, and cross-repo linking.
* [doc-contract.md](./doc-contract.md) — Portable contract schema, Level 1 selectors, graph expansion, leak linting, and dry-run preview.
* [doc-generate.md](./doc-generate.md) — Contract discovery, deterministic templates, lockfile caching, Level 2 `focus`, manual blocks, and strict quality gates.
