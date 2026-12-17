# Design Document: `code-to-json` (v0.3 Bootstrap Skill)

* **Artifact**: `<repo_root>/ai-docs/fact_index.json` (`version: "0.3"`)
* **Config Artifact**: Optional `fact-taxonomy.json` / `.fact-index/taxonomy.json` (`version: "0.1"`)
* **CLI**: `fact-cli.mjs` (`scan`, `sync`, `status`, `plan`, `todo`, `patch`, `validate`, `link`, `query`)
* **Runtime**: Node.js `>=20`, `web-tree-sitter`, `tree-sitter-wasms`

---

## 1. Purpose & Bootstrap Workflow

`code-to-json` v0.3 builds an exhaustive hybrid index combining deterministic AST/file extraction with strictly validated LLM semantic annotations:

```mermaid
flowchart LR
  S1["Step 1: scan\n(AST parse, hashes,\nbarrel auto-enrich,\nembed taxonomy)"] --> S2["Step 2: plan\n(recommended_shards,\ntier counts, repo_wide_gaps)"]
  S2 --> S3["Step 3: todo -> patch --partial\n(single loop or N parallel shards\nmerged via --input-dir)"]
  S3 --> S4["Step 4: link (optional)\n(resolve sibling repo\npackages & linkable facts)"]
  S4 --> S5["Step 5: validate --strict\n(schema, taxonomy, AST details,\ncoverage gates, 0 stale)"]
```

---

## 2. Complete Schema Specification (`fact_index.json` v0.3)

All objects enforce `additionalProperties: false` except `facts[].data`.

### 2.1 Canonical ID Grammar

| Entity | Format | Examples |
| :--- | :--- | :--- |
| **Repo** | `<org>/<repo>` (from git remote) or `<dir-name>` | `acme/order-service` |
| **File** | `file:<posix-rel-path>` | `file:src/orders/create.ts` |
| **Symbol** | `sym:<posix-rel-path>#<qualified_name>:<kind>[@<n>]` | `sym:src/store.ts#OrderStore.save:method` |
| **Fact** | `fact:<category>:<kebab-slug>` | `fact:interface:provider-create-order` |

### 2.2 Top-Level, `snapshot`, `taxonomy`, and `repo`

```jsonc
{
  "$schema": "string (optional)",
  "version": "0.3",                       // required, const
  "snapshot": {
    "commit": "string | null",            // git HEAD SHA
    "dirty": false,                       // git working tree dirty flag
    "generated_at": "2026-12-15T01:00:00.000Z"
  },
  "taxonomy": {                           // embedded resolved taxonomy snapshot
    "version": "0.1",
    "source": "defaults",                 // "defaults" or relative config path
    "hash": "<64-char hex sha256>",
    "fact_categories": {
      "<kebab-category>": {
        "description": "string",
        "required_data": { "<key>": "<type-spec>" }, // e.g. "enum:provider|consumer", "string[]", "object|array"
        "optional_data": ["string"],
        "linkable": true,
        "require_coverage": ["env_keys" | "scripts" | "schema_files"]
      }
    },
    "entity_tags": {
      "required_on_files": true,
      "required_on_symbols": true,
      "mode": "strict",                   // "strict" | "open"
      "values": { "<kebab-tag>": "description" }
    }
  },
  "repo": {
    "id": "acme/order-service",
    "name": "order-service",
    "languages": ["typescript", "json", "sql"],
    "packages": [
      { "ecosystem": "npm", "name": "@acme/orders", "version": "1.0.0", "path": "." }
    ],
    "dependencies": [
      {
        "ecosystem": "npm",
        "name": "@acme/shared",
        "version": "^1.2.0",
        "scope": "runtime",               // "runtime" | "dev" | "peer" | "optional"
        "source": "package.json",
        "resolved_repo": "acme/shared"    // string | null (populated by `fact-cli link`)
      }
    ],
    "scripts": { "build": "tsc", "test": "node --test" }
  },
  "files": [ ... ],
  "symbols": [ ... ],
  "facts": [ ... ]
}
```

### 2.3 `files[]` Annotated Schema

