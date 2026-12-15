import fs from 'node:fs';
import path from 'node:path';
import {
  DOC_LOCK_SCHEMA_VERSION,
  compareStrings,
  hashCanonical,
  readJsonFile,
  sha256Text,
  uniqueSorted,
} from './canonical.mjs';
import { extractManualBlocksForInstances, mergeManualBlocks } from './manual-blocks.mjs';
import { renderDeterministicSection } from './render-deterministic.mjs';
import { interpolateRepoName, selectContractInstances } from './selector.mjs';
import { lintContract } from './validate-lint.mjs';

const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;

const RAW_ID_PATTERNS = [
  { label: 'file: ID', regex: /(?:^|[\s`'"(\[{])file:[A-Za-z0-9._\/-]+/ },
  { label: 'sym: ID', regex: /(?:^|[\s`'"(\[{])sym:[^\s"'`,;()\]}]+/ },
  { label: 'fact: ID', regex: /(?:^|[\s`'"(\[{])fact:[a-z][a-z0-9-]*:[a-z0-9]+(?:-[a-z0-9]+)*/ },
];

function toPosixRelative(fromDir, targetPath) {
  if (!targetPath) return null;
  const rel = path.relative(path.resolve(fromDir), path.resolve(targetPath));
  return rel ? rel.split(path.sep).join('/') : '.';
}

export function inferRepoRootFromIndex(indexPath) {
  const dir = path.dirname(path.resolve(indexPath));
  return path.basename(dir) === 'ai-docs' ? path.dirname(dir) : dir;
}

function defaultGeneratedDocRelPath(contractDefaultPath) {
  const normalized = String(contractDefaultPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  if (normalized.startsWith('ai-docs/generated/')) {
    return normalized;
  }
  const base = path.posix.basename(normalized || 'CUSTOM.md');
  return path.posix.join('ai-docs', 'generated', base);
}

export function resolveDocPaths({ contract, indexPath, outPath, lockPath, repoRoot }) {
  const resolvedRepoRoot = path.resolve(
    repoRoot || (indexPath ? inferRepoRootFromIndex(indexPath) : process.cwd())
  );
  const resolvedOut = outPath
    ? path.resolve(outPath)
    : path.resolve(resolvedRepoRoot, defaultGeneratedDocRelPath(contract.output.default_path));
  const resolvedLock = lockPath
    ? path.resolve(lockPath)
    : path.resolve(resolvedRepoRoot, 'ai-docs', '.doc-contracts', `${contract.id}.lock.json`);

  return {
    repoRoot: resolvedRepoRoot,
    outPath: resolvedOut,
    lockPath: resolvedLock,
    relativeOutPath: toPosixRelative(resolvedRepoRoot, resolvedOut),
  };
}

function stripFencedCodeAndComments(markdown) {
  const lines = markdown.split(/\r?\n/);
  const kept = [];
  let fenceState = null;

  for (const line of lines) {
    const m = line.match(FENCE_RE);
    if (m) {
      const char = m[2][0];
      const len = m[2].length;
      const info = m[3].trim();
      if (!fenceState) {
        fenceState = { char, len };
        continue;
      }
      if (char === fenceState.char && len >= fenceState.len && info === '') {
        fenceState = null;
        continue;
      }
    }
    if (!fenceState) {
      kept.push(line);
    }
  }

  return kept.join('\n').replace(/<!--[\s\S]*?-->/g, ' ');
}

function checkBalancedCodeFences(markdown) {
  const lines = markdown.split(/\r?\n/);
  let fenceState = null;
  for (const line of lines) {
    const m = line.match(FENCE_RE);
    if (!m) continue;
    const char = m[2][0];
    const len = m[2].length;
    const info = m[3].trim();
    if (!fenceState) {
      fenceState = { char, len };
    } else if (char === fenceState.char && len >= fenceState.len && info === '') {
      fenceState = null;
    }
  }
  return fenceState === null;
}

function extractHeadingsOutsideFences(markdown) {
  const lines = markdown.split(/\r?\n/);
  const headings = [];
  let fenceState = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(FENCE_RE);
    if (m) {
      const char = m[2][0];
      const len = m[2].length;
      const info = m[3].trim();
      if (!fenceState) {
        fenceState = { char, len };
        continue;
      }
      if (char === fenceState.char && len >= fenceState.len && info === '') {
        fenceState = null;
        continue;
      }
    }
    if (fenceState) continue;
    const hm = line.match(HEADING_RE);
    if (hm) {
      headings.push({ line: i + 1, level: hm[1].length, text: hm[2].trim() });
    }
  }
  return headings;
}

function normalizeTableHeader(cell) {
  return String(cell || '')
    .trim()
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split(/(?<!\\)\|/).map((c) => c.trim());
}

function extractGfmTableHeaders(markdown) {
  const lines = markdown.split(/\r?\n/);
  const tables = [];
  let fenceState = null;

  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i];
    const m = line.match(FENCE_RE);
    if (m) {
      const char = m[2][0];
      const len = m[2].length;
      const info = m[3].trim();
      if (!fenceState) {
        fenceState = { char, len };
        continue;
      }
      if (char === fenceState.char && len >= fenceState.len && info === '') {
        fenceState = null;
        continue;
      }
    }
    if (fenceState) continue;

    const nextLine = lines[i + 1];
    if (line.includes('|') && TABLE_SEP_RE.test(nextLine.trim())) {
      const headers = splitTableRow(line).map(normalizeTableHeader);
      const sepCols = splitTableRow(nextLine);
      if (headers.length > 0 && headers.length === sepCols.length) {
        tables.push(headers);
      }
    }
  }

  return tables;
}

function extractMermaidBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let active = null;

  for (const line of lines) {
    const m = line.match(FENCE_RE);
    if (!active) {
      if (m && m[2][0] === '`' && /^mermaid(?:\s|$)/i.test(m[3].trim())) {
        active = { len: m[2].length, lines: [] };
      }
      continue;
    }

    if (m && m[2][0] === '`' && m[2].length >= active.len && m[3].trim() === '') {
      blocks.push(active.lines);
      active = null;
      continue;
    }
    active.lines.push(line);
  }

  return blocks;
}

