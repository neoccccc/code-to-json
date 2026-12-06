# code-to-json & fact_index_update

Two focused portable agent skills backed by a shared `web-tree-sitter` Node CLI (`packages/fact-cli`) for generating and maintaining **`fact_index.json`** as a single source of truth for downstream **Document Contracts**.

## Skills

1. **`code-to-json`** ([skills/code-to-json/SKILL.md](./skills/code-to-json/SKILL.md)) — **Bootstrap Skill**:
   * Scans an unindexed repository (`scan`), builds exhaustive public + private JS AST symbols (`calls`, `refs`, `env_keys`, constants, docstrings), guides bottom-up semantic `patch` enrichment with mandatory concrete `data` values, optionally runs initial multi-repo `link`, and runs `validate --strict`.
2. **`fact_index_update`** ([skills/fact_index_update/SKILL.md](./skills/fact_index_update/SKILL.md)) — **Incremental PR & Cross-Repo Update Skill**:
   * Synchronizes an existing `fact_index.json` (`sync` + optional `link`), automatically shifts line numbers on unchanged symbols via `hash`, migrates renamed files, deterministically cascades `stale: true` across AST `calls`/`refs`, `fact.data` chains, and cross-repo `target_hash` links, orders `todo` topologically by `dependency_depth`, and enforces surgical `patch` + `validate --strict` updates.

## Repository Layout

```text
packages/fact-cli/                    # Shared web-tree-sitter CLI & library
├── fact-cli.mjs                      # CLI (scan, sync, status, todo, patch, validate, link, query)
├── lib/
│   ├── canonical.mjs                 # Deterministic IDs, hashes, canonical JSON sorting
│   ├── js-ast.mjs                    # web-tree-sitter JS AST symbols, calls, refs, env_keys
│   ├── repo-scan.mjs                 # Scan + shift-tolerant PR sync + AST/fact cascade
│   ├── patch-validate.mjs            # Atomic patch + patch-time cascade + strict validator
│   └── link-query.mjs                # Multi-repo linker (target_hash), topological todo, query
└── schema/
    └── fact_index.schema.json        # Formal JSON Schema (v0.1)

skills/
├── code-to-json/                     # Skill 1: Bootstrap a repo into fact_index.json
│   ├── SKILL.md
│   ├── scripts/fact-cli.mjs
│   └── references/
│       ├── fact_index.schema.json
│       └── schema-and-ids.md
└── fact_index_update/                # Skill 2: Incrementally update & cascade fact_index.json
    ├── SKILL.md
    ├── scripts/fact-cli.mjs
    └── references/
        └── update-and-cascade.md
```

## Quick Start

```bash
# Install dependencies (if not already installed)
npm install

# Run automated test suite
npm test

# Bootstrap a new repo index
node skills/code-to-json/scripts/fact-cli.mjs scan --repo /path/to/repo

# Incrementally sync an existing index after PR/code changes
node skills/fact_index_update/scripts/fact-cli.mjs sync --repo /path/to/repo
```
