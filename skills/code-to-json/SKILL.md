---
name: code-to-json
description: >-
  Bootstrap a repository from scratch into a new fact_index.json single source
  of truth containing exhaustive public and internal/private AST symbols (JS,
  TS, TSX), source-anchored codebase facts with concrete code values across
  every module, and cross-repo interface links. Use when a repository does not
  yet have fact_index.json or when explicitly asked to generate a fresh
  fact_index.json from scratch. Do not use for incremental PR or commit updates
  on an existing fact_index.json (use fact-index-update instead).
---

# Code-to-JSON (Exhaustive Repository Bootstrap)

Explore an unindexed repository and generate its initial **`fact_index.json`** — an exhaustive, code-grounded single source of truth covering **every file, every public and internal/private symbol, and every concrete architectural, interface, data, flow, config, operational, and constraint fact** across the codebase.

> **Scope Guardrail:** If `<repo_root>/fact_index.json` **already exists** and the user wants to update it after code or PR changes, **stop and use the `fact-index-update` skill instead**. Running `scan` over an existing index overwrites prior summaries and manual cross-repo links.

Read reference specs as needed:
* Schema, ID grammar, and required concrete `data` shapes: [schema-and-ids.md](./references/schema-and-ids.md)
* Formal JSON Schema: [fact_index.schema.json](./references/fact_index.schema.json)

---

## Non-Negotiable Completeness & Grounding Rules

1. **Never skim or stop at high-level repo summaries.** You **must** process **every directory and file batch** until `todo.progress.complete === true` and `validate --strict` passes with zero errors:
   * **100% of code & config files** have **BOTH** a concise `summary` (1–2 sentence overview) **AND** structured `details` (lossless supporting specification) (`unsummarized_files_remaining === 0` and `undetailed_files_remaining === 0`).
   * **100% of public AND internal/private symbols** — across every kind (`function`, `method`, `constructor`, `class`, `interface`, `type`, `enum`, `namespace`, `constant`, `variable`, `property`), including primitive constants, variables, and properties with **no primitive-value exemption** — have **BOTH** a concise `summary` **AND** structured `details` via `symbol_summaries` + `symbol_details` regardless of whether a `docstring` exists (`undocumented_symbols_remaining === 0` and `undetailed_symbols_remaining === 0`). Do not skip summarizing or detailing symbols that have docstrings, as comments may be inaccurate or outdated.
   * **100% of `process.env.*` keys** covered in `config` facts (`uncovered_env_keys_remaining.length === 0`) and documented inside any referencing symbol's `details`.
   * **100% of source directories/modules** covered with concrete, granular `facts[]` (`uncovered_directories_remaining.length === 0`).
2. **Detail Completeness Checklist (Lossless Spec Standard):** A file or symbol is **incomplete** if a reader would still need to open the source file to know any of:
   * inputs, parameter semantics, and default values;
   * branching logic and control-flow paths;
   * return shapes / outputs;
   * side effects (I/O, state mutations, network/DB writes, timers, process exits);
   * thrown errors or rejection conditions;
   * `process.env.*` keys read;
   * type/interface/enum fields and members;
   * class state;
   * invariants and edge cases.
3. **Extract granular per-component facts, not vague rollups.** Across each directory batch, record distinct `facts[]` for:
   * Every inbound or outbound endpoint, route, handler, RPC method, queue/SNS/event producer or consumer, CLI command, exported SDK contract, or custom CDK/infra construct -> **`interface`** fact.
   * Every domain entity, request/response DTO, TypeScript payload interface/type, DB table/schema, or state store -> **`data`** fact.
   * Every multi-step request, job, callback, or build/runtime pipeline -> **`flow`** fact.
   * Every `process.env.*` key, config file key, or runtime setting -> **`config`** fact.
   * Every validation rule, timeout/retry/size limit, auth check, idempotency rule, or code invariant -> **`constraint`** fact.
   * Every subsystem/directory responsibility and dependency boundary -> **`architecture`** fact.
   * Every runnable build/test/lint/deploy/synth command and CI workflow -> **`operations`** fact.
4. **Never hand-edit `fact_index.json` directly.** Always mutate via [fact-cli.mjs](./scripts/fact-cli.mjs) (`scan`, `patch`, `link`) so Tree-sitter hashes, ID validation, and canonical sorting stay intact.
5. **Concrete code values in `fact.data` are mandatory.** Populate `data` with **verbatim literals, identifiers, env var names, field names, commands, and `sym:`/`file:`/`fact:` IDs** copied from the cited `sources` lines.

---

## Required `file_details` & `symbol_details` Shapes (AST-Backed Strict Validation)

`patch` and `validate --strict` enforce structured `details` shapes and cross-check them against deterministic AST metadata (`params`, `throws`, `env_keys`, `branches`, `lines`):

