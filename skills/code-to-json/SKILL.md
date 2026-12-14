---
name: code-to-json
description: >-
  Bootstrap a repository from scratch into a new fact_index.json single source
  of truth containing exhaustive public and internal/private AST symbols (JS,
  TS, TSX), taxonomy-driven file/symbol tags, source-anchored codebase facts with
  concrete code values, and cross-repo interface links. Use when a repository does
  not yet have fact_index.json or when explicitly asked to generate a fresh
  fact_index.json from scratch. Do not use for incremental PR or commit updates
  on an existing fact_index.json (use fact-index-update instead).
---

# Code-to-JSON (Exhaustive Repository Bootstrap)

Explore an unindexed repository and generate its initial **`fact_index.json`** (`v0.3`) — an exhaustive, code-grounded single source of truth covering **every file, every public and internal/private symbol, dynamic taxonomy tags, and concrete cross-cutting facts** across the codebase.

> **Scope Guardrail:** If `<repo_root>/fact_index.json` **already exists** and the user wants to update it after code or PR changes, **stop and use the `fact-index-update` skill instead**. Running `scan` over an existing index overwrites prior summaries, tags, and manual cross-repo links.

Read reference specs as needed:
* Schema, ID grammar, and dynamic taxonomy rules: [schema-and-ids.md](./references/schema-and-ids.md)
* Formal Index JSON Schema: [fact_index.schema.json](./references/fact_index.schema.json)
* Formal Taxonomy Config Schema: [taxonomy.schema.json](./references/taxonomy.schema.json)

---

## Non-Negotiable Completeness & Grounding Rules

1. **Follow `todo.taxonomy` dynamically.** `scan` loads `--config <file>` (or auto-discovers `<repo_root>/fact-taxonomy.json` or `.fact-index/taxonomy.json`, falling back to the built-in **Scoped 5** `fact_categories` + **8** `entity_tags`) and embeds the resolved taxonomy into `fact_index.json`. `todo` returns the active `taxonomy.fact_categories` (descriptions, `required_data`, `require_coverage`) and `taxonomy.entity_tags` (`mode`, `required_on_files`, `required_on_symbols`, `values`).
2. **Never skim or stop at high-level repo summaries.** You **must** process **every file batch** until `todo.progress.complete === true` and `validate --strict` passes with zero errors:
   * **100% of code & config files** have `summary`, structured `details`, and valid `tags` (`file_tags`, when `required_on_files` is true).
   * **100% of public AND internal/private symbols** — across every kind (`function`, `method`, `constructor`, `class`, `interface`, `type`, `enum`, `namespace`, `property`, `variable`, `constant`), with **no primitive-value exemption** — have `summary`, structured `details`, and valid `tags` (`symbol_tags`, when `required_on_symbols` is true) regardless of whether a `docstring` exists.
   * **100% of evidence-driven `require_coverage` gates pass**:
     * `env_keys` -> every AST `process.env.*` key covered by a `config` (or configured `env_keys`) fact's `data.keys[]` and documented in referencing symbol `details`.
     * `scripts` -> every `package.json` `scripts` entry covered by an `operations` (or configured `scripts`) fact's `data.commands`.
     * `schema_files` -> every `.sql`, `.prisma`, `.graphql`/`.gql`, `.proto`, and `*.schema.json` file cited by a `data` (or configured `schema_files`) fact.
3. **Avoid duplicating symbol details into facts.** Per-file roles live in `files[].details` and per-symbol types/invariants/fields live in `symbols[].details`. Unless the active taxonomy adds custom categories, focus `facts[]` on cross-cutting truths matching `todo.taxonomy.fact_categories`:
   * **`interface`**: Every inbound/outbound endpoint, route, handler, RPC method, queue/event producer or consumer, CLI command, exported SDK contract, or custom infra construct.
   * **`flow`**: Every multi-step request, job, callback, or build/runtime pipeline.
   * **`config`**: Every `process.env.*` key, config file key, or runtime setting.
   * **`operations`**: Every runnable npm/CLI script, build/test/lint/deploy/CI command, Dockerfile, or Makefile.
   * **`data`**: Persistent DB tables and non-JS/external schemas (`.sql`, `.prisma`, `.graphql`, `.proto`, `*.schema.json`, DynamoDB/Redis schemas) — do not duplicate TS interfaces/types already detailed in `symbols[]`.