```jsonc
{
  "id": "file:src/orders/create.ts",      // required, ^file:.+
  "path": "src/orders/create.ts",         // required
  "sha256": "<64-char hex>",              // required
  "language": "typescript",               // javascript, typescript, json, yaml, sql, prisma, graphql, protobuf, etc., or other
  "lines": 54,                            // integer >= 0
  "imports": [
    {
      "source": "./store.js",
      "specifiers": ["OrderStore"],
      "resolved_file": "file:src/orders/store.ts" // string | null
    }
  ],
  "exports": ["OrderInput", "createOrder"],
  "env_keys": ["ORDER_DEFAULT_CURRENCY"], // AST-extracted process.env.* reads
  "tags": ["domain", "interface"],        // ^[a-z][a-z0-9-]*$ (validated against taxonomy.entity_tags)
  "summary": "Validates incoming OrderInput payloads and persists orders.", // string | null
  "details": {                            // required for all languages except "markdown" and "other"
    "role": "Order creation service module",          // required non-empty string
    "responsibilities": [                             // required non-empty string[]
      "Defines OrderInput payload contract",
      "Persists validated orders via OrderStore"
    ],
    "side_effects": ["Writes order records to OrderStore"], // optional string[]
    "internal_flow": "createOrder normalizes items and persists via store.insert.", // optional string
    "notes": ["Uses ORDER_DEFAULT_CURRENCY fallback"] // optional string[]
  },
  "stale": false
}
```

### 2.4 `symbols[]` Annotated Schema

```jsonc
{
  "id": "sym:src/orders/create.ts#createOrder:function",
  "file": "file:src/orders/create.ts",
  "name": "createOrder",
  "qualified_name": "createOrder",
  "kind": "function",                     // function | method | constructor | class | constant | variable | property | interface | type | enum | namespace
  "exported": true,
  "lines": [22, 54],                      // [startLine, endLine] (1-indexed)
  "hash": "<64-char hex>",                // CRLF-normalized trimmed span SHA-256 (shift-tolerant)
  "signature": "export async function createOrder(input: OrderInput): Promise<{ orderId: string }>",
  "params": [
    { "name": "input", "type": "OrderInput", "default": null, "optional": false, "rest": false }
  ],
  "return_type": "Promise<{ orderId: string }>", // string | null
  "async": true,
  "generator": false,
  "value": null,                          // string | number | boolean | null (primitive literal for constants)
  "docstring": "Validates and persists an order.", // verbatim leading JSDoc/comment or null
  "calls": ["sym:src/orders/create.ts#normalizeItems:function", "store.insert"],
  "refs": ["sym:src/orders/create.ts#OrderInput:interface"],
  "throws": ["new ValidationError('Invalid order')"],
  "env_keys": ["ORDER_DEFAULT_CURRENCY"],
  "branches": 3,                          // AST count of if / switch_case / ternary / catch
  "tags": ["domain", "interface"],
  "summary": "Validates stock and inserts a normalized order record.",
  "details": {                            // null or object; keys enforced per-kind & per-tier
    "purpose": "Creates and persists a validated order.",
    "behavior": [
      "Rejects empty customerId or empty items array",
      "Normalizes items via normalizeItems and persists via store.insert"
    ],
    "inputs": { "input": "OrderInput payload" },
    "outputs": "Promise resolving to { orderId: string }",
    "side_effects": ["Inserts order row into OrderStore"],
    "errors": ["Throws ValidationError when customerId or items are invalid"],
    "edge_cases": ["Defaults currency from ORDER_DEFAULT_CURRENCY when omitted"],
    "fields": { /* for interface/type/enum */ },
    "state": [ /* for class */ ],
    "invariants": [ /* optional constraints */ ]
  },
  "stale": false
}
```

### 2.5 `facts[]` Annotated Schema