* **`file_details` (`file:<path>`)**:
  * Required: `role` (non-empty `string`), `responsibilities` (non-empty `string[]`).
  * Optional: `side_effects` (`string[]`), `internal_flow` (non-empty `string`), `notes` (`string[]`).
* **`symbol_details` (`sym:...`)** — allowed keys: `purpose`, `behavior`, `inputs`, `outputs`, `side_effects`, `errors`, `edge_cases`, `fields`, `state`, `invariants`:
  * **Callable (`function`, `method`, `constructor`)**:
    * `behavior` (non-empty `string[]`; **at least 2 items** when `line_count >= 15` or AST `branches >= 2`).
    * `inputs` (`{ [paramName]: description }`, required when AST `params.length > 0` and must include a key for **every** AST `params[].name`).
    * `outputs` (non-empty `string`, required for `function` and `method`; optional for `constructor`).
    * `side_effects` (`string[]`, required; use `[]` if pure).
    * `errors` (`string[]`, required; use `[]` if none; must be non-empty when AST `throws.length > 0`).
    * Optional: `purpose`, `edge_cases`, `invariants`.
  * **Type-like (`interface`, `type`, `enum`)**:
    * `purpose` (non-empty `string`, required) **AND** either a non-empty `fields` object (`{ [field]: description }`) or a non-empty `invariants` (`string[]`).
  * **`class`**:
    * `purpose` (non-empty `string`, required) **AND** `state` (`string[]`, required; use `[]` if stateless).
  * **`constant`, `variable`, `property`, `namespace`**:
    * `purpose` (non-empty `string`, required; include concrete literal/shape/semantics in `purpose` or optional `fields`/`invariants`).
  * **Symbol `env_keys` coverage (all kinds)**:
    * If AST `sym.env_keys` is non-empty, every key in `sym.env_keys` must appear inside that symbol's `details`.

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

### Step 2: Run Deterministic AST & File Scan
Generate the initial `fact_index.json` (`web-tree-sitter` parses all `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` files in memory, resolving `tsconfig.json` path aliases, `NodeNext` `.js`->`.ts` imports, barrel re-exports, `env_keys`, `params`, `return_type`, `async`, `generator`, `throws`, `branches`, and all public + private/nested symbols, `calls`, and `refs`):

```bash
node <skill_dir>/scripts/fact-cli.mjs scan --repo <repo_root> --out <repo_root>/fact_index.json
```

### Step 3: Loop Over Directory Batches Until `progress.complete === true`
Inspect the next work batch (default `--limit 15` files and `--max-lines 1500` cumulative file lines per batch, with each file's undocumented/undetailed public + private symbols attached under `symbols_needing_summary` alongside their AST metadata):

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json --limit 15 --max-lines 1500
```

> **Scaling to Large Repos (50–500+ files):**
> * **With subagents**: Partition top-level source directories (`todo --dir src/moduleA`, `todo --dir src/moduleB`, ...) across parallel read-only subagents. Have each subagent read every file in its assigned directory and return a JSON patch object (`{ file_summaries, file_details, symbol_summaries, symbol_details, facts }`), then apply each patch sequentially on the main agent via `fact-cli.mjs patch`.
> * **Single agent**: Loop `todo` -> read the files in `files_by_directory` -> `patch` -> repeat `todo` until `progress.complete === true`. Never exit the loop while `total_files_in_queue > 0` or `uncovered_directories_remaining.length > 0`.

For **every batch**, read the full source of each file in `files_by_directory` and apply a patch covering **all** of that batch's files (`file_summaries` + `file_details`), **all** of their `symbols_needing_summary` (`symbol_summaries` + `symbol_details` for both exported and internal/private symbols, including primitive constants/variables/properties, even if a symbol already has a `docstring`), and **all** concrete `facts[]` in those files:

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
  "facts": [
    {
      "id": "fact:data:order-input-contract",
      "category": "data",
      "statement": "OrderInput requires customerId and non-empty items array.",
      "data": {
        "name": "OrderInput",
        "fields": ["customerId", "items", "currency"]
      },
      "sources": [
        { "file": "file:src/orders/create.ts", "symbol": "sym:src/orders/create.ts#OrderInput:interface", "lines": [4, 10] }
      ]
    },
    {
      "id": "fact:interface:provider-create-order",
      "category": "interface",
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
If sibling repositories already have `fact_index.json` files available, link cross-repo package dependencies and `provider`/`consumer` interfaces:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/fact_index.json <sibling_repo>/fact_index.json
```

### Step 5: Mandatory Strict Validation Gate
Run strict validation — **you are NOT done until this command exits `0` (`"ok": true`)**:

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict
```

If strict validation reports any remaining unsummarized/undetailed files, undocumented/undetailed public or private symbols, invalid `details` (such as missing `inputs` params, missing `errors` for AST `throws`, insufficient `behavior` steps, or undocumented `env_keys`), uncovered `process.env` keys, or uncovered source directories, run `todo` again and resolve every single gap before finishing.