function getMermaidDirective(blockLines) {
  let idx = 0;
  // Skip leading blank/comment lines
  while (idx < blockLines.length) {
    const t = blockLines[idx].trim();
    if (!t || t.startsWith('%%')) {
      idx += 1;
    } else {
      break;
    }
  }
  // Skip optional YAML frontmatter (`--- ... ---`)
  if (idx < blockLines.length && blockLines[idx].trim() === '---') {
    idx += 1;
    while (idx < blockLines.length && blockLines[idx].trim() !== '---') {
      idx += 1;
    }
    if (idx < blockLines.length && blockLines[idx].trim() === '---') {
      idx += 1;
    }
  }
  while (idx < blockLines.length) {
    const t = blockLines[idx].trim();
    if (t && !t.startsWith('%%')) {
      return t;
    }
    idx += 1;
  }
  return '';
}

function matchesMermaidType(directive, requiredType) {
  if (!directive) return false;
  if (requiredType === 'flowchart') {
    return /^(?:flowchart|graph)\b/.test(directive);
  }
  const escaped = requiredType.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}\\b`).test(directive);
}

/**
 * Validates synthesized section content, Level 2 focus bindings, format constraints,
 * heading nesting, balanced code fences, and lockfile_only ID hygiene.
 */
export function validateSynthesizedContent({ section, instance, submission, provenance }) {
  const errors = [];
  const warnings = [];

  if (!submission || typeof submission !== 'object' || Array.isArray(submission)) {
    return {
      ok: false,
      errors: [`Section '${instance.instance_id}': submission must be an object.`],
      warnings,
      effectiveStatus: instance.status,
      effectiveContent: '',
      focusSelectedIds: [],
      focusExcludedIds: [],
      proseWordCount: 0,
    };
  }

  const matchedSet = new Set(instance.matched_ids || []);
  let focusSelectedIds = [];
  let focusExcludedIds = [];
  let effectiveStatus = 'ready';

  if (instance.needs_focus_binding) {
    if (!Array.isArray(submission.focus_selected_ids)) {
      errors.push(
        `Section '${instance.instance_id}': focus_selected_ids array is required because the contract defines focus.`
      );
    } else {
      for (const id of submission.focus_selected_ids) {
        if (typeof id !== 'string' || !matchedSet.has(id)) {
          errors.push(
            `Section '${instance.instance_id}': focus_selected_ids contains unknown or unselected ID '${id}'.`
          );
        }
      }
      focusSelectedIds = uniqueSorted(submission.focus_selected_ids);

      if (submission.focus_excluded_ids !== undefined) {
        if (!Array.isArray(submission.focus_excluded_ids)) {
          errors.push(
            `Section '${instance.instance_id}': focus_excluded_ids must be an array when provided.`
          );
        } else {
          for (const id of submission.focus_excluded_ids) {
            if (typeof id !== 'string' || !matchedSet.has(id)) {
              errors.push(
                `Section '${instance.instance_id}': focus_excluded_ids contains unknown or unselected ID '${id}'.`
              );
            }
          }
          focusExcludedIds = uniqueSorted(submission.focus_excluded_ids);
        }
      }

      const selectedSet = new Set(focusSelectedIds);
      for (const ex of focusExcludedIds) {
        if (selectedSet.has(ex)) {
          errors.push(
            `Section '${instance.instance_id}': ID '${ex}' cannot appear in both focus_selected_ids and focus_excluded_ids.`
          );
        }
      }

      if (errors.length === 0 && focusSelectedIds.length === 0) {
        if (section.on_empty === 'omit') {
          effectiveStatus = 'omitted_empty';
          return {
            ok: true,
            errors: [],
            warnings,
            effectiveStatus,
            effectiveContent: '',
            focusSelectedIds,
            focusExcludedIds,
            proseWordCount: 0,
          };
        }
        if (section.on_empty === 'placeholder') {
          effectiveStatus = 'placeholder_empty';
          const placeholder = (instance.empty_message || section.empty_message || '').trim();
          return {
            ok: true,
            errors: [],
            warnings,
            effectiveStatus,
            effectiveContent: placeholder,
            focusSelectedIds,
            focusExcludedIds,
            proseWordCount: 0,
          };
        }
        errors.push(
          `Section '${instance.instance_id}': focus_selected_ids cannot be empty when on_empty='error'.`
        );
      }
    }
  } else {
    if (submission.focus_selected_ids !== undefined) {
      warnings.push(
        `Section '${instance.instance_id}': focus_selected_ids ignored because section has no focus rule.`
      );
    }
  }

  const rawContent = typeof submission.content === 'string' ? submission.content.trim() : '';
  if (!rawContent) {
    errors.push(`Section '${instance.instance_id}': content must be a non-empty string.`);
  }

  let proseWordCount = 0;

  if (rawContent) {
    if (!checkBalancedCodeFences(rawContent)) {
      errors.push(`Section '${instance.instance_id}': unclosed Markdown code fence.`);
    }

    if (/\{\{(?:repo\.name|group)\}\}/.test(rawContent)) {
      errors.push(
        `Section '${instance.instance_id}': content contains unresolved template placeholder ({{repo.name}} or {{group}}).`
      );
    }

    const headings = extractHeadingsOutsideFences(rawContent);
    for (const h of headings) {
      if (h.level <= section.level) {
        errors.push(
          `Section '${instance.instance_id}': heading level ${h.level} ('${h.text}') at line ${h.line} must be deeper than section level ${section.level}.`
        );
      }
    }

    const proseOnly = stripFencedCodeAndComments(rawContent);
    const words = proseOnly.trim() ? proseOnly.trim().split(/\s+/) : [];
    proseWordCount = words.length;

    if (section.format?.max_words !== undefined && proseWordCount > section.format.max_words) {
      errors.push(
        `Section '${instance.instance_id}': prose word count (${proseWordCount}) exceeds format.max_words (${section.format.max_words}).`
      );
    }

    if (Array.isArray(section.format?.required_table_columns)) {
      const requiredCols = section.format.required_table_columns.map(normalizeTableHeader);
      const tables = extractGfmTableHeaders(rawContent);
      const hasMatch = tables.some((hdrs) =>
        requiredCols.every((req) => hdrs.includes(req))
      );
      if (!hasMatch) {
        errors.push(
          `Section '${instance.instance_id}': missing required GFM table with columns [${section.format.required_table_columns.join(', ')}].`
        );
      }
    }

    if (section.format?.required_mermaid) {
      const mermaidBlocks = extractMermaidBlocks(rawContent);
      const expected = section.format.required_mermaid;
      const hasMermaid = mermaidBlocks.some((blk) =>
        matchesMermaidType(getMermaidDirective(blk), expected)
      );
      if (!hasMermaid) {
        errors.push(
          `Section '${instance.instance_id}': missing required Mermaid '${expected}' diagram block.`
        );
      }
    }

    if (provenance === 'lockfile_only') {
      const commentFree = rawContent.replace(/<!--[\s\S]*?-->/g, ' ');
      for (const pat of RAW_ID_PATTERNS) {
        const match = commentFree.match(pat.regex);
        if (match) {
          errors.push(
            `Section '${instance.instance_id}': raw ${pat.label} ('${match[0].trim()}') is forbidden in Markdown when output.provenance='lockfile_only'.`
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    effectiveStatus,
    effectiveContent: rawContent,
    focusSelectedIds,
    focusExcludedIds,
    proseWordCount,
  };
}

function getProgress(lock) {
  const order = lock?.instance_order || [];
  let ready = 0;
  let pending = 0;
  let omitted = 0;
  let placeholder = 0;

  for (const id of order) {
    const inst = lock.instances[id];
    if (!inst) continue;
    if (inst.stale) {
      pending += 1;
    } else if (inst.status === 'omitted_empty') {
      omitted += 1;
    } else if (inst.status === 'placeholder_empty') {
      placeholder += 1;
    } else {
      ready += 1;
    }
  }

  return {
    total_instances: order.length,
    ready,
    omitted_empty: omitted,
    placeholder_empty: placeholder,
    pending,
    complete: pending === 0,
  };
}

function computeRecommendedShards(pendingEntries) {
  const pendingTokens = pendingEntries.reduce((acc, e) => acc + (e.estimated_tokens || 0), 0);
  if (pendingEntries.length >= 4 && pendingTokens > 12000) {
    return Math.max(
      1,
      Math.min(4, Math.ceil(pendingTokens / 10000), Math.floor(pendingEntries.length / 2))
    );
  }
  return 1;
}

/**
 * Evaluates the contract against fact_index.json, renders deterministic sections,
 * reuses unchanged synthesized sections from existing lockfile, and flags changed/new
 * synthesized sections as stale.
 */
export function prepareDocument({
  contract,
  contractPath = null,
  index,
  siblingIndexes = [],
  existingLock = null,
  existingMarkdown = null,
  outPath = null,
  lockPath = null,
  repoRoot = null,
  force = false,
}) {
  const sel = selectContractInstances(contract, index, { siblingIndexes });
  if (!sel.ok) {
    return {
      ok: false,
      errors: sel.errors,
      warnings: sel.warnings,
      lock: null,
    };
  }

  const paths = resolveDocPaths({
    contract,
    indexPath: null,
    outPath,
    lockPath,
    repoRoot: repoRoot || process.cwd(),
  });

  const manualBlocksMap = extractManualBlocksForInstances(existingMarkdown, sel.instances);

  const lock = {
    schema_version: DOC_LOCK_SCHEMA_VERSION,
    contract_id: sel.contract_id,
    contract_hash: sel.contract_hash,
    contract_path: contractPath ? toPosixRelative(paths.repoRoot, contractPath) : null,
    repo_id: sel.repo_id,
    index_snapshot: {
      commit: index.snapshot?.commit ?? null,
      dirty: Boolean(index.snapshot?.dirty),
      generated_at: index.snapshot?.generated_at ?? null,
    },
    taxonomy_hash: index.taxonomy?.hash ?? null,
    output_path: paths.relativeOutPath,
    provenance: contract.output.provenance,
    updated_at: new Date().toISOString(),
    assembled_at: existingLock?.assembled_at ?? null,
    output_sha256: existingLock?.output_sha256 ?? null,
    instance_order: sel.instances.map((i) => i.instance_id),
    instances: {},
  };

  let deterministicRendered = 0;
  let synthesizedReused = 0;
  let synthesizedPending = 0;
  let omittedEmpty = 0;
  let placeholderEmpty = 0;
  const pendingList = [];

  for (const inst of sel.instances) {
    const baseEntry = {
      instance_id: inst.instance_id,
      section_id: inst.section_id,
      group: inst.group,
      display_group: inst.display_group,
      heading: inst.heading,
      level: inst.level,
      mode: inst.mode,
      on_empty: inst.on_empty,
      allow_manual_blocks: inst.allow_manual_blocks,
      status: inst.status,
      section_hash: inst.section_hash,
      input_hash: inst.input_hash,
      matched_ids: inst.matched_ids,
      needs_focus_binding: inst.needs_focus_binding,
      focus_selected_ids: null,
      focus_excluded_ids: null,
      estimated_tokens: inst.estimated_tokens,
      stale: false,
      stale_reason: null,
      content: '',
      content_hash: sha256Text(''),
    };

    if (inst.status === 'omitted_empty') {
      omittedEmpty += 1;
      lock.instances[inst.instance_id] = baseEntry;
      continue;
    }

    if (inst.status === 'placeholder_empty') {
      placeholderEmpty += 1;
      const rendered = renderDeterministicSection(inst.section, inst, { index });
      baseEntry.content = rendered;
      baseEntry.content_hash = sha256Text(rendered);
      lock.instances[inst.instance_id] = baseEntry;
      continue;
    }

    if (inst.mode === 'deterministic') {
      deterministicRendered += 1;
      const rendered = renderDeterministicSection(inst.section, inst, { index });
      baseEntry.content = rendered;
      baseEntry.content_hash = sha256Text(rendered);
      lock.instances[inst.instance_id] = baseEntry;
      continue;
    }

    // Synthesized & ready
    const prev = existingLock?.instances?.[inst.instance_id];
    const hasReusableContent =
      prev &&
      (prev.status === 'ready'
        ? typeof prev.content === 'string' && prev.content.trim().length > 0
        : ['omitted_empty', 'placeholder_empty'].includes(prev.status) && inst.needs_focus_binding);

    const canReuse =
      !force &&
      prev &&
      prev.section_hash === inst.section_hash &&
      prev.input_hash === inst.input_hash &&
      prev.stale === false &&
      hasReusableContent;

    if (canReuse) {
      synthesizedReused += 1;
      baseEntry.status = prev.status;
      baseEntry.content = prev.content || '';
      baseEntry.content_hash = prev.content_hash || sha256Text(baseEntry.content);
      baseEntry.focus_selected_ids = prev.focus_selected_ids ?? null;
      baseEntry.focus_excluded_ids = prev.focus_excluded_ids ?? null;
      lock.instances[inst.instance_id] = baseEntry;
    } else {
      synthesizedPending += 1;
      let staleReason = 'new_instance';
      if (force) {
        staleReason = 'force_regenerate';
      } else if (prev) {
        if (prev.section_hash !== inst.section_hash) {
          staleReason = 'contract_section_changed';
        } else if (prev.input_hash !== inst.input_hash) {
          staleReason = 'inputs_changed';
        } else {
          staleReason = 'missing_content';
        }
      }

      baseEntry.stale = true;
      baseEntry.stale_reason = staleReason;
      if (prev) {
        baseEntry.existing_content = prev.content ?? null;
        baseEntry.existing_focus_selected_ids = prev.focus_selected_ids ?? null;
        baseEntry.existing_focus_excluded_ids = prev.focus_excluded_ids ?? null;
      }
      lock.instances[inst.instance_id] = baseEntry;
      pendingList.push({
        instance_id: inst.instance_id,
        heading: inst.heading,
        stale_reason: staleReason,
        estimated_tokens: inst.estimated_tokens,
        has_manual_blocks: (manualBlocksMap.get(inst.instance_id) || []).length > 0,
      });
    }
  }

  const recommendedShards = computeRecommendedShards(pendingList);

  return {
    ok: true,
    contract_id: sel.contract_id,
    contract_hash: sel.contract_hash,
    output_path: paths.outPath,
    lock_path: paths.lockPath,
    provenance: contract.output.provenance,
    index_stale_count: sel.index_stale_count,
    counts: {
      total_instances: sel.instances.length,
      deterministic_rendered: deterministicRendered,
      synthesized_reused: synthesizedReused,
      synthesized_pending: synthesizedPending,
      omitted_empty: omittedEmpty,
      placeholder_empty: placeholderEmpty,
    },
    recommended_shards: recommendedShards,
    pending_instances: pendingList,
    progress: getProgress(lock),
    warnings: sel.warnings,
    lock,
  };
}

function parseShardSpec(shardSpec) {
  const m = String(shardSpec || '').match(/^(\d+)\/(\d+)$/);
  if (!m) {
    throw new Error(`Invalid --shard '${shardSpec}': expected '<k>/<N>' (1-based).`);
  }
  const k = Number.parseInt(m[1], 10);
  const n = Number.parseInt(m[2], 10);
  if (n < 1 || k < 1 || k > n) {
    throw new Error(`Invalid --shard '${shardSpec}': require 1 <= k <= N.`);
  }
  return { k, n };
}

function partitionBalancedShards(items, shardCount) {
  const bins = Array.from({ length: shardCount }, () => ({ weight: 0, items: [] }));
  const indexed = items.map((item, idx) => ({ item, idx, weight: item.estimated_tokens || 1 }));
  indexed.sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    return a.idx - b.idx;
  });

  for (const entry of indexed) {
    let bestBin = bins[0];
    for (let i = 1; i < bins.length; i += 1) {
      if (bins[i].weight < bestBin.weight) {
        bestBin = bins[i];
      }
    }
    bestBin.weight += entry.weight;
    bestBin.items.push(entry);
  }

  for (const bin of bins) {
    bin.items.sort((a, b) => a.idx - b.idx);
  }
  return bins.map((b) => b.items.map((x) => x.item));
}

/**
 * Returns pending synthesized section instances hydrated with live fact_index.json
 * payloads, format instructions, focus constraints, and preserved manual blocks.
 */
export function buildTodoBatch({
  contract,
  index,
  siblingIndexes = [],
  lock,
  existingMarkdown = null,
  instanceId = null,
  limit = null,
  maxTokens = 12000,
  shard = null,
}) {
  if (!lock || lock.schema_version !== DOC_LOCK_SCHEMA_VERSION) {
    return {
      ok: false,
      errors: ['Lockfile missing or invalid. Run `doc-cli.mjs prepare` first.'],
    };
  }

  const sel = selectContractInstances(contract, index, { siblingIndexes });
  if (!sel.ok) {
    return { ok: false, errors: sel.errors, warnings: sel.warnings };
  }

  if (lock.contract_hash !== sel.contract_hash) {
    return {
      ok: false,
      errors: ['Contract changed since last `prepare`; re-run `doc-cli.mjs prepare` first.'],
    };
  }

  const selMap = new Map(sel.instances.map((i) => [i.instance_id, i]));
  const manualBlocksMap = extractManualBlocksForInstances(existingMarkdown, sel.instances);

  let pending = [];
  for (const id of lock.instance_order || []) {
    const lockEntry = lock.instances?.[id];
    const fresh = selMap.get(id);
    if (!lockEntry || !fresh) {
      return {
        ok: false,
        errors: [`Lockfile out of sync at '${id}'; re-run \`doc-cli.mjs prepare\` first.`],
      };
    }
    if (lockEntry.stale && lockEntry.mode === 'synthesized') {
      pending.push({ lockEntry, fresh });
    }
  }

  if (instanceId) {
    const found = pending.find((p) => p.lockEntry.instance_id === instanceId);
    if (!found) {
      const existsInLock = Boolean(lock.instances?.[instanceId]);
      return {
        ok: false,
        errors: [
          existsInLock
            ? `Section instance '${instanceId}' is not pending synthesis.`
            : `Unknown section instance '${instanceId}'.`,
        ],
      };
    }
    pending = [found];
  } else if (shard) {
    const { k, n } = parseShardSpec(shard);
    const shards = partitionBalancedShards(
      pending.map((p) => ({ ...p, estimated_tokens: p.fresh.estimated_tokens })),
      n
    );
    pending = shards[k - 1] || [];
  }

  const selected = [];
  let runningTokens = 0;
  for (const entry of pending) {
    if (limit !== null && selected.length >= limit) break;
    const est = entry.fresh.estimated_tokens || 0;
    if (selected.length > 0 && maxTokens !== null && runningTokens + est > maxTokens) {
      break;
    }
    runningTokens += est;

    const { lockEntry, fresh } = entry;
    selected.push({
      instance_id: fresh.instance_id,
      section_id: fresh.section_id,
      heading: fresh.heading,
      level: fresh.level,
      group: fresh.group,
      display_group: fresh.display_group,
      on_empty: fresh.on_empty,
      empty_message: fresh.empty_message,
      allow_manual_blocks: fresh.allow_manual_blocks,
      stale_reason: lockEntry.stale_reason,
      needs_focus_binding: fresh.needs_focus_binding,
      focus: fresh.section.focus || null,
      format: fresh.section.format,
      allowed_ids: fresh.matched_ids,
      existing_content: lockEntry.existing_content ?? null,
      existing_focus_selected_ids: lockEntry.existing_focus_selected_ids ?? null,
      existing_focus_excluded_ids: lockEntry.existing_focus_excluded_ids ?? null,
      existing_manual_blocks: (manualBlocksMap.get(fresh.instance_id) || []).map((b) => b.raw),
      estimated_tokens: est,
      data: fresh.payload,
    });
  }

  return {
    ok: true,
    contract_id: sel.contract_id,
    provenance: contract.output.provenance,
    shard: shard || null,
    progress: getProgress(lock),
    count: selected.length,
    estimated_tokens: runningTokens,
    items: selected,
    warnings: sel.warnings,
  };
}

