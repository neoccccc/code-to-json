# Document Contract Specification (`v0.1` for `fact_index.json` `v0.3`)

Formal JSON Schema: [doc_contract.schema.json](./doc_contract.schema.json).

---

## 1. Portability & Leak Rules

Contracts stay portable across repositories because concrete `file:*`, `sym:*`, and `fact:*` bindings live exclusively in each repo's downstream `ai-docs/.doc-contracts/` lockfile. `contract-cli.mjs lint` enforces:

* **Allowed selector keys only**: `select` accepts only `repo`, `facts`, `symbols`, and `files` (keys like `ids`, `paths`, `file_ids`, `symbol_ids`, or `fact_ids` are rejected).
* **Zero embedded IDs or code paths**: `file:*`, `sym:*`, `fact:<cat>:<slug>`, repo-relative source paths (`src/...`, `lib/...`, `packages/...`), and absolute OS paths are rejected across contract strings (`output.default_path` accepts only a relative `*.md` path without `..`).
* **Reference-repo leak check (`--source-index`)**: When authoring from an example repo, `lint` extracts `repo.id`, `repo.name`, `packages[].name`, non-boilerplate `files[].path`, distinctive `symbols[].name`, and `env_keys` from that index and flags any match in contract prose (`title`, `description`, `heading`, `empty_message`, `focus.*`, `format.instructions`, table headers).

---

## 2. Top-Level Structure & `requires_taxonomy`

Every contract declares `schema_version: "0.1"`, `id` (kebab-case), `title`, `description`, `audience`, `fact_index_version: "0.3"`, `output` (`{ "format": "markdown", "default_path": "<rel.md>", "provenance": "lockfile_only" | "footnote" | "inline" }`, default `"lockfile_only"`), `requires_taxonomy`, and `sections[]`.

* **`requires_taxonomy`**:
  * `fact_categories` (`string[]`): Required categories; every category in `select.facts.categories` must appear here or in `optional_fact_categories`.
  * `optional_fact_categories` (`string[]`): Opportunistic categories (disjoint from `fact_categories`).
  * `entity_tags` (`string[]`): Required tags; every tag in `tags_any` / `tags_all` / `tags_none` must appear here or in `optional_entity_tags`.
  * `optional_entity_tags` (`string[]`): Opportunistic tags (disjoint from `entity_tags`).
* **Built-in Scoped 5 defaults**: `config`, `data`, `flow`, `interface`, `operations`.
* **Built-in 8 default `entity_tags`**: `config`, `data`, `domain`, `interface`, `operations`, `security`, `state`, `utility`.
* Contracts whose required `fact_categories` and `entity_tags` stay within those defaults receive `default_taxonomy_compatible: true` from `lint`.

---

## 3. Level 1 Structural Selectors (`select`)

Sections combine any subset of `repo`, `facts`, `symbols`, and `files` (filters within each object are ANDed):

| Key | Supported Filters | `v0.3` Boundary Notes |
| :--- | :--- | :--- |
| **`repo`** | `"metadata"`, `"packages"`, `"scripts"`, `"dependencies:all\|runtime\|dev\|peer\|optional\|resolved_repo_only"` | Repository metadata, manifests, scripts, and dependencies. |
| **`facts`** | `categories`, `linkable_only` (`boolean`), `role` (`"provider"\|"consumer"`), `has_links` (`boolean`), `tags_any`, `tags_all`, `tags_none` | `linkable_only: true` matches every category where `taxonomy.fact_categories[cat].linkable === true` (`interface` by default plus any custom linkable category). `data` facts hold persistent stores & external schemas (`.sql`, `.prisma`, `.graphql`, `.proto`, `*.schema.json`). |
| **`symbols`** | `exported` (`boolean`), `kinds`, `tags_any`, `tags_all`, `tags_none`, `has_throws`, `has_env_keys`, `has_invariants`, `has_side_effects`, `min_branches`, `detail_fields` | Covers code-level functions, classes, methods, constants, interfaces, types, and enums via `symbols[].details` (`purpose`, `behavior`, `inputs`, `outputs`, `side_effects`, `errors`, `edge_cases`, `fields`, `state`, `invariants`). |
| **`files`** | `languages`, `tags_any`, `tags_all`, `tags_none`, `has_env_keys`, `has_side_effects`, `exclude_non_code`, `detail_fields` | Reads `files[].details` (`role`, `responsibilities`, `side_effects`, `internal_flow`, `notes`); `exclude_non_code: true` omits `markdown` and `other`. |

---

## 4. Graph Expansion (`expand`)

* `follow_sources`: Hydrates `file` and `symbol` entries referenced in matched `fact.sources[]`.
* `follow_data_refs`: Hydrates `file:*`, `sym:*`, and `fact:*` IDs embedded in `fact.data` (e.g. `flow.data.steps`).
* `call_depth` (`0..2`): Walks AST `calls` and `refs` up to N hops from matched/hydrated symbols.
* `follow_links`: Includes `fact.links[]` metadata and resolves remote targets when sibling indexes are passed to `preview`.

