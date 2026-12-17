# Design Document: `code-to-json` (v0.3 Bootstrap Skill)

* **Schema Version**: `fact_index.json` (`version: "0.3"`), `fact-taxonomy.json` (`version: "0.1"`)
* **CLI**: `fact-cli.mjs` (`scan`, `plan`, `todo`, `patch`, `link`, `validate`, `status`, `query`)
* **Runtime**: Node.js `>=20`, `web-tree-sitter`, `tree-sitter-wasms`

---

## 1. Purpose & Responsibilities

`code-to-json` v0.3 bootstraps an unindexed repository into a single canonical `<repo_root>/ai-docs/fact_index.json` that combines:
1. **Deterministic repository & AST metadata** (`snapshot`, `repo`, `files[]`, `symbols[]`).
2. **Dynamic, config-driven taxonomy rules** (`taxonomy`) embedded directly into the index.
3. **Agent-authored semantic enrichment** (`files[].summary/details/tags`, `symbols[].summary/details/tags`, and source-anchored `facts[]`), strictly verified against AST ground truth.

---

## 2. Canonical Data Model (`fact_index.json` v0.3)

### 2.1 Top-Level Sections

1. **`version`**: `"0.3"`.
2. **`snapshot`**: `{ commit, dirty, generated_at }`.
3. **`taxonomy`**: Resolved snapshot (`version`, `source`, `hash`, `fact_categories`, `entity_tags`) embedded at `scan` time so every downstream command enforces the exact same contract.
4. **`repo`**: `{ id, name, languages[], packages[], dependencies[], scripts }`. `dependencies[].resolved_repo` is populated by `fact-cli link`.
5. **`files[]`** (sorted by `id`):
   * Deterministic: `id` (`file:<posix-path>`), `path`, `sha256`, `language`, `lines`, `imports[]` (`{ source, specifiers, resolved_file }`), `exports[]`, `env_keys[]`.
   * Semantic: `tags[]`, `summary`, `details` (`{ role, responsibilities[], side_effects?, internal_flow?, notes? }`), `stale`.
6. **`symbols[]`** (sorted by `id`):
   * Deterministic: `id` (`sym:<path>#<qualified_name>:<kind>[@<n>]`), `file`, `name`, `qualified_name`, `kind` (`function | method | constructor | class | constant | variable | property | interface | type | enum | namespace`), `exported`, `lines: [start, end]`, `hash` (whitespace-normalized span SHA-256), `signature`, `params[]` (`{ name, type, default, optional, rest }`), `return_type`, `async`, `generator`, `value` (primitive literal), `docstring`, `calls[]`, `refs[]`, `throws[]`, `env_keys[]`, `branches`.
   * Semantic: `tags[]`, `summary`, `details` (`purpose`, `behavior`, `inputs`, `outputs`, `side_effects`, `errors`, `edge_cases`, `fields`, `state`, `invariants`), `stale`.
7. **`facts[]`** (sorted by `id`):
   * `id` (`fact:<category>:<kebab-slug>`), `category`, `tags[]`, `statement`, `data` (non-empty object validated against `taxonomy.fact_categories[category].required_data`), `links[]` (`{ repo, target_id, relation, origin: "linked" | "manual", target_hash }`), `sources[]` (`{ file, symbol, lines }`), `stale`, `stale_reason`.

---

## 3. Key Design Mechanisms

### 3.1 Scope Filtering & Pure Barrel Auto-Enrichment
* **Default exclusions**: Skips lockfiles, `docs/`, `ai-docs/`, `.github/`, skill folders, generated/minified assets (`*.min.*`, `*.map`, `*.snap`), and tests/mocks/fixtures/stories unless `--include-tests` is passed.
* **Barrel auto-enrichment**: Pure re-export modules (`rawSymbols.length === 0 && exports.length > 0 && env_keys.length === 0 && resolvedImports.length > 0`) receive deterministic `summary`, `details`, and `tags: ["interface"]` during `scan`, keeping them out of `todo`.

### 3.2 Dynamic Taxonomy & Default "Scoped 5"
Resolution precedence: `--config <file>` → `<repo>/fact-taxonomy.json` → `<repo>/.fact-index/taxonomy.json` → existing `index.taxonomy` (on `sync`) → built-in defaults (`extends_defaults: true` allows adding/disabling categories or tags).