/**
 * Validates and commits synthesized section outputs into the lockfile.
 */
export function applySectionPatch({
  contract,
  index,
  siblingIndexes = [],
  lock,
  patchData,
  partial = false,
  dryRun = false,
}) {
  if (!lock || lock.schema_version !== DOC_LOCK_SCHEMA_VERSION) {
    return {
      ok: false,
      applied: [],
      errors: ['Lockfile missing or invalid. Run `doc-cli.mjs prepare` first.'],
      warnings: [],
      progress: null,
      lock,
    };
  }

  if (!patchData || typeof patchData !== 'object' || !patchData.sections || typeof patchData.sections !== 'object' || Array.isArray(patchData.sections)) {
    return {
      ok: false,
      applied: [],
      errors: ['Patch input must be an object with a `sections` map keyed by instance_id.'],
      warnings: [],
      progress: getProgress(lock),
      lock,
    };
  }

  const sel = selectContractInstances(contract, index, { siblingIndexes });
  if (!sel.ok) {
    return {
      ok: false,
      applied: [],
      errors: sel.errors,
      warnings: sel.warnings,
      progress: getProgress(lock),
      lock,
    };
  }

  if (lock.contract_hash !== sel.contract_hash) {
    return {
      ok: false,
      applied: [],
      errors: ['Contract changed since last `prepare`; re-run `doc-cli.mjs prepare` first.'],
      warnings: sel.warnings,
      progress: getProgress(lock),
      lock,
    };
  }

  const selMap = new Map(sel.instances.map((i) => [i.instance_id, i]));
  const nextLock = structuredClone(lock);
  const errors = [];
  const warnings = [...sel.warnings];
  const pendingValidUpdates = [];

  for (const [instId, submission] of Object.entries(patchData.sections)) {
    const lockEntry = nextLock.instances?.[instId];
    const fresh = selMap.get(instId);

    if (!lockEntry || !fresh) {
      errors.push(`Unknown section instance_id '${instId}'.`);
      continue;
    }
    if (fresh.mode !== 'synthesized') {
      errors.push(`Section '${instId}' is deterministic and cannot be patched.`);
      continue;
    }

    const validation = validateSynthesizedContent({
      section: fresh.section,
      instance: fresh,
      submission,
      provenance: contract.output.provenance,
    });
    warnings.push(...validation.warnings);

    if (!validation.ok) {
      errors.push(...validation.errors);
      continue;
    }

    pendingValidUpdates.push({ instId, validation });
  }

  const applied = [];
  if (partial || errors.length === 0) {
    for (const { instId, validation } of pendingValidUpdates) {
      const entry = nextLock.instances[instId];
      entry.status = validation.effectiveStatus;
      entry.content = validation.effectiveContent;
      entry.content_hash = sha256Text(validation.effectiveContent);
      entry.focus_selected_ids =
        entry.needs_focus_binding ? validation.focusSelectedIds : null;
      entry.focus_excluded_ids =
        entry.needs_focus_binding ? validation.focusExcludedIds : null;
      entry.stale = false;
      entry.stale_reason = null;
      delete entry.existing_content;
      delete entry.existing_focus_selected_ids;
      delete entry.existing_focus_excluded_ids;
      applied.push(instId);
    }
    nextLock.updated_at = new Date().toISOString();
  }

  const finalLock = dryRun ? lock : nextLock;
  const progress = getProgress(nextLock);

  return {
    ok: errors.length === 0,
    dry_run: dryRun,
    applied: applied.sort(compareStrings),
    errors,
    warnings: uniqueSorted(warnings),
    progress,
    lock: finalLock,
  };
}

