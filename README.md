# code-to-json

Portable agent skill and `web-tree-sitter` Node CLI that explores a repository and generates (and incrementally maintains) **`fact_index.json`** — a deterministic, code-grounded single source of truth for downstream **Document Contracts** (Developer Guides, Onboarding, Architecture Docs, API References, Runbooks).

## Architecture Overview

1. **Deterministic AST & Repo Pass (`fact-cli.mjs scan`)**:
   * Uses `web-tree-sitter` + `tree-sitter-javascript.wasm` in memory (no intermediate AST dump files).
   * Extracts `repo` metadata (`id`, `packages`, `dependencies`, `scripts`), `files[]` (`sha256`, `imports`, `exports`, `env_keys`), and exhaustive public + internal/private `symbols[]` (`id`, `lines`, shift-tolerant `hash`, `signature`, literal `value`, `docstring`, resolved `calls`).
2. **Agent Semantic Pass (`fact-cli.mjs todo` + `patch`)**:
   * Fills factual 1-line `summary` fields where docstrings are absent.
   * Extracts concrete, framework-agnostic `facts[]` across 8 flat categories (`overview`, `architecture`, `interface`, `data`, `flow`, `config`, `operations`, `constraint`) with **mandatory non-empty `data` values** copied from code and mandatory `sources` (`file`, `symbol`, `lines`).
3. **Shift-Tolerant Incremental PR Sync (`fact-cli.mjs sync`)**:
   * Preserves descriptions and updates line numbers automatically when functions shift up/down in a modified file (`hash` match).
   * Marks only modified symbols/files and dependent `facts[]` `stale: true` for surgical PR updates with clean, canonically sorted Git diffs.
4. **Multi-Repo Linking (`fact-cli.mjs link`)**:
   * Connects independent per-repo `fact_index.json` files via package dependencies (`dependencies` <-> `packages`) and generic `provider` <-> `consumer` `identifiers` / `callback_identifiers` (including custom CDK constructs, Lambda triggers, queues/topics, and HTTP APIs), while preserving `"origin": "manual"` links for external third-party round-trips.

## Repository Layout

```text
skills/code-to-json/
├── SKILL.md                          # Portable skill instructions
├── package.json                      # web-tree-sitter + WASM grammar dependencies
├── scripts/
│   ├── fact-cli.mjs                  # CLI entrypoint (scan, sync, status, todo, patch, validate, link, query)
│   └── lib/
│       ├── canonical.mjs             # Deterministic IDs, span hashing, canonical JSON sorting
│       ├── js-ast.mjs                # web-tree-sitter JavaScript AST symbol/import/call/env extractor
│       ├── repo-scan.mjs             # Repo discovery, scan, and incremental PR sync engine
│       ├── patch-validate.mjs        # Atomic patch merger and strict schema/data/source validator
│       └── link-query.mjs            # Multi-repo linker, todo generator, and Document Contract query engine
└── references/
    ├── fact_index.schema.json        # JSON Schema (Draft 2020-12)
    ├── schema-and-ids.md             # ID grammar and required concrete `data` shapes per category
    └── workflows.md                  # PR incremental sync and multi-repo linking workflows
```

## Quick Start

```bash
# Install WASM parser dependencies
npm install

# Run automated test suite
npm test

# Scan any repository
node skills/code-to-json/scripts/fact-cli.mjs scan --repo /path/to/repo

# Query slice for a downstream Document Contract
node skills/code-to-json/scripts/fact-cli.mjs query --index /path/to/repo/fact_index.json --section facts --category interface
```
