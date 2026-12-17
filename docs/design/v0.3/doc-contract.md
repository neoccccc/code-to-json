# Design Document: `doc-contract` (v0.1 for `fact_index.json` v0.3)

* **Artifact**: `<repo_root>/ai-docs/contracts/<id>.contract.json` (`schema_version: "0.1"`, `fact_index_version: "0.3"`)
* **Formal Schema**: `skills/doc-contract/references/doc_contract.schema.json`
* **CLI**: `contract-cli.mjs` (`list-presets`, `init`, `lint`, `preview`)
* **Runtime**: Pure Node.js `>=20` (zero external npm dependencies)

---

## 1. Purpose & Core Portability Philosophy

`doc-contract` enables teams to author **reusable, repository-agnostic Markdown documentation specifications** (`*.contract.json`). A single contract (e.g., an organization-standard Architecture Spec or Runbook) can be applied unchanged across dozens of unrelated repositories and survives code refactors without breaking.

### The Two-Level Binding Split
* **Level 1 — Portable Structural Spec (lives in `*.contract.json`)**: Selects data exclusively via `v0.3` structural primitives (`repo`, `facts`, `symbols`, `files`), taxonomy categories/tags, graph expansion (`expand`), and dynamic repetition (`repeat_by`). **Zero concrete IDs or source paths are permitted.**
* **Level 2 — Repo-Local Bindings & Semantic Narrowing (lives in `*.lock.json`)**: Concrete `file:*`, `sym:*`, and `fact:*` IDs—plus LLM-evaluated `focus` selections—are materialized per repository by `doc-generate` inside `ai-docs/.doc-contracts/<id>.lock.json`.

---

## 2. Complete Schema Specification (`*.contract.json` v0.1)

All objects enforce `additionalProperties: false`.

### 2.1 Top-Level Structure

```jsonc
{
  "$schema": "string (optional)",
  "schema_version": "0.1",                // required, const
  "id": "service-boundary-spec",          // required, ^[a-z][a-z0-9-]*$
  "title": "{{repo.name}} Service Boundary Spec", // required, supports {{repo.name}}
  "description": "Portable contract for service boundaries and runtime config.", // required
  "audience": "service engineers",        // required
  "fact_index_version": "0.3",            // required, const
  "output": {
    "format": "markdown",                 // required, const
    "default_path": "ai-docs/generated/BOUNDARIES.md", // required, relative *.md path (no leading /, no ..)
    "provenance": "lockfile_only"         // required: "lockfile_only" | "footnote" | "inline"
  },
  "requires_taxonomy": {
    "fact_categories": ["interface", "config"],      // required; disjoint from optional_fact_categories
    "optional_fact_categories": ["flow"],            // optional; opportunistic categories
    "entity_tags": ["security"],                     // required; disjoint from optional_entity_tags
    "optional_entity_tags": ["interface", "domain"]  // optional; opportunistic tags
  },
  "sections": [ /* minItems: 1 */ ]
}
```

### 2.2 Section Object Schema (`sections[]`)