4. **Never hand-edit `fact_index.json` directly.** Always mutate via [fact-cli.mjs](./scripts/fact-cli.mjs) (`scan`, `patch`, `link`).
5. **Concrete code values in `fact.data` are mandatory.** Populate `data` with verbatim literals, identifiers, env var names, field names, commands, and `sym:`/`file:`/`fact:` IDs matching the category's `required_data` spec in `todo.taxonomy.fact_categories`.

---

## Required `file_details` & `symbol_details` Shapes (AST-Backed Strict Validation)

* **`file_details` (`file:<path>`)**:
  * Required: `role` (non-empty `string`), `responsibilities` (non-empty `string[]`).
  * Optional: `side_effects` (`string[]`), `internal_flow` (non-empty `string`), `notes` (`string[]`).
* **`symbol_details` (`sym:...`)** — allowed keys: `purpose`, `behavior`, `inputs`, `outputs`, `side_effects`, `errors`, `edge_cases`, `fields`, `state`, `invariants`:
  * **Callable (`function`, `method`, `constructor`)**: `behavior` (`string[]`, `>= 2` items when `line_count >= 15` or `branches >= 2`), `inputs` (`{ [paramName]: description }` covering every AST `params[].name`), `outputs` (required for `function`/`method`), `side_effects` (`string[]`), `errors` (`string[]`, non-empty when AST `throws.length > 0`).
  * **Type-like (`interface`, `type`, `enum`)**: `purpose` (`string`) AND non-empty `fields` (`object`) or non-empty `invariants` (`string[]`).
  * **`class`**: `purpose` (`string`) AND `state` (`string[]`).
  * **`constant`, `variable`, `property`, `namespace`**: `purpose` (`string`).
  * **Symbol `env_keys` coverage**: Every key in AST `sym.env_keys` must appear inside `sym.details`.

---

## Bootstrap Workflow

### Step 1: Verify CLI & Dependencies
Resolve `<skill_dir>` to the directory containing this `SKILL.md` and check the CLI:

```bash
node <skill_dir>/scripts/fact-cli.mjs --help
```

Only if Node reports `Cannot find package 'web-tree-sitter'`, install this skill's `package.json` dependencies once:

```bash
npm install --prefix <skill_dir>
```

### Step 2: Run Deterministic AST & File Scan (with Optional `--config`)
Generate the initial `fact_index.json` (auto-discovers `<repo_root>/fact-taxonomy.json` or `.fact-index/taxonomy.json` if `--config` is omitted, or uses built-in Scoped 5 + 8-tag defaults):

```bash
node <skill_dir>/scripts/fact-cli.mjs scan --repo <repo_root> --out <repo_root>/fact_index.json [--config <taxonomy.json>]
```

