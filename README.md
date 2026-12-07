# code-to-json & fact-index-update

Two **self-contained portable agent skills** ready to drop directly into any repository's `.github/skills/` (or `.agents/skills/`) to generate and maintain **`fact_index.json`** as a single source of truth for downstream **Document Contracts**.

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
   * Scans an unindexed repository (`scan`) across **TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`) and JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`)**, resolving `tsconfig.json` `paths`, `NodeNext` `.js`->`.ts` imports, and barrel re-exports; extracts exhaustive public + internal/private AST symbols (`function`, `method`, `class`, `interface`, `type`, `enum`, `namespace`, `property`, `constant`, object helpers, `calls`, `refs`, `env_keys`, docstrings); and enforces 100% file, symbol, `process.env`, and directory completeness via `todo` + `validate --strict`.
2. **`fact-index-update`** ([skills/fact-index-update/SKILL.md](./skills/fact-index-update/SKILL.md)) — **Incremental PR & Cross-Repo Update Skill**:
   * Synchronizes an existing `fact_index.json` (`sync` + optional `link`), automatically shifts line numbers on unchanged symbols via `hash`, migrates renamed files, deterministically cascades `stale: true` across AST `calls`/`refs`, `fact.data` chains, and cross-repo `target_hash` links, orders `todo` topologically by `dependency_depth`, and enforces surgical `patch` + `validate --strict` updates.

## Repository Layout

```text
skills/
├── code-to-json/                     # Drop-in folder for .github/skills/code-to-json
│   ├── SKILL.md
│   ├── package.json
│   ├── references/
│   │   ├── fact_index.schema.json
│   │   └── schema-and-ids.md
│   └── scripts/
│       ├── fact-cli.mjs
│       └── lib/*.mjs
└── fact-index-update/                # Drop-in folder for .github/skills/fact-index-update
    ├── SKILL.md
    ├── package.json
    ├── references/
    │   ├── fact_index.schema.json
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