function makeFootnoteId(instanceId) {
  return String(instanceId)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Assembles the final Markdown document from a complete lockfile, preserving
 * manual blocks from any existing Markdown file and applying the configured
 * provenance style.
 */
export function assembleDocument({ contract, index, lock, existingMarkdown = null }) {
  if (!lock || lock.schema_version !== DOC_LOCK_SCHEMA_VERSION) {
    return {
      ok: false,
      errors: ['Lockfile missing or invalid. Run `doc-cli.mjs prepare` first.'],
    };
  }

  const orderedInstances = [];
  const errors = [];

  for (const id of lock.instance_order || []) {
    const inst = lock.instances?.[id];
    if (!inst) {
      errors.push(`Lockfile is missing instance '${id}'.`);
      continue;
    }
    if (inst.stale) {
      errors.push(`Section '${id}' is still stale; patch it before assembling.`);
      continue;
    }
    if (inst.status === 'ready' && (!inst.content || !inst.content.trim())) {
      errors.push(`Section '${id}' has empty content.`);
      continue;
    }
    orderedInstances.push(inst);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const manualBlocksMap = extractManualBlocksForInstances(existingMarkdown, orderedInstances);
  const provenance = contract.output.provenance;
  const docTitle = interpolateRepoName(contract.title, index);
  const parts = [`# ${docTitle}`];
  const footnotes = [];
  let manualBlocksPreserved = 0;

  for (const inst of orderedInstances) {
    if (inst.status === 'omitted_empty') continue;

    let body = (inst.content || '').trim();
    if (inst.allow_manual_blocks) {
      const preserved = manualBlocksMap.get(inst.instance_id) || [];
      if (preserved.length > 0) {
        manualBlocksPreserved += preserved.length;
        body = mergeManualBlocks(body, preserved);
      }
    }

    const ids =
      Array.isArray(inst.focus_selected_ids) && inst.focus_selected_ids.length > 0
        ? inst.focus_selected_ids
        : inst.matched_ids || [];

    let headingLine = `${'#'.repeat(inst.level)} ${inst.heading}`;
    if (provenance === 'footnote' && ids.length > 0) {
      const fnId = makeFootnoteId(inst.instance_id);
      headingLine = `${headingLine} [^${fnId}]`;
      footnotes.push(`[^${fnId}]: ${ids.map((id) => `\`${id}\``).join(', ')}`);
    } else if (provenance === 'inline' && ids.length > 0) {
      body = `${body}\n\n_Sources: ${ids.map((id) => `\`${id}\``).join(', ')}_`;
    }

    parts.push(`${headingLine}\n\n${body}`);
  }

  let markdown = parts.join('\n\n');
  if (provenance === 'footnote' && footnotes.length > 0) {
    markdown = `${markdown}\n\n---\n\n${footnotes.join('\n')}`;
  }
  markdown = `${markdown.trimEnd()}\n`;

  const nextLock = structuredClone(lock);
  nextLock.output_sha256 = sha256Text(markdown);
  nextLock.assembled_at = new Date().toISOString();

  return {
    ok: true,
    markdown,
    output_sha256: nextLock.output_sha256,
    manual_blocks_preserved: manualBlocksPreserved,
    lock: nextLock,
  };
}

/**
 * Validates that the lockfile, contract, fact_index.json, and assembled Markdown
 * document are completely in sync and pass all strict quality gates.
 */
export function validateDocument({
  contract,
  index,
  siblingIndexes = [],
  lock,
  existingMarkdown,
  strict = false,
  allowStale = false,
}) {
  const errors = [];
  const warnings = [];

  const sel = selectContractInstances(contract, index, { siblingIndexes });
  if (!sel.ok) {
    return {
      ok: false,
      errors: sel.errors,
      warnings: sel.warnings,
    };
  }
  warnings.push(...sel.warnings);

  if (strict && !allowStale && sel.index_stale_count > 0) {
    errors.push(
      `Target fact_index.json has ${sel.index_stale_count} stale item(s); run fact-index-update first or pass --allow-stale.`
    );
  }

  if (!lock || lock.schema_version !== DOC_LOCK_SCHEMA_VERSION) {
    errors.push('Lockfile is missing or has an invalid schema_version.');
    return { ok: false, errors, warnings };
  }

  if (lock.contract_hash !== sel.contract_hash) {
    errors.push('Lockfile contract_hash does not match the contract; run `prepare`.');
  }

  const expectedOrder = sel.instances.map((i) => i.instance_id);
  const actualOrder = lock.instance_order || [];
  if (JSON.stringify(expectedOrder) !== JSON.stringify(actualOrder)) {
    errors.push('Lockfile instance_order does not match current contract + index selection; run `prepare`.');
  }

  for (const inst of sel.instances) {
    const lockEntry = lock.instances?.[inst.instance_id];
    if (!lockEntry) {
      errors.push(`Lockfile is missing instance '${inst.instance_id}'.`);
      continue;
    }
    if (lockEntry.section_hash !== inst.section_hash) {
      errors.push(`Section '${inst.instance_id}' section_hash is stale; run \`prepare\`.`);
    }
    if (lockEntry.input_hash !== inst.input_hash) {
      errors.push(`Section '${inst.instance_id}' input_hash is stale; run \`prepare\`.`);
    }
    if (lockEntry.stale) {
      errors.push(`Section '${inst.instance_id}' is still marked stale (${lockEntry.stale_reason}).`);
      continue;
    }

    if (inst.status === 'omitted_empty') {
      if (lockEntry.status !== 'omitted_empty') {
        errors.push(`Section '${inst.instance_id}' expected status 'omitted_empty'.`);
      }
      continue;
    }

    if (inst.status === 'placeholder_empty' || inst.mode === 'deterministic') {
      const expected = renderDeterministicSection(inst.section, inst, { index });
      if ((lockEntry.content || '').trim() !== expected.trim()) {
        errors.push(
          `Deterministic section '${inst.instance_id}' lockfile content differs from fresh render; run \`prepare\`.`
        );
      }
      continue;
    }

    // Synthesized section re-validation
    const submission = {
      content: lockEntry.content,
      focus_selected_ids: lockEntry.focus_selected_ids ?? undefined,
      focus_excluded_ids: lockEntry.focus_excluded_ids ?? undefined,
    };
    const check = validateSynthesizedContent({
      section: inst.section,
      instance: inst,
      submission,
      provenance: contract.output.provenance,
    });
    if (!check.ok) {
      errors.push(...check.errors);
    }
  }

  if (typeof existingMarkdown !== 'string') {
    errors.push('Assembled Markdown output file does not exist; run `assemble`.');
  } else if (errors.length === 0) {
    const reassembled = assembleDocument({
      contract,
      index,
      lock,
      existingMarkdown,
    });
    if (!reassembled.ok) {
      errors.push(...reassembled.errors);
    } else if (existingMarkdown !== reassembled.markdown) {
      errors.push(
        'Output Markdown file is out of sync with lockfile (or manual blocks); run `assemble`.'
      );
    }
  }

  return {
    ok: errors.length === 0,
    contract_id: sel.contract_id,
    contract_hash: sel.contract_hash,
    index_stale_count: sel.index_stale_count,
    progress: getProgress(lock),
    errors,
    warnings: uniqueSorted(warnings),
  };
}