```jsonc
{
  "id": "fact:interface:provider-create-order", // ^fact:[a-z][a-z0-9-]*:[a-z0-9]+(-[a-z0-9]+)*$
  "category": "interface",                // must exist in taxonomy.fact_categories
  "tags": ["interface", "domain"],
  "statement": "createOrder exposes order creation over OrderService.",
  "data": {                               // minProperties: 1; validated against category.required_data
    "role": "provider",
    "channel": "OrderService",
    "identifiers": ["createOrder"],
    "inputs": ["customerId", "items", "currency"],
    "outputs": ["orderId"]
  },
  "links": [
    {
      "repo": "acme/checkout-web",
      "target_id": "fact:interface:consumer-create-order",
      "relation": "consumed_by",
      "origin": "linked",                 // "linked" (auto by fact-cli link) | "manual" (preserved across link)
      "target_hash": "<64-char hex | null>"
    }
  ],
  "sources": [                            // minItems: 1; file & lines bounds verified by validate
    {
      "file": "file:src/orders/create.ts",
      "symbol": "sym:src/orders/create.ts#createOrder:function", // string | null
      "lines": [22, 54]
    }
  ],
  "stale": false,
  "stale_reason": null                    // string | null
}
```

---

## 3. Dynamic Taxonomy (`fact-taxonomy.json`) & Built-In Scoped 5 Defaults

### 3.1 Resolution Precedence
1. Explicit `--config <file>`
2. Auto-discovered `<repo_root>/fact-taxonomy.json` or `<repo_root>/.fact-index/taxonomy.json`
3. Existing `index.taxonomy` (during `sync`)
4. Built-in **Scoped 5** `fact_categories` + **8** strict `entity_tags`

### 3.2 Built-In Scoped 5 Categories

| Category | Required `data` Keys & Type Specs | Optional `data` Keys | `linkable` | `require_coverage` | Scope Boundary |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `interface` | `role`: `enum` (`"provider"` or `"consumer"`), `channel`: `string`, `identifiers`: `string[]` | `inputs`, `outputs`, `callback_identifiers`, `values` | `true` | `[]` | External boundaries (HTTP/RPC routes, CLI commands, queues/topics, SDK APIs, infra constructs) |
| `flow` | `trigger`: `string`, `steps`: `string[]` | `outputs`, `values` | `false` | `[]` | Multi-step execution pipelines referencing concrete `sym:`/`fact:` IDs |
| `config` | `keys`: `string[]` | `defaults`, `required`, `values` | `false` | `["env_keys"]` | Runtime `process.env.*` variables and config keys with literal defaults |
| `operations` | `commands`: `object` or `string[]` | `files`, `values` | `false` | `["scripts"]` | Runnable npm/CLI scripts, build/test/deploy/CI workflows, Dockerfiles, Makefiles |
| `data` | `name`: `string`, `fields`: `object` or `array` | `format`, `values` | `false` | `["schema_files"]` | Persistent stores & non-JS schemas (`.sql`, `.prisma`, `.graphql`, `.proto`, `*.schema.json`); TS types stay in `symbols[]` |

**Default `entity_tags`** (`mode: "strict"`, `required_on_files: true`, `required_on_symbols: true`):
`config`, `data`, `domain`, `interface`, `operations`, `security`, `state`, `utility`.

### 3.3 Custom `fact-taxonomy.json` Shape (`taxonomy.schema.json`)

```jsonc
{
  "version": "0.1",
  "extends_defaults": true,               // default true: merges over Scoped 5 + 8 tags
  "fact_categories": {
    "data": null,                         // disables default "data" category
    "compliance": {
      "description": "PII retention and audit logging policies.",
      "required_data": {
        "controls": "string[]",           // enum:a|b or union of string|string[]|array|object|boolean|number
        "retention_days": "number"
      },
      "optional_data": ["owner", "values"],
      "linkable": false,
      "require_coverage": []              // subset of ["env_keys", "scripts", "schema_files"]
    }
  },
  "entity_tags": {
    "extends_defaults": true,
    "mode": "strict",                     // "strict" | "open"
    "required_on_files": true,
    "required_on_symbols": true,
    "values": {
      "compliance": "PII handling, audit trails, or regulatory rules"
    }
  }
}
```

---

## 4. 3-Tier Symbol Completeness & AST-Backed Validation Gates

Every AST symbol is extracted into `symbols[]`, while semantic enrichment follows 3 tiers (`getSymbolEnrichmentTier`):

