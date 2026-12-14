# code-to-json & fact-index-update

Two **self-contained portable agent skills** ready to drop directly into any repository's `.github/skills/` (or `.agents/skills/`) to generate and maintain **`fact_index.json`** (`v0.3`) as a single source of truth for downstream **Document Contracts**.

## Drop-In Usage (`.github/skills/`)

Copy either or both skill folders into any target repository and install their WASM parser dependencies (or let the agent run `npm install --prefix` automatically on first use):

```bash
mkdir -p /path/to/target-repo/.github/skills
cp -R skills/code-to-json skills/fact-index-update /path/to/target-repo/.github/skills/

npm install --prefix /path/to/target-repo/.github/skills/code-to-json
npm install --prefix /path/to/target-repo/.github/skills/fact-index-update
```

*(Ensure `.github/skills/*/node_modules/` is in your target repo's `.gitignore`.)*

## Skills

1. **`code-to-json`** ([skills/code-to-json/SKILL.md](./skills/code-to-json/SKILL.md)) — **Bootstrap Skill**:
   * Scans an unindexed repository (`scan`) into a **`v0.3`** `fact_index.json` across **TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`) and JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`)**, resolving `tsconfig.json` `paths`, `NodeNext` `.js`->`.ts` imports, and barrel re-exports; extracts exhaustive public + internal/private AST symbols (`function`, `method`, `constructor`, `class`, `interface`, `type`, `enum`, `namespace`, `property`, `variable`, `constant`, object helpers, `params`, `return_type`, `async`, `generator`, `throws`, `branches`, `calls`, `refs`, `env_keys`, docstrings).
   * Supports **dynamic taxonomy configuration** (`--config` or auto-discovered `fact-taxonomy.json` / `.fact-index/taxonomy.json`) with **Scoped 5** default `fact_categories` (`interface`, `flow`, `config`, `operations`, `data`) and **8** strict default `entity_tags` (`config`, `data`, `domain`, `interface`, `operations`, `security`, `state`, `utility`) applied across files, symbols, and facts.
   * Enforces 100% file and symbol `summary` + AST-backed `details` + `tags`, plus evidence-driven `require_coverage` gates (`env_keys`, `scripts`, `schema_files`) via `todo` and `validate --strict`.
2. **`fact-index-update`** ([skills/fact-index-update/SKILL.md](./skills/fact-index-update/SKILL.md)) — **Incremental PR & Cross-Repo Update Skill**:
   * Synchronizes an existing `fact_index.json` (`sync` + optional `link`), preserves `summary`, `details`, and `tags`, automatically shifts line numbers on unchanged symbols via `hash`, migrates renamed files (including embedded `file:`/`sym:` IDs in `details` and `fact.data`), detects taxonomy config diffs, deterministically cascades `stale: true` across AST `calls`/`refs`, `fact.data` chains, and cross-repo `target_hash` links, orders `todo` topologically by `dependency_depth`, and enforces surgical `patch` updates + AST-backed `validate --strict`.

## Repository Layout

```text
skills/
├── code-to-json/                     # Drop-in folder for .github/skills/code-to-json
│   ├── SKILL.md
│   ├── package.json
│   ├── references/
│   │   ├── fact_index.schema.json
│   │   ├── taxonomy.schema.json
│   │   └── schema-and-ids.md
│   └── scripts/
│       ├── fact-cli.mjs
│       └── lib/*.mjs
└── fact-index-update/                # Drop-in folder for .github/skills/fact-index-update
    ├── SKILL.md
    ├── package.json
    ├── references/
    │   ├── fact_index.schema.json
    │   ├── taxonomy.schema.json
    │   └── update-and-cascade.md
    └── scripts/
        ├── fact-cli.mjs
        └── lib/*.mjs

tests/
└── fact-cli.test.mjs                 # Automated end-to-end test suite
```

## Running Tests

```bash
npm install
npm test
```