/**
 * Read-only drift report comparing the contract and fact_index.json against
 * the current lockfile and Markdown output without mutating any files.
 */
export function getDocumentStatus({
  contract,
  index,
  siblingIndexes = [],
  lock = null,
  existingMarkdown = null,
}) {
  const sel = selectContractInstances(contract, index, { siblingIndexes });
  if (!sel.ok) {
    return {
      ok: false,
      errors: sel.errors,
      warnings: sel.warnings,
    };
  }

  const freshIds = new Set(sel.instances.map((i) => i.instance_id));
  const lockIds = new Set(lock?.instance_order || []);
  const instances = [];

  let freshCount = 0;
  let staleCount = 0;
  let newCount = 0;
  let removedCount = 0;
  let omittedCount = 0;
  let placeholderCount = 0;

  for (const inst of sel.instances) {
    const prev = lock?.instances?.[inst.instance_id];
    let state;
    let reason = null;

    if (inst.status === 'omitted_empty') {
      state = 'omitted_empty';
      omittedCount += 1;
    } else if (inst.status === 'placeholder_empty') {
      state = 'placeholder_empty';
      placeholderCount += 1;
      if (!prev || prev.input_hash !== inst.input_hash || prev.section_hash !== inst.section_hash) {
        reason = prev ? 'inputs_or_section_changed' : 'new_instance';
      }
    } else if (!prev) {
      state = 'new';
      reason = 'new_instance';
      newCount += 1;
    } else if (prev.stale) {
      state = 'stale';
      reason = prev.stale_reason || 'marked_stale';
      staleCount += 1;
    } else if (prev.section_hash !== inst.section_hash) {
      state = 'stale';
      reason = 'contract_section_changed';
      staleCount += 1;
    } else if (prev.input_hash !== inst.input_hash) {
      state = 'stale';
      reason = 'inputs_changed';
      staleCount += 1;
    } else if (inst.mode === 'deterministic') {
      const rendered = renderDeterministicSection(inst.section, inst, { index });
      if ((prev.content || '').trim() !== rendered.trim()) {
        state = 'stale';
        reason = 'deterministic_changed';
        staleCount += 1;
      } else {
        state = 'fresh';
        freshCount += 1;
      }
    } else if (
      prev.status === 'ready' &&
      (!prev.content || !prev.content.trim())
    ) {
      state = 'stale';
      reason = 'missing_content';
      staleCount += 1;
    } else {
      state = 'fresh';
      freshCount += 1;
    }

    instances.push({
      instance_id: inst.instance_id,
      mode: inst.mode,
      heading: inst.heading,
      state,
      reason,
    });
  }

  for (const oldId of lockIds) {
    if (!freshIds.has(oldId)) {
      removedCount += 1;
      instances.push({
        instance_id: oldId,
        mode: lock.instances?.[oldId]?.mode || null,
        heading: lock.instances?.[oldId]?.heading || null,
        state: 'removed',
        reason: 'removed_from_selection',
      });
    }
  }

  let outputInSync = false;
  if (
    typeof existingMarkdown === 'string' &&
    lock &&
    staleCount === 0 &&
    newCount === 0 &&
    removedCount === 0 &&
    lock.contract_hash === sel.contract_hash
  ) {
    const assembled = assembleDocument({ contract, index, lock, existingMarkdown });
    outputInSync = Boolean(assembled.ok && assembled.markdown === existingMarkdown);
  }

  return {
    ok: true,
    contract_id: sel.contract_id,
    contract_hash: sel.contract_hash,
    lock_exists: Boolean(lock),
    output_exists: typeof existingMarkdown === 'string',
    output_in_sync: outputInSync,
    up_to_date:
      Boolean(lock) &&
      typeof existingMarkdown === 'string' &&
      outputInSync &&
      staleCount === 0 &&
      newCount === 0 &&
      removedCount === 0 &&
      sel.index_stale_count === 0,
    index_stale_count: sel.index_stale_count,
    counts: {
      total: sel.instances.length,
      fresh: freshCount,
      stale: staleCount,
      new: newCount,
      removed: removedCount,
      omitted_empty: omittedCount,
      placeholder_empty: placeholderCount,
    },
    instances,
    warnings: sel.warnings,
  };
}

