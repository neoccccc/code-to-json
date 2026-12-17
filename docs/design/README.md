# Design Documents

Architectural design documentation for **`code-to-json`** across its two generations:

1. **Current (`v0.4`)** — Lean, pure-deterministic TypeScript AST relationship graph (`code_graph.json`) built for graph traversal and decoupled downstream enrichment.
2. **Previous (`v0.3`)** — Monolithic hybrid AST + LLM semantic index (`fact_index.json`) and its full 4-skill documentation pipeline.

## Index

| Document | Scope | Version |
| :--- | :--- | :--- |
| [v0.4-code-to-json.md](./v0.4-code-to-json.md) | Lean TypeScript AST relationship graph (`code_graph.json`), extraction, resolution, traversal CLI, and decoupled enrichment pattern | `v0.4` (Current) |
| [v0.3/architecture.md](./v0.3/architecture.md) | End-to-end 4-skill pipeline, shared invariants, and data-flow architecture | `v0.3` |
| [v0.3/code-to-json.md](./v0.3/code-to-json.md) | Bootstrap indexer (`fact_index.json`), Scoped 5 taxonomy, 3-tier completeness, and sharded enrichment | `v0.3` |
| [v0.3/fact-index-update.md](./v0.3/fact-index-update.md) | Incremental PR sync, shift-tolerant matching, multi-hop staleness cascade, and cross-repo linking | `v0.3` |
| [v0.3/doc-contract.md](./v0.3/doc-contract.md) | Portable ID-free Document Contracts (`*.contract.json`), Level 1 selectors, leak linter, and dry-run preview | `v0.1` (for `v0.3`) |
| [v0.3/doc-generate.md](./v0.3/doc-generate.md) | Deterministic + synthesized Markdown doc generation, lockfile caching, Level 2 `focus`, and validation gates | `v0.1` (for `v0.3`) |

## Generation Comparison (`v0.3` vs. `v0.4`)

| Dimension | `v0.3` (`fact_index.json`) | `v0.4` (`code_graph.json`) |
| :--- | :--- | :--- |
| **Core philosophy** | Single file combining deterministic AST metadata with mandatory LLM-authored `summary`, `details`, `tags`, and `facts[]` | Pure deterministic AST graph; LLM enrichment lives in a separate file joined via stable `node.id` + `node.hash` |
| **Graph representation** | Separate `files[]` and `symbols[]` with untyped adjacency arrays (`calls[]`, `refs[]`, `imports[]`) | Unified `nodes[]` + 12 typed directed `edges[]` (`contains`, `imports`, `exports`, `calls`, `instantiates`, `extends`, `implements`, `overrides`, `decorates`, `returns`, `type_of`, `references`) + compact `unresolved[]` |
| **Target languages** | JS/TS/TSX AST + non-JS file-only entries | TypeScript & TSX (`.ts`, `.tsx`, `.mts`, `.cts`) with monorepo workspace package resolution |
| **TS granularity** | Top-level & class declarations; interfaces/types/enums as single leaf nodes | Interface/type/enum members, constructor parameter properties, destructured exports, HOF class fields, ambient declarations, TSX components, plus optional `return_type`, `type`, `params`, `type_parameters`, `decorators`, `docstring`, and file diagnostics |
| **External & unresolved refs** | External packages in `files[].imports[]`; unresolved calls mixed as raw strings in `calls[]` | `ext:<specifier>` targets on `imports` edges; non-builtin in-repo misses in compact `unresolved[]` |
| **CLI complexity** | 9 commands (`scan`, `sync`, `status`, `plan`, `todo`, `patch`, `validate`, `link`, `query`) | 4 commands (`scan`, `sync`, `traverse`, `validate`) |
| **Sibling skill status** | `fact-index-update`, `doc-contract`, `doc-generate` all target `v0.3` | Sibling skills remain on `v0.3` pending future migration onto `v0.4` + external enrichment |
