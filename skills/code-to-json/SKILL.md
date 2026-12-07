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
   * **100% of code & config files** summarized (`unsummarized_files_remaining === 0`).
   * **100% of public AND internal/private symbols** (`function`, `method`, `constructor`, `class`, `interface`, `type`, `enum`, `namespace`, object helpers, non-primitive constants/properties) documented via `docstring` or `symbol_summaries` (`undocumented_symbols_remaining === 0`).
   * **100% of `process.env.*` keys** covered in `config` facts (`uncovered_env_keys_remaining.length === 0`).
   * **100% of source directories/modules** covered with concrete, granular `facts[]` (`uncovered_directories_remaining.length === 0`).
2. **Extract granular per-component facts, not vague rollups.** Across each directory batch, record distinct `facts[]` for:
   * Every inbound or outbound endpoint, route, handler, RPC method, queue/SNS/event producer or consumer, CLI command, exported SDK contract, or custom CDK/infra construct -> **`interface`** fact.
   * Every domain entity, request/response DTO, TypeScript payload interface/type, DB table/schema, or state store -> **`data`** fact.
   * Every multi-step request, job, callback, or build/runtime pipeline -> **`flow`** fact.
   * Every `process.env.*` key, config file key, or runtime setting -> **`config`** fact.
   * Every validation rule, timeout/retry/size limit, auth check, idempotency rule, or code invariant -> **`constraint`** fact.
   * Every subsystem/directory responsibility and dependency boundary -> **`architecture`** fact.
   * Every runnable build/test/lint/deploy/synth command and CI workflow -> **`operations`** fact.
3. **Never hand-edit `fact_index.json` directly.** Always mutate via [fact-cli.mjs](./scripts/fact-cli.mjs) (`scan`, `patch`, `link`) so Tree-sitter hashes, ID validation, and canonical sorting stay intact.
4. **Concrete code values in `fact.data` are mandatory.** Populate `data` with **verbatim literals, identifiers, env var names, field names, commands, and `sym:`/`file:`/`fact:` IDs** copied from the cited `sources` lines.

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
Generate the initial `fact_index.json` (`web-tree-sitter` parses all `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` files in memory, resolving `tsconfig.json` path aliases, `NodeNext` `.js`->`.ts` imports, barrel re-exports, `env_keys`, and all public + private/nested symbols, `calls`, and `refs`):

```bash
node <skill_dir>/scripts/fact-cli.mjs scan --repo <repo_root> --out <repo_root>/fact_index.json
```

### Step 3: Loop Over Directory Batches Until `progress.complete === true`
Inspect the next work batch (default 15 files per batch, with each file's undocumented public + private symbols attached right under `symbols_needing_summary`):

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json --limit 15
```

> **Scaling to Large Repos (50–500+ files):**
> * **With subagents**: Partition top-level source directories (`todo --dir src/moduleA`, `todo --dir src/moduleB`, ...) across parallel read-only subagents. Have each subagent read every file in its assigned directory and return a JSON patch object (`{ file_summaries, symbol_summaries, facts }`), then apply each patch sequentially on the main agent via `fact-cli.mjs patch`.
> * **Single agent**: Loop `todo` -> read the 10–15 files in `files_by_directory` -> `patch` -> repeat `todo` until `progress.complete === true`. Never exit the loop while `total_files_in_queue > 0` or `uncovered_directories_remaining.length > 0`.

For **every batch**, read the full source of each file in `files_by_directory` and apply a patch covering **all** of that batch's files, **all** of their `symbols_needing_summary` (both exported and internal/private), and **all** concrete `facts[]` in those files:

```bash
node <skill_dir>/scripts/fact-cli.mjs patch --index <repo_root>/fact_index.json --input - <<'EOF'
{
  "file_summaries": {
    "file:src/orders/create.ts": "Validates incoming OrderInput payloads and persists orders."
  },
  "symbol_summaries": {
    "sym:src/orders/create.ts#OrderInput:interface": "Input payload contract for creating an order.",
    "sym:src/orders/create.ts#normalizeItems:function": "Internal helper that deduplicates line items and clamps quantities.",
    "sym:src/orders/create.ts#createOrder:function": "Validates stock and inserts a normalized order record."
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

If strict validation reports any remaining unsummarized files, undocumented public/private symbols, uncovered `process.env` keys, or uncovered source directories, run `todo` again and resolve every single gap before finishing.