const DISCOVER_DEFAULT_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.github',
  '.agents',
  'skills',
  'dist',
  'build',
  'coverage',
  '.fact_work',
  '.doc_work',
  '.doc-contracts',
]);

const DISCOVER_CUSTOM_DIR_SKIP = new Set(['.git', 'node_modules']);

function collectContractFiles(scanRoot, skipDirs, repoRoot) {
  const found = [];
  if (!fs.existsSync(scanRoot) || !fs.statSync(scanRoot).isDirectory()) {
    return found;
  }

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.contract.json')) {
        found.push({
          absPath: fullPath,
          relPath: toPosixRelative(repoRoot, fullPath),
        });
      }
    }
  }

  walk(scanRoot);
  found.sort((a, b) => compareStrings(a.relPath, b.relPath));
  return found;
}

/**
 * Discovers `*.contract.json` files in a repository (or explicit contractsDir),
 * lints each contract, and checks its generation/staleness status against `fact_index.json`
 * and any existing lockfile/Markdown output.
 */
export function discoverContracts({
  repoRoot = null,
  indexPath = null,
  index = null,
  siblingIndexes = [],
  contractsDir = null,
} = {}) {
  const resolvedRepoRoot = path.resolve(
    repoRoot || (indexPath ? inferRepoRootFromIndex(indexPath) : process.cwd())
  );
  const resolvedIndexPath = path.resolve(
    indexPath || path.join(resolvedRepoRoot, 'ai-docs', 'fact_index.json')
  );
  const scanRoot = contractsDir ? path.resolve(contractsDir) : resolvedRepoRoot;
  const skipDirs = contractsDir ? DISCOVER_CUSTOM_DIR_SKIP : DISCOVER_DEFAULT_SKIP_DIRS;

  const files = collectContractFiles(scanRoot, skipDirs, resolvedRepoRoot);

  const indexStaleCount = index
    ? (index.files || []).filter((f) => f.stale).length +
      (index.symbols || []).filter((s) => s.stale).length +
      (index.facts || []).filter((f) => f.stale).length
    : 0;

  const contracts = [];

  for (const { absPath, relPath } of files) {
    let contract;
    try {
      contract = readJsonFile(absPath);
    } catch (err) {
      contracts.push({
        contract_path: relPath,
        id: null,
        title: null,
        description: null,
        audience: null,
        output_path: null,
        output_exists: false,
        lock_exists: false,
        action_hint: 'invalid',
        counts: null,
        errors: [`Failed to parse JSON: ${err?.message || String(err)}`],
      });
      continue;
    }

    const lint = lintContract(contract);
    if (!lint.ok) {
      let fallbackOut = null;
      let fallbackOutExists = false;
      let fallbackLockExists = false;
      if (contract?.id && contract?.output?.default_path) {
        const paths = resolveDocPaths({
          contract,
          indexPath: resolvedIndexPath,
          repoRoot: resolvedRepoRoot,
        });
        fallbackOut = paths.relativeOutPath;
        fallbackOutExists = fs.existsSync(paths.outPath);
        fallbackLockExists = fs.existsSync(paths.lockPath);
      }
      contracts.push({
        contract_path: relPath,
        id: typeof contract?.id === 'string' ? contract.id : null,
        title: typeof contract?.title === 'string' ? contract.title : null,
        description: typeof contract?.description === 'string' ? contract.description : null,
        audience: typeof contract?.audience === 'string' ? contract.audience : null,
        output_path: fallbackOut,
        output_exists: fallbackOutExists,
        lock_exists: fallbackLockExists,
        action_hint: 'invalid',
        counts: null,
        errors: lint.errors,
      });
      continue;
    }

    const paths = resolveDocPaths({
      contract,
      indexPath: resolvedIndexPath,
      repoRoot: resolvedRepoRoot,
    });
    const outputExists = fs.existsSync(paths.outPath);
    const lockExists = fs.existsSync(paths.lockPath);

    if (!index) {
      contracts.push({
        contract_path: relPath,
        id: contract.id,
        title: contract.title,
        description: contract.description,
        audience: contract.audience,
        output_path: paths.relativeOutPath,
        output_exists: outputExists,
        lock_exists: lockExists,
        action_hint: outputExists ? 'update_stale' : 'generate_new',
        counts: null,
        errors: [],
      });
      continue;
    }

    let lock = null;
    const entryErrors = [];
    if (lockExists) {
      try {
        lock = readJsonFile(paths.lockPath);
      } catch (err) {
        entryErrors.push(`Invalid lockfile '${toPosixRelative(resolvedRepoRoot, paths.lockPath)}': ${err?.message || String(err)}`);
      }
    }
    const existingMarkdown = outputExists ? fs.readFileSync(paths.outPath, 'utf8') : null;

    if (entryErrors.length > 0) {
      contracts.push({
        contract_path: relPath,
        id: contract.id,
        title: interpolateRepoName(contract.title, index),
        description: contract.description,
        audience: contract.audience,
        output_path: paths.relativeOutPath,
        output_exists: outputExists,
        lock_exists: lockExists,
        action_hint: 'invalid',
        counts: null,
        errors: entryErrors,
      });
      continue;
    }

    const status = getDocumentStatus({
      contract,
      index,
      siblingIndexes,
      lock,
      existingMarkdown,
    });

    let actionHint;
    if (!status.ok) {
      actionHint = 'invalid';
    } else if (!outputExists && !lockExists) {
      actionHint = 'generate_new';
    } else if (status.up_to_date) {
      actionHint = 'up_to_date';
    } else {
      actionHint = 'update_stale';
    }

    contracts.push({
      contract_path: relPath,
      id: contract.id,
      title: interpolateRepoName(contract.title, index),
      description: contract.description,
      audience: contract.audience,
      output_path: paths.relativeOutPath,
      output_exists: outputExists,
      lock_exists: lockExists,
      action_hint: actionHint,
      counts: status.ok ? status.counts : null,
      errors: status.ok ? [] : status.errors,
    });
  }

  return {
    ok: true,
    action: 'discover',
    repo_root: resolvedRepoRoot,
    index_path: resolvedIndexPath,
    index_exists: Boolean(index),
    index_stale_count: indexStaleCount,
    count: contracts.length,
    contracts,
  };
}
