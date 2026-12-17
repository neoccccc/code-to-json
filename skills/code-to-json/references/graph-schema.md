# `code_graph.json` Schema & Relationship Model (v0.4)

Canonical format for the lean TypeScript AST graph (`version: "0.4"`), built for graph traversal and decoupled downstream enrichment.

* Formal JSON Schema: [code_graph.schema.json](./code_graph.schema.json)

## 1. Stable Node IDs

IDs are deterministic, human-readable, and **line-shift tolerant** (moving a symbol up or down in a file preserves both `id` and `hash`):

| Entity | Format | Examples |
| :--- | :--- | :--- |
| **File** | `file:<posix-rel-path>` | `file:src/orders/create.ts` |
| **Symbol** | `sym:<posix-rel-path>#<qualified_name>:<kind>[@<n>]` | `sym:src/orders/create.ts#OrderService.create:method`<br>`sym:src/types.ts#OrderStore.save:method`<br>`sym:src/types.ts#OrderStatus.PENDING:enum_member` |
| **External target** | `ext:<module-specifier>` *(on `imports` edges only)* | `ext:zod`, `ext:node:fs`, `ext:@aws-sdk/client-s3` |

## 2. Node Kinds (`nodes[]`)

* **File node** (`kind: "file"`): `id`, `kind`, `name`, `path`, `language` (`"typescript" | "tsx"`), `lines: [1, end]`, `hash` (file SHA-256).
* **Symbol node**: `id`, `kind`, `name`, `qualified_name`, `path`, `lines: [start, end]`, `hash` (whitespace-normalized span SHA-256), `exported`, plus optional `signature` (1-line header) and `modifiers` (omitted when empty).
  * `kind`: `class`, `interface`, `type`, `enum`, `enum_member`, `namespace`, `function`, `method`, `constructor`, `property`, `constant`, `variable`, `component`.
  * `modifiers`: `abstract`, `ambient`, `async`, `generator`, `private`, `protected`, `public`, `readonly`, `static`.
  * **Member granularity**: Interface `property_signature`/`method_signature`, object/intersection `type` alias members (`property`/`method`), class fields/methods/constructors, object-literal methods, and `enum` members (`enum_member`) are emitted as child nodes with `contains` edges from their parent.

## 3. Typed Edges (`edges[]`)

Sorted and deduplicated by `(source, target, kind, line)`:

| `kind` | Source → Target | Meaning |
| :--- | :--- | :--- |
| `contains` | `file` → sym; `class`/`interface`/`type`/`enum`/`namespace`/`constant` → member | Structural containment hierarchy |
| `imports` | `file` → `file` or `ext:<pkg>` | Static `import`, dynamic `import()`, `require()`, or re-export source |
| `exports` | `file` → `sym` or `file` → `file` | Named/default exports and barrel re-exports (`export { x } from`, `export * from`) |
| `calls` | `sym`/`file` → `sym` | Direct, `this.`, imported, or re-exported function/method invocation |
| `instantiates` | `sym`/`file` → `class` | `new ClassName()` (unwrapping generic arguments) |
| `extends` | `class`/`interface` → `class`/`interface` | Superclass or superinterface inheritance (unwrapping generic arguments) |
| `implements` | `class` → `interface`/`type` | Interface/type implementation (unwrapping generic arguments) |
| `decorates` | `class`/`method`/`property` → `sym` | `@Decorator` / `@Decorator(...)` application |
| `references` | `sym` → `sym` | Type annotations, `as`/`satisfies`, enum member reads, value/callback refs |

## 4. Compact `unresolved[]`

Non-builtin in-repo references that could not be resolved to a `file:`/`sym:` node (or `ext:` import) are recorded compactly as `{ source, name, kind, line }`. During `sync`, unresolved entries are re-evaluated in memory alongside re-parsed files.

## 5. Connecting Separate LLM Enrichment via `id`

Downstream enrichment lives in its own file keyed by `node.id` and tracks `ast_hash` against `node.hash`:

```json
{
  "graph": "ai-docs/code_graph.json",
  "nodes": {
    "sym:src/orders/create.ts#OrderService.create:method": {
      "ast_hash": "<copy of node.hash>",
      "summary": "Validates input and persists an order."
    }
  }
}
```

* Line shift only → `id` and `hash` unchanged (enrichment stays fresh).
* Body edit → `node.hash !== ast_hash` (mark stale and walk incoming `edges[]` for impact).
* Deletion → `id` absent from `nodes[]` (prune or mark orphaned).