---

## 5. Dynamic Repetition (`repeat_by`) & `on_empty`

* `repeat_by` splits a section into sorted per-bucket subsections (`{{group}}` interpolates into `heading` when `repeat_by !== "none"`):
  * `"none"`: Single section.
  * `"top_level_dir"`: Paths under container roots (`src/`, `lib/`, `app/`, `apps/`, `packages/`, `services/`) with 3+ segments (e.g. `src/orders/create.ts`) bucket as `<root>/<subdir>` (`src/orders`); root files without `/` bucket as `.root`; other paths use their first segment.
  * `"fact"`: One subsection per matched fact.
  * `"fact_channel"`: Groups matched facts by `fact.data.channel`.
  * `"entity_tag"`: Groups matched items by each tag on them.
  * `"package"`: Groups by `repo.packages[].name`.
  * `"linked_repo"`: Groups by distinct `links[].repo` and `dependencies[].resolved_repo`.
* `on_empty`: `"omit"`, `"placeholder"` (requires `empty_message`), or `"error"`.

---

## 6. Section Modes: `deterministic` vs. `synthesized`

* **`mode: "deterministic"`**: Requires `render`; omits `focus` and `format`.
  * Templates: `table`, `list`, `signature_index`, `scripts_table`, `dependencies_table`, `env_table`, `linked_repo_table`.
  * When `render.columns` is supplied, `render.source` (`repo` | `facts` | `symbols` | `files`) is required and each `from` path must match a `v0.3` field path:
    * `repo`: `id`, `name`, `languages`, `packages[].name`, `packages[].ecosystem`, `packages[].version`, `packages[].path`, `scripts.*`, `dependencies[].name`, `dependencies[].ecosystem`, `dependencies[].version`, `dependencies[].scope`, `dependencies[].resolved_repo`
    * `facts`: `id`, `category`, `tags`, `statement`, `data.*`, `links[].repo`, `links[].target_id`, `links[].relation`, `sources[].file`, `sources[].symbol`
    * `symbols`: `id`, `file`, `name`, `qualified_name`, `kind`, `exported`, `signature`, `return_type`, `async`, `generator`, `value`, `throws`, `env_keys`, `branches`, `tags`, `summary`, `details.*`
    * `files`: `id`, `path`, `language`, `lines`, `exports`, `env_keys`, `tags`, `summary`, `details.*`
* **`mode: "synthesized"`**: Requires `format` (`coverage: "exhaustive" | "highlight"`, `instructions`, optional `max_words`, `required_table_columns`, `required_mermaid`); omits `render`.
  * Optional **Level 2 `focus`**: `{ "include": "...", "exclude": "..." }` for semantic filtering narrower than `entity_tags`.
  * Optional `allow_manual_blocks`: `true` preserves `<!-- doc-contract:manual:start -->` islands across updates.

---

## 7. Complete Contract Example

```json
{
  "schema_version": "0.1",
  "id": "service-boundary-spec",
  "title": "{{repo.name}} Service Boundary Spec",
  "description": "Portable contract combining linkable boundaries with deterministic runtime configuration.",
  "audience": "service engineers",
  "fact_index_version": "0.3",
  "output": {
    "format": "markdown",
    "default_path": "ai-docs/generated/BOUNDARIES.md",
    "provenance": "lockfile_only"
  },
  "requires_taxonomy": {
    "fact_categories": ["interface", "config"],
    "optional_fact_categories": [],
    "entity_tags": ["security"],
    "optional_entity_tags": []
  },
  "sections": [
    {
      "id": "exposed-boundaries",
      "heading": "Exposed Boundaries ({{group}})",
      "level": 2,
      "mode": "synthesized",
      "repeat_by": "fact_channel",
      "on_empty": "omit",
      "allow_manual_blocks": true,
      "select": {
        "facts": {
          "linkable_only": true,
          "role": "provider"
        },
        "symbols": {
          "tags_any": ["security"],
          "detail_fields": ["purpose", "errors"]
        }
      },
      "expand": {
        "follow_sources": true,
        "call_depth": 1
      },
      "focus": {
        "include": "Public HTTP, RPC, CLI, or event boundaries exposed to external callers",
        "exclude": "Internal-only module exports"
      },
      "format": {
        "coverage": "exhaustive",
        "required_table_columns": ["Identifier", "Inputs", "Outputs", "Auth / Errors"],
        "instructions": "Summarize each exposed boundary and associated security enforcement."
      }
    },
    {
      "id": "env-configuration",
      "heading": "Runtime Environment Variables",
      "level": 2,
      "mode": "deterministic",
      "on_empty": "placeholder",
      "empty_message": "This repository defines no environment variable configuration facts.",
      "select": {
        "facts": {
          "categories": ["config"]
        }
      },
      "render": {
        "template": "table",
        "source": "facts",
        "sort_by": "id",
        "columns": [
          { "header": "Keys", "from": "data.keys" },
          { "header": "Defaults", "from": "data.defaults" },
          { "header": "Description", "from": "statement" }
        ]
      }
    }
  ]
}
```