### Step 3: Loop Over Directory Batches Until `progress.complete === true`
Inspect the next work batch and active `taxonomy` definitions:

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json --limit 15 --max-lines 1500
```

> **Scaling to Large Repos (50–500+ files):** Partition top-level source directories (`todo --dir src/moduleA`, `todo --dir src/moduleB`, ...) across parallel read-only subagents, returning `{ file_summaries, file_details, file_tags, symbol_summaries, symbol_details, symbol_tags, facts }`, then apply sequentially via `patch`.

For **every batch**, read the full source of each file in `files_by_directory` and apply a patch covering `file_summaries`, `file_details`, `file_tags`, `symbol_summaries`, `symbol_details`, `symbol_tags`, and `facts[]`:

```bash
node <skill_dir>/scripts/fact-cli.mjs patch --index <repo_root>/fact_index.json --input - <<'EOF'
{
  "file_summaries": {
    "file:src/orders/create.ts": "Validates incoming OrderInput payloads and persists orders."
  },
  "file_details": {
    "file:src/orders/create.ts": {
      "role": "Order creation service module",
      "responsibilities": [
        "Defines OrderInput payload contract",
        "Normalizes line items and clamps item quantities",
        "Persists validated orders via OrderStore"
      ],
      "side_effects": ["Writes order records to OrderStore"],
      "internal_flow": "createOrder normalizes items with normalizeItems, validates customerId/stock, and inserts an order record."
    }
  },
  "file_tags": {
    "file:src/orders/create.ts": ["domain", "interface"]
  },
  "symbol_summaries": {
    "sym:src/orders/create.ts#OrderInput:interface": "Input payload contract for creating an order.",
    "sym:src/orders/create.ts#normalizeItems:function": "Internal helper that deduplicates line items and clamps quantities.",
    "sym:src/orders/create.ts#createOrder:function": "Validates stock and inserts a normalized order record."
  },
  "symbol_details": {
    "sym:src/orders/create.ts#OrderInput:interface": {
      "purpose": "Defines the required fields for createOrder payloads.",
      "fields": {
        "customerId": "Non-empty customer identifier string",
        "items": "Non-empty array of line items with sku and qty",
        "currency": "ISO currency code defaulting to 'USD' when omitted"
      },
      "invariants": ["items.length >= 1"]
    },
    "sym:src/orders/create.ts#normalizeItems:function": {
      "purpose": "Canonicalizes order line items before persistence.",
      "behavior": [
        "Merges duplicate SKUs by summing quantities",
        "Clamps each item qty to the range 1..99"
      ],
      "inputs": {
        "items": "Raw OrderInput.items array"
      },
      "outputs": "Deduplicated OrderItem[] sorted by sku",
      "side_effects": [],
      "errors": []
    },
    "sym:src/orders/create.ts#createOrder:function": {
      "purpose": "Creates and persists a validated order.",
      "behavior": [
        "Rejects empty customerId or empty items array",
        "Normalizes line items via normalizeItems and persists order via store.insert"
      ],
      "inputs": {
        "input": "OrderInput payload"
      },
      "outputs": "Promise resolving to { orderId: string }",
      "side_effects": ["Inserts order row into OrderStore"],
      "errors": ["Throws ValidationError when customerId or items are invalid"]
    }
  },
  "symbol_tags": {
    "sym:src/orders/create.ts#OrderInput:interface": ["data", "domain"],
    "sym:src/orders/create.ts#normalizeItems:function": ["domain", "utility"],
    "sym:src/orders/create.ts#createOrder:function": ["domain", "interface"]
  },
  "facts": [
    {
      "id": "fact:interface:provider-create-order",
      "category": "interface",
      "tags": ["interface", "domain"],
      "statement": "createOrder exposes order creation over OrderService.",
      "data": {
        "role": "provider",
        "channel": "OrderService",
        "identifiers": ["createOrder"],
        "inputs": ["customerId", "items", "currency"],
        "outputs": ["orderId"]
      },
      "sources": [
        { "file": "file:src/orders/create.ts", "symbol": "sym:src/orders/create.ts#createOrder:function", "lines": [22, 54] }
      ]
    }
  ]
}
EOF
```

### Step 4: Optional Initial Multi-Repo Link
If sibling repositories already have `fact_index.json` files available, link cross-repo package dependencies and `linkable` (`provider`/`consumer`) facts:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/fact_index.json <sibling_repo>/fact_index.json
```

### Step 5: Mandatory Strict Validation Gate
Run strict validation — **you are NOT done until this command exits `0` (`"ok": true`)**:

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict [--config <taxonomy.json>]
```