| Default Category | Required `data` Keys | `linkable` | `require_coverage` | Purpose |
| :--- | :--- | :---: | :--- | :--- |
| `interface` | `role` (`enum:provider\|consumer`), `channel` (`string`), `identifiers` (`string[]`) | `true` | `[]` | External boundaries (HTTP, RPC, CLI, queues, SDK APIs, infra constructs) |
| `flow` | `trigger` (`string`), `steps` (`string[]`) | `false` | `[]` | Multi-step execution pipelines referencing `sym:`/`fact:` IDs |
| `config` | `keys` (`string[]`) | `false` | `["env_keys"]` | Runtime env vars and config keys + defaults |
| `operations` | `commands` (`object\|string[]`) | `false` | `["scripts"]` | Runnable scripts, build/test/deploy/CI commands |
| `data` | `name` (`string`), `fields` (`object\|array`) | `false` | `["schema_files"]` | Persistent stores & non-JS schemas (`.sql`, `.prisma`, `.graphql`, `.proto`, `*.schema.json`) |

Default strict `entity_tags` (8): `config`, `data`, `domain`, `interface`, `operations`, `security`, `state`, `utility`.

### 3.3 3-Tier Symbol Completeness & AST-Backed Strict Validation
Every AST symbol is extracted into `symbols[]` so call/ref graphs and staleness cascades remain complete, while semantic enrichment requirements split into 3 tiers:

1. **`full`** (`summary` + `tags` + validated `details` required):
   * Exported callables (`function`/`method`/`constructor`), or any callable with `throws` or `env_keys`.
   * All `class`, `interface`, `type`, `enum`.
   * Exported non-primitive constants/variables/properties/namespaces (`value === null`) and any symbol accessing `env_keys`.
2. **`summary`** (`summary` + `tags` required; `details` optional):
   * Unexported top-level/class callables without `throws`/`env_keys`.
   * Exported primitive constants/variables/properties (`value !== null`).
3. **`ast_only`** (omitted from `todo`; passes `validate --strict` with `summary: null, details: null, tags: []`):
   * Nested closures inside functions/methods.
   * Unexported constants/variables/properties/namespaces without `env_keys`.

**AST-backed `details` validation** enforces per-kind truth checks:
* Callables: `behavior` (`>= 2` items when `lines >= 15` or `branches >= 2`), `inputs` covering every AST `params[].name`, `outputs` (functions/methods), `side_effects`, `errors` (non-empty when AST `throws` is non-empty).
* Types (`interface`/`type`/`enum`): `purpose` + non-empty `fields` or `invariants`.
* Classes: `purpose` + `state`.
* Constants/variables/properties/namespaces: `purpose`.
* All kinds: every AST `env_keys` entry must be mentioned inside `details`.

### 3.4 Balanced Sharding & Compact Partial Patching
* **`plan`** calculates balanced work shards by line/symbol weight (splitting monolithic directories like `src/`) and surfaces `repo_wide_gaps` (`uncovered_env_keys`, `uncovered_scripts`, `uncovered_schema_files`).
* **`todo --shard <k>/<N> --all --no-taxonomy`** lets parallel subagents process disjoint file slices without duplicating taxonomy payloads.
* **`patch --partial --input-dir <dir>`** merges shard patches in sorted order, committing valid items while returning targeted errors for retry. `--dry-run` validates shard payloads before handoff.

---

## 4. Known Limitations in v0.3

1. **High enrichment overhead**: Full bootstrap requires LLM passes across every code file and non-`ast_only` symbol before `validate --strict` passes (motivating the `v0.4` split into a pure deterministic AST graph + separate enrichment file).
2. **JS/TS/TSX-only AST**: Other detected languages are stored as file-level entries with empty `imports`/`exports`/`symbols`.
3. **Untyped relationship arrays**: `calls[]` and `refs[]` flatten inheritance, instantiation, decorators, and type annotations into string arrays without line numbers.
4. **`package.json` exclusion bug**: `repo-scan.mjs` includes `'package.json'` in `IGNORED_FILES`, filtering it out before `extractPackageJsonMetadata()` runs—leaving `repo.packages`, `repo.dependencies`, and `repo.scripts` empty during `scan`.
