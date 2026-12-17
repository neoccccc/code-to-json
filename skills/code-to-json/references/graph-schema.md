# `code_graph.json` Schema & Relationship Model (v0.4)

Canonical format for the lean TypeScript AST graph (`version: "0.4"`), built for graph traversal and decoupled downstream enrichment.

* Formal JSON Schema: [code_graph.schema.json](./code_graph.schema.json)

## 1. Stable Node IDs

IDs are deterministic, human-readable, and **line-shift tolerant** (moving a symbol up or down in a file preserves both `id` and `hash`):

| Entity | Format | Examples |
| :--- | :--- | :--- |
| **File** | `file:<posix-rel-path>` | `file:src/orders/create.ts` |
| **Symbol** | `sym:<posix-rel-path>#<qualified_name>:<kind>[@<n>]` | `sym:src/orders/create.ts#OrderService.create:method`, `sym:src/types.ts#OrderStore.save:method`, `sym:src/types.ts#OrderStatus.PENDING:enum_member` |
| **External target** | `ext:<module-specifier>` *(on `imports` edges only)* | `ext:zod`, `ext:node:fs`, `ext:@aws-sdk/client-s3` |

## 2. Node Kinds & Optional Metadata (`nodes[]`)

All optional fields are **omitted when empty or false** to keep JSON compact.

* **File node** (`kind: "file"`): `id`, `kind`, `name`, `path`, `language` (`"typescript"` or `"tsx"`), `lines: [1, end]`, `hash` (file SHA-256), plus optional `docstring`, `generated: true`, `has_parse_error: true`.
* **Symbol node**: `id`, `kind`, `name`, `qualified_name`, `path`, `lines: [start, end]`, `hash` (whitespace-normalized span SHA-256), `exported`, plus optional:
  * `signature` (1-line header)
  * `modifiers` (`abstract`, `ambient`, `async`, `generator`, `private`, `protected`, `public`, `readonly`, `static`)
  * `type_parameters` (`string[]`, e.g. `["T extends Base", "E = Error"]`)
  * `params` (`[{ name, type?, optional?, rest? }]` on callables)
  * `return_type` (`string` on functions/methods)
  * `type` (`string` on properties/constants/variables)
  * `decorators` (`string[]`, preserving external decorators like `@Injectable()` even without in-repo `decorates` edges)
  * `docstring` (cleaned leading JSDoc/comment prose)
* **Supported `kind` values (13)**: `class`, `interface`, `type`, `enum`, `enum_member`, `namespace`, `function`, `method`, `constructor`, `property`, `constant`, `variable`, `component`.
* **Member granularity**: Interface `property_signature`/`method_signature`, object/intersection `type` alias members, class fields/methods/constructors, **constructor parameter properties**, destructured exported declarations, object-literal methods, and `enum` members are emitted as child nodes with `contains` edges.

## 3. Typed Edges (`edges[]`, 12 Kinds)

Sorted and deduplicated by `(source, target, kind, line)`:

| `kind` | Source → Target | Meaning |
| :--- | :--- | :--- |
| `contains` | `file` → sym; parent sym → member | Structural containment hierarchy |
| `imports` | `file` → `file` or `ext:<pkg>` | Static `import`, dynamic `import()`, `require()`, re-export source, or workspace package import |
| `exports` | `file` → `sym` or `file` → `file` | Named/default exports and barrel re-exports (`export { x } from`, `export * from`) |
| `calls` | `sym`/`file` → `sym` | Direct, `this.`, `super.`, `this.field.`, typed-local/parameter receiver, chained `new`/`call()`, imported, re-exported, or JSX invocation |
| `instantiates` | `sym`/`file` → `class` | `new ClassName()` (unwrapping generic arguments) |
| `extends` | `class`/`interface` → `class`/`interface` | Superclass or superinterface inheritance (unwrapping generic arguments) |
| `implements` | `class` → `interface`/`type` | Interface/type implementation (unwrapping generic arguments) |
| `overrides` | class `method` → base class / interface `method` | Method overriding a superclass method or implementing an interface/type contract method |
| `decorates` | `class`/`method`/`property` → `sym` | In-repo `@Decorator` application |
| `returns` | `function`/`method` → type `sym` | Type referenced in callable return type annotation |
| `type_of` | `property`/`constant`/`variable`/`callable` → type `sym` | Type referenced in property/variable/parameter type annotation |
| `references` | `sym` → `sym` | Body value reads, `as`/`satisfies`, enum member reads, type alias RHS, callback refs |

## 4. Compact `unresolved[]`

Non-builtin in-repo references that could not be resolved to a `file:`/`sym:` node (or `ext:` import) are recorded compactly as `{ source, name, kind, line }`.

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
