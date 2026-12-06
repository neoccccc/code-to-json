---
name: code-to-json
description: >-
  Explore a codebase and generate or incrementally update fact_index.json as a
  single source of truth containing exhaustive AST symbols, source-anchored
  codebase facts with concrete code values, and cross-repo interface links. Use
  when indexing a repository into fact_index.json, updating fact_index.json for
  a PR or commit diff, or linking fact_index.json files across dependent
  repositories.
---

# Code-to-JSON (`fact_index.json`)

Generate and maintain `fact_index.json` — a deterministic, code-grounded single source of truth for a repository that powers downstream Document Contracts and survives incremental PR updates.

Read reference specs only as needed:
* Schema, ID grammar, and required `data` shapes: [schema-and-ids.md](./references/schema-and-ids.md)
* Formal JSON Schema: [fact_index.schema.json](./references/fact_index.schema.json)
* Incremental PR sync and multi-repo linking details: [workflows.md](./references/workflows.md)

---

## Core Rules

1. **Never hand-edit `fact_index.json` directly.** Always mutate via [fact-cli.mjs](./scripts/fact-cli.mjs) (`scan`, `sync`, `patch`, `link`) so Tree-sitter hashes, ID validation, and canonical Git-diff sorting stay intact.
2. **Concrete code values in `fact.data` are mandatory.** Every `fact` must include non-empty `data` populated with **verbatim literals, identifiers, env var names, field names, commands, and `sym:`/`file:` IDs** pulled directly from the cited `sources` lines. Empty `{}` or subjective ratings are rejected.
3. **Zero framework-specific assumptions.** Treat custom wrappers (such as custom AWS CDK constructs, internal RPC clients, or custom routers) as ordinary code: trace imports, constructor/function calls, object literal properties, and `process.env` reads into the generic category `data` keys.
4. **Every fact requires `sources`.** Cite the exact `file:...` ID, `[start_line, end_line]`, and `sym:...` ID (when inside a symbol) that prove the statement and `data` values.

---

## Step 0: Check CLI Readiness

Verify the helper CLI runs (resolve `<skill_dir>` to the directory containing this `SKILL.md`):

```bash
node <skill_dir>/scripts/fact-cli.mjs --help
```

Only if Node reports `Cannot find package 'web-tree-sitter'`, install the skill's WASM dependencies once:

```bash
npm install --prefix <skill_dir>
```

---

## Mode Router

Choose the workflow matching the target repository state:

* **No `fact_index.json` exists yet** -> Run **Workflow A: Cold-Start Indexing**
* **`fact_index.json` already exists and code/PR changed** -> Run **Workflow B: Incremental PR Sync**
* **Two or more repos have `fact_index.json` and need cross-repo links** -> Run **Workflow C: Multi-Repo Linking**

---

## Workflow A: Cold-Start Indexing

### 1. Run Deterministic AST & File Scan
Build the initial `fact_index.json` (80% populated automatically with `repo`, `files[]`, `imports`, `exports`, `env_keys`, and exhaustive `symbols[]` via `web-tree-sitter`):

```bash
node <skill_dir>/scripts/fact-cli.mjs scan --repo <repo_root> --out <repo_root>/fact_index.json
```

### 2. Inspect Work Queue
Fetch unenriched files, symbols lacking docstrings, and missing categories:

```bash
node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json
```

### 3. Explore Code Bottom-Up & Apply Semantic Patches
Explore the codebase in small directory batches (leaf helpers/configs/schemas first -> core logic -> entrypoints/handlers/infra/CDK stacks -> scripts/tests):

1. Read each file in the batch (including non-JS config/IaC/manifest files).
2. Prepare a concise JSON patch containing:
   * `file_summaries`: 1-sentence factual description per `file:...` ID.
   * `symbol_summaries`: 1-sentence factual description per `sym:...` ID that lacks a `docstring` (trivial self-evident private constants may be skipped).
   * `facts`: Concrete codebase facts across the 8 categories (`overview`, `architecture`, `interface`, `data`, `flow`, `config`, `operations`, `constraint`) following the required `data` keys in [schema-and-ids.md](./references/schema-and-ids.md):
     * `overview`: `{ "entrypoints": ["file:..."], "runtime": "...", "module_system": "..." }`
     * `architecture`: `{ "targets": ["file:...", "sym:..."], "boundaries": [...] }`
     * `interface`: `{ "role": "provider" | "consumer", "channel": "...", "identifiers": ["..."], "inputs": [...], "outputs": [...], "callback_identifiers": [...], "values": {...} }`
     * `data`: `{ "name": "...", "fields": [...] }`
     * `flow`: `{ "trigger": "...", "steps": ["sym:...", "sym:..."] }`
     * `config`: `{ "keys": ["ENV_VAR"], "defaults": { "ENV_VAR": "..." } }`
     * `operations`: `{ "commands": { "test": "..." }, "files": ["package.json"] }`
     * `constraint`: `{ "targets": ["sym:..."], "values": { ... } }`
3. Apply each batch patch via stdin or a scratch JSON file:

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

### 4. Validate Strictly
Verify all IDs, line bounds, required `data` shapes, and zero stale entries:

```bash
node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict
```

---

## Workflow B: Incremental PR / Commit Sync

Never run `scan` over an existing `fact_index.json` (that would discard existing summaries and facts). Always run `sync`:

1. **Compute diff & blast radius**:
   ```bash
   node <skill_dir>/scripts/fact-cli.mjs sync --repo <repo_root> --index <repo_root>/fact_index.json
   ```
   `sync` automatically shifts line numbers on unchanged symbols via `hash`, migrates renamed files, and marks only added/modified files, modified symbols, and impacted `facts[]` as `stale: true`.
2. **Inspect only impacted items**:
   ```bash
   node <skill_dir>/scripts/fact-cli.mjs todo --index <repo_root>/fact_index.json
   ```
3. **Read only the changed files/symbols** and run `fact-cli.mjs patch`:
   * Update `file_summaries` and `symbol_summaries` for added/modified items.
   * Upsert stale `facts` whose behavior or `data` values changed.
   * Pass `delete_facts: ["fact:..."]` for facts whose underlying feature was removed.
   * Pass `mark_fresh: ["file:...", "sym:...", "fact:..."]` for stale items you inspected and confirmed remain accurate as-is.
4. **Verify clean state**:
   ```bash
   node <skill_dir>/scripts/fact-cli.mjs validate --index <repo_root>/fact_index.json --strict
   ```

---

## Workflow C: Multi-Repo Linking

When multiple repositories each maintain their own `fact_index.json`, connect package dependencies (`repo.dependencies` <-> `repo.packages`) and `interface` boundaries (`consumer` <-> `provider` `identifiers` and `callback_identifiers`):

```bash
node <skill_dir>/scripts/fact-cli.mjs link <repoA>/fact_index.json <repoB>/fact_index.json [<repoC>/fact_index.json ...]
```

Review `unmatched_consumers` in the output. If an external third-party callback or gateway path rewrite connects two repos without a shared literal identifier in code, attach a persistent manual link (`"origin": "manual"`) via `fact-cli.mjs patch` using `add_links` (preserved automatically across future `sync` and `link` runs).
