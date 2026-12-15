# code-to-json, fact-index-update, doc-contract & doc-generate

Four **self-contained portable agent skills** ready to drop directly into any repository's `.github/skills/` (or `.agents/skills/`) to generate and maintain **`fact_index.json`** (`v0.3`), author reusable **Document Contracts**, and generate/update **Markdown documentation**.

## Drop-In Usage (`.github/skills/`)

Copy the skill folders into any target repository and install Tree-sitter dependencies for the two indexing skills (`doc-contract` and `doc-generate` use pure Node.js `>=20` with zero dependencies):

```bash
mkdir -p /path/to/target-repo/.github/skills
cp -R skills/code-to-json skills/fact-index-update skills/doc-contract skills/doc-generate /path/to/target-repo/.github/skills/

npm install --prefix /path/to/target-repo/.github/skills/code-to-json
npm install --prefix /path/to/target-repo/.github/skills/fact-index-update
```

*(Ensure `.github/skills/*/node_modules/` is in your target repo's `.gitignore`.)*

## Skills

1. **`code-to-json`** ([skills/code-to-json/SKILL.md](./skills/code-to-json/SKILL.md)) — **Bootstrap Skill**:
   * Scans an unindexed repository (`scan`) into a **`v0.3`** `ai-docs/fact_index.json` across **TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`) and JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`)**, resolving `tsconfig.json` `paths`, `NodeNext` `.js`->`.ts` imports, and barrel re-exports; extracts exhaustive public + internal/private AST symbols (`function`, `method`, `constructor`, `class`, `interface`, `type`, `enum`, `namespace`, `property`, `variable`, `constant`, object helpers, `params`, `return_type`, `async`, `generator`, `throws`, `branches`, `calls`, `refs`, `env_keys`, docstrings).
   * Supports **dynamic taxonomy configuration** (`--config` or auto-discovered `fact-taxonomy.json` / `.fact-index/taxonomy.json`) with **Scoped 5** default `fact_categories` (`interface`, `flow`, `config`, `operations`, `data`) and **8** strict default `entity_tags` (`config`, `data`, `domain`, `interface`, `operations`, `security`, `state`, `utility`) applied across files, symbols, and facts.
   * Enforces 100% file and symbol `summary` + AST-backed `details` + `tags`, plus evidence-driven `require_coverage` gates (`env_keys`, `scripts`, `schema_files`) via `todo` and `validate --strict`.
2. **`fact-index-update`** ([skills/fact-index-update/SKILL.md](./skills/fact-index-update/SKILL.md)) — **Incremental PR & Cross-Repo Update Skill**:
   * Synchronizes an existing `ai-docs/fact_index.json` (`sync` + optional `link`), preserves `summary`, `details`, and `tags`, automatically shifts line numbers on unchanged symbols via `hash`, migrates renamed files (including embedded `file:`/`sym:` IDs in `details` and `fact.data`), detects taxonomy config diffs, deterministically cascades `stale: true` across AST `calls`/`refs`, `fact.data` chains, and cross-repo `target_hash` links, orders `todo` topologically by `dependency_depth`, and enforces surgical `patch` updates + AST-backed `validate --strict`.
3. **`doc-contract`** ([skills/doc-contract/SKILL.md](./skills/doc-contract/SKILL.md)) — **Portable Document Contract Authoring Skill**:
   * Initializes, customizes, lints, and previews ID-free **`*.contract.json`** specifications (`v0.1` for `fact_index.json` `v0.3`) with 5 built-in presets (`architecture`, `api-reference`, `runbook`, `onboarding`, `data-dictionary`), defaulting contracts to `ai-docs/contracts/`, generated doc targets to `ai-docs/generated/`, and provenance to `lockfile_only`.
   * Enforces zero-ID / zero-path portability and `--source-index` repo-leak detection (`lint`), plus Level 1 selector, `linkable_only`, graph `expand`, `repeat_by`, and `taxonomy` compatibility dry-runs (`preview`) with zero external npm dependencies.
4. **`doc-generate`** ([skills/doc-generate/SKILL.md](./skills/doc-generate/SKILL.md)) — **Document Generation & Incremental Update Skill**:
   * Generates and incrementally updates Markdown documents from `*.contract.json` (`v0.1`) and `ai-docs/fact_index.json` (`v0.3`) into `ai-docs/generated/` with zero external npm dependencies (`prepare` -> `todo` -> `patch` -> `assemble` -> `validate --strict`, plus read-only `status`).
   * Renders all 7 deterministic templates (`table`, `list`, `signature_index`, `scripts_table`, `dependencies_table`, `env_table`, `linked_repo_table`), caches unchanged synthesized sections by `section_hash` + `input_hash` in `ai-docs/.doc-contracts/<id>.lock.json`, enforces Level 2 `focus` bindings and `format` gates (`max_words`, `required_table_columns`, `required_mermaid`, `lockfile_only` ID hygiene), preserves `<!-- doc-contract:manual:start -->` blocks, and supports `lockfile_only`, `footnote`, and `inline` provenance.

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
├── fact-index-update/                # Drop-in folder for .github/skills/fact-index-update
│   ├── SKILL.md
│   ├── package.json
│   ├── references/
│   │   ├── fact_index.schema.json
│   │   ├── taxonomy.schema.json
│   │   └── update-and-cascade.md
│   └── scripts/
│       ├── fact-cli.mjs
│       └── lib/*.mjs
└── doc-contract/                     # Drop-in folder for .github/skills/doc-contract
    ├── SKILL.md
    ├── package.json
    ├── presets/*.contract.json       # architecture, api-reference, runbook, onboarding, data-dictionary
    ├── references/
    │   ├── doc_contract.schema.json
    │   └── contract-spec.md
    └── scripts/
        ├── contract-cli.mjs
        └── lib/*.mjs
└── doc-generate/                     # Drop-in folder for .github/skills/doc-generate
    ├── SKILL.md
    ├── package.json
    ├── references/
    │   ├── doc_lock.schema.json
    │   └── generation-and-lockfile.md
    └── scripts/
        ├── doc-cli.mjs
        └── lib/*.mjs

tests/
├── fact-cli.test.mjs                 # Automated end-to-end test suite for code-to-json & fact-index-update
├── contract-cli.test.mjs             # Automated test suite for doc-contract CLI, linter, presets & preview
└── doc-cli.test.mjs                  # Automated test suite for doc-generate CLI, templates, lockfile, focus & manual blocks
```

## Running Tests

```bash
npm install
npm test
```
