# Incremental PR Sync & Multi-Repo Linking Workflows

## 1. Incremental PR Updates (`fact-cli sync`)

When commits or PR changes land in an already-indexed repository, never regenerate `fact_index.json` from scratch. Run `fact-cli sync` so unchanged descriptions and manual cross-repo links are preserved:

```bash
node <skill_dir>/scripts/fact-cli.mjs sync --repo <repo_root> --index <fact_index.json>
```

### How `sync` Works Deterministically
1. **File Diffing & Rename Preservation**:
   * Compares each current file's `sha256` against the existing `files[]` table (handling squashed/rebased commits cleanly even if git history changed).
   * If a file was renamed without content changes (matching `sha256`), existing file `summary` and symbol `summary` values are migrated to the new path and `sym:` IDs.
2. **Line-Shift-Tolerant Symbol Matching (`hash`)**:
   * Re-parses only added/modified JS files with `web-tree-sitter`.
   * Each symbol's `hash` is computed over whitespace-normalized source text of that symbol's AST node.
   * If a helper at the top of a file is edited and 20 functions below it shift down by 15 lines without changing their code, their `hash` still matches: `sync` updates `lines: [newStart, newEnd]` automatically and keeps `stale: false` and `summary` intact.
   * Only symbols whose `hash` actually changed (or newly added symbols) are marked `stale: true`.
3. **Fact Staleness Propagation**:
   * Any `fact` whose `sources[]` references:
     * a deleted `file:` or `sym:` ID,
     * a modified `sym:` ID (`stale: true`), or
     * a modified non-code file / overlapping changed line span
     is marked `stale: true` with a concrete `stale_reason` (e.g., `"symbol_changed: sym:src/handler.js#run:function"` or `"file_deleted: file:src/old.js"`).
4. **Targeted Agent Update**:
   * Run `fact-cli todo --index <fact_index.json>` to list **only** `stale` or newly added files, symbols, and facts.
   * Read the changed code, submit a minimal JSON patch via `fact-cli patch`, and verify with `fact-cli validate --strict`.
   * Untouched entries keep their exact order and content, producing minimal, merge-conflict-free Git diffs.

---

## 2. Multi-Repo Linking (`fact-cli link`)

Each repository maintains its own `fact_index.json` independently. When multiple repositories depend on each other (shared packages, custom CDK constructs, Lambda invocations, HTTP APIs, queues/SNS topics), run `fact-cli link` across their indexes:

```bash
node <skill_dir>/scripts/fact-cli.mjs link /path/to/repo-a/fact_index.json /path/to/repo-b/fact_index.json /path/to/repo-c/fact_index.json
```

### How `link` Connects Repositories Generically
1. **Package Dependencies (`repo.dependencies` <-> `repo.packages`)**:
   * Matches `dependencies[].name` in Repo A against `packages[].name` in Repo C and populates `resolved_repo: "<repo-c-id>"`.
2. **Boundary Interface Matching (`provider` <-> `consumer` `identifiers`)**:
   * Compares `facts[]` with `category: "interface"` across different repos:
     * `consumer.data.identifiers` ∩ `provider.data.identifiers` ≠ ∅ -> adds `{ repo, target_id, relation: "consumes_from" / "provided_to", origin: "linked" }` to `links[]`.
     * `consumer.data.callback_identifiers` ∩ `provider.data.identifiers` ≠ ∅ -> adds `{ repo, target_id, relation: "async_callback_to" / "async_callback_from", origin: "linked" }` (closing async third-party callback loops).
3. **Preserving Out-of-Band / Manual Links**:
   * When an external system (e.g. a third-party vendor configured via web dashboard or an external API gateway path rewrite) leaves no shared identifier string in code, add a link via `fact-cli patch` with `"origin": "manual"`.
   * Both `fact-cli sync` and `fact-cli link` preserve `"origin": "manual"` links unless the owning fact is explicitly deleted.