```jsonc
{
  "id": "exposed-boundaries",             // required, ^[a-z][a-z0-9-]*$ (unique in contract)
  "heading": "Exposed Boundaries ({{group}})", // required; {{group}} interpolated when repeat_by !== "none"
  "level": 2,                             // required, integer 2..4 (Markdown heading depth ##..####)
  "mode": "synthesized",                  // required: "deterministic" | "synthesized"
  "on_empty": "omit",                     // required: "omit" | "placeholder" | "error"
  "empty_message": "No boundaries found.",// required when on_empty === "placeholder"
  "repeat_by": "fact_channel",            // default "none": none | top_level_dir | fact | fact_channel | entity_tag | package | linked_repo
  "allow_manual_blocks": true,            // default false (preserves <!-- doc-contract:manual:start --> islands)

  // Level 1 structural selector (minProperties: 1; filters within each object are ANDed)
  "select": {
    "repo": ["metadata", "packages", "scripts", "dependencies:runtime"],
    "facts": {
      "categories": ["interface"],
      "linkable_only": true,              // matches any category with taxonomy.fact_categories[c].linkable === true
      "role": "provider",                 // "provider" | "consumer"
      "has_links": true,
      "tags_any": ["interface"],
      "tags_all": ["security"],
      "tags_none": ["operations"]
    },
    "symbols": {
      "exported": true,
      "kinds": ["function", "method", "class", "interface", "type", "enum"],
      "tags_any": ["security"],
      "tags_all": [],
      "tags_none": [],
      "has_throws": true,
      "has_env_keys": false,
      "has_invariants": true,
      "has_side_effects": true,
      "min_branches": 2,
      "detail_fields": ["purpose", "errors"] // subset of symbol.details keys
    },
    "files": {
      "languages": ["typescript", "javascript"],
      "tags_any": ["domain"],
      "tags_all": [],
      "tags_none": [],
      "has_env_keys": false,
      "has_side_effects": true,
      "exclude_non_code": true,           // omits language === "markdown" | "other"
      "detail_fields": ["role", "internal_flow"] // subset of file.details keys
    }
  },

  // Optional graph expansion over matched items
  "expand": {
    "follow_sources": true,               // hydrate file/symbol entries cited in matched fact.sources[]
    "follow_data_refs": true,             // hydrate file:/sym:/fact: IDs embedded in fact.data (e.g. flow.data.steps)
    "call_depth": 1,                      // integer 0..2: walk AST calls[] & refs[] from matched/hydrated symbols
    "follow_links": true                  // include fact.links[] & resolve remote targets with --sibling-index
  },

  // --- Synthesized-only fields (forbidden on mode: "deterministic") ---
  "focus": {                              // optional Level 2 semantic narrowing beyond tags
    "include": "Public HTTP, RPC, CLI, or event boundaries exposed to external callers",
    "exclude": "Internal-only module exports"
  },
  "format": {                             // required when mode === "synthesized"
    "coverage": "exhaustive",             // "exhaustive" | "highlight"
    "instructions": "Summarize each exposed boundary and its auth/error handling.",
    "max_words": 400,                     // optional integer >= 20
    "required_table_columns": ["Identifier", "Inputs", "Outputs", "Auth / Errors"], // optional
    "required_mermaid": "flowchart"       // optional: flowchart | sequenceDiagram | erDiagram | classDiagram | stateDiagram-v2
  },

  // --- Deterministic-only field (required when mode === "deterministic", forbidden on "synthesized") ---
  "render": {
    "template": "table",                  // table | list | signature_index | scripts_table | dependencies_table | env_table | linked_repo_table
    "source": "facts",                    // required when columns supplied: repo | facts | symbols | files
    "sort_by": "id",                      // optional sort field
    "columns": [
      { "header": "Keys", "from": "data.keys" },
      { "header": "Description", "from": "statement" }
    ]
  }
}
```

---

## 3. Built-In Plug-and-Play Presets

Located in `skills/doc-contract/presets/` (listed via `contract-cli.mjs list-presets`, copied via `init --preset <name> --out <dest>`):

| Preset | Default Output | Primary Content |
| :--- | :--- | :--- |
| `architecture` | `ai-docs/generated/ARCHITECTURE.md` | System overview + Mermaid diagram, exposed boundaries (`linkable_only`), execution flows, module map (`repeat_by: top_level_dir`), dependencies, cross-repo links |
| `api-reference` | `ai-docs/generated/API_REFERENCE.md` | Exported signatures (`signature_index`), public interfaces/types/enums, provider contracts, error/throw surfaces |
| `runbook` | `ai-docs/generated/RUNBOOK.md` | Runtime env vars (`env_table`), runnable scripts/commands (`scripts_table`), operational flows, failure & side-effect inventory |
| `onboarding` | `ai-docs/generated/ONBOARDING.md` | Repository overview, tech stack & packages, directory walkthrough, dev/test commands, key entrypoints |
| `data-dictionary` | `ai-docs/generated/DATA_DICTIONARY.md` | Persistent/external `data` schemas (`.sql`, `.prisma`, `.graphql`, `.proto`, `*.schema.json`) + code-level models/interfaces/types/enums |

---

## 4. `repeat_by` Bucketing & Valid `render.columns[].from` Paths

