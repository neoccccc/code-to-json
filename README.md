# code-to-json & fact-index-update

Two **100% self-contained, zero-install** agent skills ready to drop directly into any repository's `.github/skills/` (or `.agents/skills/`), backed by a single shared source package (`packages/fact-cli`) for development.

## Drop-In Usage (`.github/skills/`)

Copy either or both skill folders into any target repository — **no `npm install` or `node_modules` needed** (the `web-tree-sitter` runtime and `tree-sitter-javascript.wasm` grammar are vendored inside each skill's `scripts/vendor/`):

```bash
mkdir -p /path/to/target-repo/.github/skills
cp -R skills/code-to-json skills/fact-index-update /path/to/target-repo/.github/skills/
```

## Skills

1. **`code-to-json`** ([skills/code-to-json/SKILL.md](./skills/code-to-json/SKILL.md)) — **Bootstrap Skill**:
   * Scans an unindexed repository (`scan`), builds exhaustive public + private JS AST symbols (`calls`, `refs`, `env_keys`, constants, docstrings), guides bottom-up semantic `patch` enrichment with mandatory concrete `data` values, optionally runs initial multi-repo `link`, and runs `validate --strict`.
2. **`fact-index-update`** ([skills/fact-index-update/SKILL.md](./skills/fact-index-update/SKILL.md)) — **Incremental PR & Cross-Repo Update Skill**:
   * Synchronizes an existing `fact_index.json` (`sync` + optional `link`), automatically shifts line numbers on unchanged symbols via `hash`, migrates renamed files, deterministically cascades `stale: true` across AST `calls`/`refs`, `fact.data` chains, and cross-repo `target_hash` links, orders `todo` topologically by `dependency_depth`, and enforces surgical `patch` + `validate --strict` updates.

## Repository Layout (Development)

```text
packages/fact-cli/                    # Single source of truth edited during development
├── fact-cli.mjs                      # CLI (scan, sync, status, todo, patch, validate, link, query)
├── lib/*.mjs                         # Canonical, JS AST, repo scan/sync/cascade, patch/validate, link/query
└── schema/fact_index.schema.json     # Formal JSON Schema (v0.1)

scripts/build-skills.mjs              # Packs packages/fact-cli + WASM runtime into both standalone skills

skills/
├── code-to-json/                     # Self-contained drop-in folder for .github/skills/code-to-json
│   ├── SKILL.md
│   ├── references/
│   └── scripts/                      # Bundled fact-cli.mjs, lib/*.mjs, vendor/*.wasm
└── fact-index-update/                # Self-contained drop-in folder for .github/skills/fact-index-update
    ├── SKILL.md
    ├── references/
    └── scripts/                      # Bundled fact-cli.mjs, lib/*.mjs, vendor/*.wasm
```

## Development Workflow

```bash
# Install dev workspace dependencies
npm install

# Sync packages/fact-cli + WASM files into both standalone skill folders
npm run build

# Verify bundle sync and run automated test suite
npm test
```
