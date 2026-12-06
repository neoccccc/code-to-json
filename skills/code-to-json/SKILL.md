---
name: code-to-json
description: >-
  Bootstrap a repository from scratch into a new fact_index.json single source
  of truth containing exhaustive AST symbols, source-anchored codebase facts
  with concrete code values, and initial cross-repo interface links. Use when a
  repository does not yet have fact_index.json or when explicitly asked to
  generate a fresh fact_index.json from scratch. Do not use for incremental PR
  or commit updates on an existing fact_index.json (use fact-index-update
  instead).
---

# Code-to-JSON (Repository Bootstrap)

Explore an unindexed repository and generate its initial **`fact_index.json`** — a deterministic, code-grounded single source of truth that powers downstream Document Contracts.

> **Scope Guardrail:** If `<repo_root>/fact_index.json` **already exists** and the user wants to update it after code or PR changes, **stop and use the `fact-index-update` skill instead**. Running `scan` over an existing index overwrites prior summaries and manual cross-repo links.

Read reference specs only as needed:
* Schema, ID grammar, and required concrete `data` shapes: [schema-and-ids.md](./references/schema-and-ids.md)
* Formal JSON Schema: [fact_index.schema.json](./references/fact_index.schema.json)

---

## Non-Negotiable Extraction Rules

1. **Never hand-edit `fact_index.json` directly.** Always mutate via [fact-cli.mjs](./scripts/fact-cli.mjs) (`scan`, `patch`, `link`) so Tree-sitter hashes, ID validation, and canonical Git-diff sorting stay intact.
2. **Concrete code values in `fact.data` are mandatory.** Every `fact` must include non-empty `data` populated with **verbatim literals, identifiers, env var names, field names, commands, and `sym:`/`file:` IDs** pulled directly from the cited `sources` lines. Empty `{}` or subjective ratings are rejected.
3. **Zero framework-specific assumptions.** Treat custom wrappers (such as custom AWS CDK constructs, internal RPC clients, or custom routers) as ordinary code: trace imports, constructor/function calls, object literal properties, and `process.env` reads into the generic category `data` keys.
4. **Every fact requires `sources`.** Cite the exact `file:...` ID, `[start_line, end_line]`, and `sym:...` ID (when inside a symbol) that prove the statement and `data` values.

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
Generate the skeleton `fact_index.json` (80% populated automatically via `web-tree-sitter` with `repo`, `files[]`, `imports`, `exports`, `env_keys`, and exhaustive public/private `symbols[]` including `calls` and `refs`):

```bash
node <skill_dir>/scripts/fact-cli.mjs scan --repo <repo_root> --out <repo_root>/fact_index.json
```

### Step 3: Inspect the Bootstrap Work Queue
List unsummarized files (grouped by directory), symbols lacking docstrings, and categories still at zero facts:

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json
```

### Step 4: Explore Code Bottom-Up & Apply Semantic Patches
Process the codebase in small directory batches in bottom-up order (leaf helpers/constants/configs/schemas first -> core domain logic -> entrypoints/handlers/infra/CDK stacks -> scripts/tests):

1. Read each file in the batch (including non-JS config, IaC, and manifest files).
2. Build a concise JSON patch with:
   * `file_summaries`: 1-sentence factual description per `file:...` ID.
   * `symbol_summaries`: 1-sentence factual description per `sym:...` ID lacking a `docstring` (trivial self-evident private constants may be skipped).
   * `facts`: Concrete codebase facts across the 8 categories (`overview`, `architecture`, `interface`, `data`, `flow`, `config`, `operations`, `constraint`) matching the required `data` keys in [schema-and-ids.md](./references/schema-and-ids.md):
     * `overview`: `{ "entrypoints": ["file:..."], "runtime": "...", "module_system": "..." }`
     * `architecture`: `{ "targets": ["file:...", "sym:..."], "boundaries": [...] }`
     * `interface`: `{ "role": "provider" | "consumer", "channel": "...", "identifiers": ["..."], "inputs": [...], "outputs": [...], "callback_identifiers": [...], "values": {...} }`
     * `data`: `{ "name": "...", "fields": [...] }`
     * `flow`: `{ "trigger": "...", "steps": ["sym:...", "fact:..."] }`
     * `config`: `{ "keys": ["ENV_VAR"], "defaults": { "ENV_VAR": "..." } }`
     * `operations`: `{ "commands": { "test": "..." }, "files": ["package.json"] }`
     * `constraint`: `{ "targets": ["sym:..."], "values": { ... } }`
3. Apply each batch patch via `fact-cli.mjs patch`:

```bash
node <skill_dir>/scripts/fact-cli.mjs patch --index <repo_root>/fact_index.json --input - <<'EOF'
{
  "file_summaries": {
    "file:src/index.js": "CLI entrypoint wiring command parsing to repository scan."
  },
  "symbol_summaries": {
    "sym:src/index.js#main:function": "Parses CLI flags and dispatches the requested subcommand."
  },
  "facts": [
    {
      "id": "fact:overview:cli-entrypoints",
      "category": "overview",
      "statement": "The CLI enters through src/index.js under Node >=20 ESM.",
      "data": {
        "entrypoints": ["file:src/index.js"],
        "runtime": ">=20.0.0",
        "module_system": "module"
      },
      "sources": [
        { "file": "file:src/index.js", "symbol": "sym:src/index.js#main:function", "lines": [10, 42] },
        { "file": "file:package.json", "symbol": null, "lines": [1, 15] }
      ]
    }
  ]
}
EOF
```

Repeat `todo` -> `patch` until all files and applicable categories are covered.

### Step 5: Optional Initial Multi-Repo Link
If sibling repositories already have `fact_index.json` files available, link cross-repo package dependencies and `provider`/`consumer` interfaces:

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repo_root>/fact_index.json <sibling_repo>/fact_index.json
```

### Step 6: Strict Final Validation
Verify all IDs, line bounds, embedded `data` references, required `data` keys, and zero `stale` entries:

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict
```