### 4.1 `repeat_by` Bucketing Rules
* `"none"`: Single section instance (`instance_id = section.id`).
* `"top_level_dir"`: Paths under container roots (`src/`, `lib/`, `app/`, `apps/`, `packages/`, `services/`) with 3+ segments (e.g., `src/orders/create.ts`) bucket as `<root>/<subdir>` (`src/orders`); root files without `/` bucket as `.root`; other paths use their first segment.
* `"fact"`: One subsection per matched fact.
* `"fact_channel"`: Groups matched facts by `fact.data.channel`.
* `"entity_tag"`: Groups matched items by each tag attached to them.
* `"package"`: Groups by `repo.packages[].name`.
* `"linked_repo"`: Groups by distinct `links[].repo` and `dependencies[].resolved_repo`.

### 4.2 Valid `render.columns[].from` Paths (Validated by `lint`)
* **`repo`**: `id`, `name`, `languages`, `packages[].name`, `packages[].ecosystem`, `packages[].version`, `packages[].path`, `scripts.*`, `dependencies[].name`, `dependencies[].ecosystem`, `dependencies[].version`, `dependencies[].scope`, `dependencies[].resolved_repo`.
* **`facts`**: `id`, `category`, `tags`, `statement`, `data.*`, `links[].repo`, `links[].target_id`, `links[].relation`, `sources[].file`, `sources[].symbol`.
* **`symbols`**: `id`, `file`, `name`, `qualified_name`, `kind`, `exported`, `signature`, `return_type`, `async`, `generator`, `value`, `throws`, `env_keys`, `branches`, `tags`, `summary`, `details.*`.
* **`files`**: `id`, `path`, `language`, `lines`, `exports`, `env_keys`, `tags`, `summary`, `details.*`.

---

## 5. Portability Linter (`lint`) & Dry-Run Preview (`preview`)

### 5.1 What `contract-cli.mjs lint` Enforces
1. **Schema & mode integrity**: `deterministic` requires `render` and forbids `focus`/`format`; `synthesized` requires `format` and forbids `render`; `on_empty: "placeholder"` requires `empty_message`; unique `section.id`s; `output.default_path` must be relative `*.md` with no `..`.
2. **Taxonomy declaration check**: Every category in `select.facts.categories` must appear in `requires_taxonomy.fact_categories` or `optional_fact_categories`; every tag in `tags_any/all/none` must appear in `entity_tags` or `optional_entity_tags`; required and optional arrays must be disjoint. Reports `default_taxonomy_compatible: true` when required categories/tags stay within Scoped 5 + 8 defaults.
3. **Zero-ID & Zero-Path Portability**: Rejects forbidden selector keys (`ids`, `paths`, `file_ids`, `symbol_ids`, `fact_ids`) and flags any string containing `file:*`, `sym:*`, `fact:<cat>:<slug>`, repo-relative source paths (`src/...`, `lib/...`, `packages/...`), or absolute OS paths.
4. **Reference-Repo Leak Detection (`--source-index <fact_index.json>`)**: When generalizing an existing repo's document into a contract, extracts `repo.id`, `repo.name`, `packages[].name`, non-boilerplate `files[].path`, distinctive `symbols[].name`, and `env_keys` from that index and flags any match across `title`, `description`, `heading`, `empty_message`, `focus.*`, `format.instructions`, and `render.columns[].header`.

### 5.2 What `contract-cli.mjs preview` Produces
Runs the exact same Level 1 selector, `expand`, `repeat_by`, and canonical `input_hash` engine as `doc-generate` (guaranteeing hash parity!) against a target `fact_index.json` + optional repeatable `--sibling-index`:
* Verifies `taxonomy_compatibility.compatible === true`.
* Lists every expanded section instance (`instance_id`, `heading`, `mode`, `status`, `matched_counts`, `section_hash`, `input_hash`).

### 5.3 CLI Command Reference
```bash
node contract-cli.mjs list-presets
node contract-cli.mjs init --preset <name> --out <dest.contract.json> [--force]
node contract-cli.mjs init --blank --id <kebab-id> --title "{{repo.name}} <Title>" --out-doc <rel.md> --out <dest.contract.json>
node contract-cli.mjs lint --contract <file> [--taxonomy <fact-taxonomy.json>] [--source-index <fact_index.json>]
node contract-cli.mjs preview --contract <file> --index <fact_index.json> [--sibling-index <other.json>]
```