| Tier | Which Symbols Qualify | Required in `todo` & `validate --strict` |
| :--- | :--- | :--- |
| **`full`** | Exported `function`/`method`/`constructor`; any callable with `throws.length > 0` or `env_keys.length > 0`; all `class`/`interface`/`type`/`enum`; any `constant`/`variable`/`property`/`namespace` with `env_keys.length > 0` or exported non-primitive (`value === null`) | `summary` + `tags` + AST-validated `details` |
| **`summary`** | Unexported top-level/class callables without `throws` or `env_keys`; exported primitive constants/variables/properties (`value !== null`) | `summary` + `tags` (`details` optional, validated if supplied) |
| **`ast_only`** | Nested closures inside functions/methods; unexported `constant`/`variable`/`property`/`namespace` without `env_keys` | Omitted from `todo`; passes strict validation with `summary: null, details: null, tags: []` |

### Per-Kind AST-Backed `details` Rules (`validateSymbolDetails`)
* **`function` / `method` / `constructor`**:
  * `behavior` (`string[]`, non-empty; **must have `>= 2` items** if `lineCount >= 15` or AST `branches >= 2`).
  * `inputs` (required plain object when AST `params.length > 0`; must map **every** AST `params[].name` to a non-empty string).
  * `outputs` (required non-empty string for `function`/`method`).
  * `side_effects` (`string[]`; `[]` if pure).
  * `errors` (`string[]`; **must be non-empty** if AST `throws.length > 0`).
* **`interface` / `type` / `enum`**: `purpose` (string) + at least one non-empty `fields` object or `invariants` `string[]`.
* **`class`**: `purpose` (string) + `state` (`string[]`; `[]` if stateless).
* **`constant` / `variable` / `property` / `namespace`**: `purpose` (string).
* **Universal `env_keys` rule**: Every key in AST `sym.env_keys` must appear inside the serialized `sym.details`.

---

## 5. Performance Optimizations & Sharding (`plan`, `todo`, `patch`)

* **Scope filtering**: Excludes tests/specs/mocks/fixtures/snapshots/stories/minified assets unless `--include-tests` is passed.
* **Pure barrel auto-enrichment**: Re-export-only files (`rawSymbols.length === 0 && exports.length > 0 && env_keys.length === 0 && resolvedImports.length > 0`) are deterministically populated during `scan` with `summary`, `details`, and `tags: ["interface"]`.
* **Balanced sharding (`plan` + `todo --shard <k>/<N>`)**: Partitions files across `N` balanced shards by line + symbol weight (splitting monolithic directories like `src/`), supports `--no-taxonomy` to avoid repeating taxonomy JSON on every call, and supports `--offset` / `--all` / `--max-lines`.
* **Compact `patch --partial --dry-run --input-dir`**:
  ```jsonc
  {
    "files": { "file:src/a.ts": { "summary": "...", "tags": ["domain"], "details": { ... } } },
    "symbols": { "sym:src/a.ts#fn:function": { "summary": "...", "tags": ["domain"], "details": { ... } } },
    "facts": [ { "id": "fact:config:env-port", "category": "config", "tags": ["config"], "statement": "...", "data": { "keys": ["PORT"] }, "sources": [...] } ]
  }
  ```
  `--partial` commits every valid entry while reporting errors for failed items so agents only retry failed entries.

---

## 6. Known Limitations in v0.3

1. **Enrichment weight**: Bootstrapping large codebases requires extensive LLM enrichment before `validate --strict` passes (driving the `v0.4` split into pure AST graph + separate enrichment).
2. **Untyped relationship arrays**: `calls[]` and `refs[]` collapse inheritance, instantiation, decorators, and type annotations into untyped string arrays without call-site line numbers.
3. **JS/TS/TSX-only AST**: Non-JS/TS files are indexed with empty `imports`/`exports`/`symbols`.
4. **`package.json` exclusion bug**: `IGNORED_FILES` in `repo-scan.mjs` contains `'package.json'`, filtering it out before `extractPackageJsonMetadata()` runs and leaving `repo.packages`, `repo.dependencies`, and `repo.scripts` empty during `scan`.
