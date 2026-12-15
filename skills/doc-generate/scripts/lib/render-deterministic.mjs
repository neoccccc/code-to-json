import { compareStrings } from './canonical.mjs';
import { interpolateRepoName } from './selector.mjs';

export function escapeCell(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, '<br>')
    .trim();
}

export function wrapCode(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '—';
  const maxRun = (raw.match(/`+/g) || []).reduce((m, s) => Math.max(m, s.length), 0);
  const fence = '`'.repeat(maxRun + 1);
  const pad = raw.startsWith('`') || raw.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${raw}${pad}${fence}`;
}

export function formatCellValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return `\`${value}\``;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    const escaped = escapeCell(value);
    return escaped.length > 0 ? escaped : '—';
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '—';
    const items = value
      .map((item) => {
        if (item === null || item === undefined) return '';
        if (typeof item === 'object') return formatCellValue(item);
        return escapeCell(item);
      })
      .filter(Boolean);
    return items.length > 0 ? items.join(', ') : '—';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort(compareStrings);
    if (keys.length === 0) return '—';
    return keys
      .map((k) => `${escapeCell(k)}=${formatCellValue(value[k])}`)
      .join(', ');
  }
  return escapeCell(String(value));
}

export function resolveFieldPath(row, fieldPath) {
  if (!row || typeof row !== 'object' || !fieldPath) return undefined;

  if (fieldPath === 'scripts.*') {
    return row.scripts && typeof row.scripts === 'object' ? row.scripts : undefined;
  }

  const arrayProjMatch = fieldPath.match(/^([a-zA-Z0-9_]+)\[\]\.(.+)$/);
  if (arrayProjMatch) {
    const [, arrKey, rest] = arrayProjMatch;
    const arr = row[arrKey];
    if (!Array.isArray(arr)) return undefined;
    return arr.map((item) => resolveFieldPath(item, rest)).filter((v) => v !== undefined);
  }

  const parts = fieldPath.split('.');
  let cur = row;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function rowTieBreaker(row) {
  if (!row || typeof row !== 'object') return '';
  return String(row.id || row.qualified_name || row.name || row.path || '');
}

export function sortRows(rows, sortBy) {
  const copy = [...rows];
  copy.sort((a, b) => {
    if (sortBy) {
      const va = resolveFieldPath(a, sortBy);
      const vb = resolveFieldPath(b, sortBy);
      if (typeof va === 'number' && typeof vb === 'number' && Number.isFinite(va) && Number.isFinite(vb)) {
        if (va !== vb) return va - vb;
      } else {
        const sa = va === undefined || va === null ? '' : String(Array.isArray(va) ? va.join(',') : va);
        const sb = vb === undefined || vb === null ? '' : String(Array.isArray(vb) ? vb.join(',') : vb);
        const cmp = compareStrings(sa, sb);
        if (cmp !== 0) return cmp;
      }
    }
    return compareStrings(rowTieBreaker(a), rowTieBreaker(b));
  });
  return copy;
}

export function renderMarkdownTable(headers, rows) {
  const headerLine = `| ${headers.map(escapeCell).join(' | ')} |`;
  const sepLine = `| ${headers.map(() => ':---').join(' | ')} |`;
  const bodyLines = rows.map(
    (cells) => `| ${cells.map((c) => (c === '' ? '—' : c)).join(' | ')} |`
  );
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

function getSourceRows(source, payload, columns) {
  if (source === 'facts') return payload.facts || [];
  if (source === 'symbols') return payload.symbols || [];
  if (source === 'files') return payload.files || [];
  if (source === 'repo') {
    const repo = payload.repo;
    if (!repo) return [];
    const colPaths = (columns || []).map((c) => c.from || '');
    if (colPaths.some((p) => p.startsWith('packages[].'))) {
      return { rows: repo.packages || [], stripPrefix: 'packages[].' };
    }
    if (colPaths.some((p) => p.startsWith('dependencies[].'))) {
      return { rows: repo.dependencies || [], stripPrefix: 'dependencies[].' };
    }
    return [repo];
  }
  return [];
}

function normalizeSourceAndColumns(render, payload) {
  let source = render.source;
  if (!source) {
    if ((payload.facts || []).length > 0) source = 'facts';
    else if ((payload.symbols || []).length > 0) source = 'symbols';
    else if ((payload.files || []).length > 0) source = 'files';
    else source = 'repo';
  }

  let columns = render.columns;
  if (!columns || columns.length === 0) {
    if (source === 'facts') {
      columns = [
        { header: 'Category', from: 'category' },
        { header: 'Statement', from: 'statement' },
        { header: 'Details', from: 'data' },
      ];
    } else if (source === 'symbols') {
      columns = [
        { header: 'Symbol', from: 'qualified_name' },
        { header: 'Kind', from: 'kind' },
        { header: 'Signature', from: 'signature' },
        { header: 'Summary', from: 'summary' },
      ];
    } else if (source === 'files') {
      columns = [
        { header: 'File', from: 'path' },
        { header: 'Language', from: 'language' },
        { header: 'Lines', from: 'lines' },
        { header: 'Summary', from: 'summary' },
      ];
    } else {
      columns = [
        { header: 'Repository', from: 'name' },
        { header: 'Languages', from: 'languages' },
        { header: 'Packages', from: 'packages[].name' },
      ];
    }
  }

  const resolved = getSourceRows(source, payload, columns);
  if (Array.isArray(resolved)) {
    return { source, rows: resolved, columns };
  }
  const strippedColumns = columns.map((c) => ({
    header: c.header,
    from: c.from.startsWith(resolved.stripPrefix)
      ? c.from.slice(resolved.stripPrefix.length)
      : c.from,
  }));
  const sortBy =
    render.sort_by && render.sort_by.startsWith(resolved.stripPrefix)
      ? render.sort_by.slice(resolved.stripPrefix.length)
      : render.sort_by;
  return { source, rows: resolved.rows, columns: strippedColumns, sortByOverride: sortBy };
}

function renderGenericTable(render, payload, emptyMessage) {
  const { rows, columns, sortByOverride } = normalizeSourceAndColumns(render, payload);
  if (rows.length === 0) {
    return emptyMessage || 'No matching items found.';
  }
  const sorted = sortRows(rows, sortByOverride ?? render.sort_by);
  const headers = columns.map((c) => c.header);
  const tableRows = sorted.map((row) =>
    columns.map((c) => formatCellValue(resolveFieldPath(row, c.from)))
  );
  return renderMarkdownTable(headers, tableRows);
}

function renderList(render, payload, emptyMessage) {
  if (render.columns && render.columns.length > 0) {
    const { rows, columns, sortByOverride } = normalizeSourceAndColumns(render, payload);
    if (rows.length === 0) return emptyMessage || 'No matching items found.';
    const sorted = sortRows(rows, sortByOverride ?? render.sort_by);
    return sorted
      .map((row) => {
        const vals = columns.map((c) => formatCellValue(resolveFieldPath(row, c.from)));
        if (vals.length === 1) return `- ${vals[0]}`;
        return `- **${vals[0]}** — ${vals.slice(1).join(' · ')}`;
      })
      .join('\n');
  }

  const source =
    render.source ||
    ((payload.facts || []).length > 0
      ? 'facts'
      : (payload.symbols || []).length > 0
        ? 'symbols'
        : (payload.files || []).length > 0
          ? 'files'
          : 'repo');

  if (source === 'facts') {
    const rows = sortRows(payload.facts || [], render.sort_by || 'id');
    if (rows.length === 0) return emptyMessage || 'No matching facts found.';
    return rows.map((f) => `- **${escapeCell(f.category)}**: ${escapeCell(f.statement)}`).join('\n');
  }
  if (source === 'symbols') {
    const rows = sortRows(payload.symbols || [], render.sort_by || 'qualified_name');
    if (rows.length === 0) return emptyMessage || 'No matching symbols found.';
    return rows
      .map((s) => `- ${wrapCode(s.qualified_name)} (${wrapCode(s.kind)}): ${escapeCell(s.summary || '—')}`)
      .join('\n');
  }
  if (source === 'files') {
    const rows = sortRows(payload.files || [], render.sort_by || 'path');
    if (rows.length === 0) return emptyMessage || 'No matching files found.';
    return rows.map((f) => `- ${wrapCode(f.path)}: ${escapeCell(f.summary || '—')}`).join('\n');
  }

  const repo = payload.repo;
  if (!repo) return emptyMessage || 'No repository metadata available.';
  const lines = [];
  if (repo.name) lines.push(`- **Repository**: ${escapeCell(repo.name)}`);
  if (Array.isArray(repo.languages) && repo.languages.length > 0) {
    lines.push(`- **Languages**: ${repo.languages.map(wrapCode).join(', ')}`);
  }
  if (Array.isArray(repo.packages) && repo.packages.length > 0) {
    lines.push(
      `- **Packages**: ${repo.packages.map((p) => `${wrapCode(p.name)} (${escapeCell(p.path || '.')})`).join(', ')}`
    );
  }
  return lines.length > 0 ? lines.join('\n') : emptyMessage || 'No repository metadata available.';
}

function renderSignatureIndex(render, payload, emptyMessage) {
  const symbols = sortRows(payload.symbols || [], render.sort_by || 'qualified_name');
  if (symbols.length === 0) {
    return emptyMessage || 'No symbols matched.';
  }
  const headers = ['Symbol', 'Kind', 'File', 'Signature', 'Summary'];
  const rows = symbols.map((sym) => {
    const filePath = String(sym.file || '').replace(/^file:/, '');
    const sig = sym.signature || sym.qualified_name || sym.name;
    return [
      wrapCode(sym.qualified_name || sym.name),
      wrapCode(sym.kind),
      wrapCode(filePath),
      wrapCode(sig),
      escapeCell(sym.summary || '—'),
    ];
  });
  return renderMarkdownTable(headers, rows);
}

function renderScriptsTable(render, payload, emptyMessage) {
  const entryMap = new Map();
  const facts = sortRows(payload.facts || [], render.sort_by || 'id');

  for (let i = 0; i < facts.length; i += 1) {
    const fact = facts[i];
    const cmds = fact.data?.commands;
    if (Array.isArray(cmds)) {
      for (const cmd of cmds) {
        const name = String(cmd).trim();
        if (!name) continue;
        if (!entryMap.has(name)) {
          entryMap.set(name, {
            order: i,
            name,
            invocation: name,
            description: fact.statement || '—',
          });
        }
      }
    } else if (cmds && typeof cmds === 'object') {
      for (const scriptName of Object.keys(cmds).sort(compareStrings)) {
        const invocation = String(cmds[scriptName] ?? '').trim();
        entryMap.set(scriptName, {
          order: i,
          name: scriptName,
          invocation: invocation || scriptName,
          description: fact.statement || '—',
        });
      }
    }
  }

  const repoScripts = payload.repo?.scripts || {};
  for (const scriptName of Object.keys(repoScripts).sort(compareStrings)) {
    if (!entryMap.has(scriptName)) {
      entryMap.set(scriptName, {
        order: facts.length + 1,
        name: scriptName,
        invocation: String(repoScripts[scriptName] ?? ''),
        description: 'Declared in package.json scripts',
      });
    }
  }

  const entries = [...entryMap.values()];
  if (entries.length === 0) {
    return emptyMessage || 'No runnable scripts or operational commands were detected.';
  }

  if (render.sort_by === 'id') {
    entries.sort((a, b) => (a.order !== b.order ? a.order - b.order : compareStrings(a.name, b.name)));
  } else {
    entries.sort((a, b) => compareStrings(a.name, b.name));
  }

  return renderMarkdownTable(
    ['Script / Command', 'Invocation', 'Description'],
    entries.map((e) => [wrapCode(e.name), wrapCode(e.invocation), escapeCell(e.description)])
  );
}

function renderDependenciesTable(render, payload, emptyMessage) {
  const metaParts = [];
  if (payload.repo?.languages && payload.repo.languages.length > 0) {
    metaParts.push(`**Languages:** ${payload.repo.languages.map(wrapCode).join(', ')}`);
  }
  if (payload.repo?.packages && payload.repo.packages.length > 0) {
    const pkgList = payload.repo.packages
      .map((p) => `${wrapCode(p.name)}${p.version ? `@${escapeCell(p.version)}` : ''}`)
      .join(', ');
    metaParts.push(`**Packages:** ${pkgList}`);
  }

  const deps = sortRows(payload.repo?.dependencies || [], render.sort_by || 'name');
  const headerLine = metaParts.length > 0 ? metaParts.join(' · ') : '';

  if (deps.length === 0) {
    const fallback = emptyMessage || 'No runtime package dependencies are declared.';
    return headerLine ? `${headerLine}\n\n${fallback}` : fallback;
  }

  const table = renderMarkdownTable(
    ['Package', 'Version', 'Scope', 'Ecosystem', 'Linked Repo'],
    deps.map((d) => [
      wrapCode(d.name),
      escapeCell(d.version || '—'),
      wrapCode(d.scope),
      wrapCode(d.ecosystem),
      d.resolved_repo ? wrapCode(d.resolved_repo) : '—',
    ])
  );

  return headerLine ? `${headerLine}\n\n${table}` : table;
}

function formatRequiredStatus(requiredVal, keyName) {
  if (requiredVal === undefined || requiredVal === null) return '—';
  if (typeof requiredVal === 'boolean') return requiredVal ? 'Yes' : 'No';
  if (Array.isArray(requiredVal)) return requiredVal.includes(keyName) ? 'Yes' : 'No';
  if (typeof requiredVal === 'object') {
    if (Object.prototype.hasOwnProperty.call(requiredVal, keyName)) {
      return requiredVal[keyName] ? 'Yes' : 'No';
    }
    return '—';
  }
  return escapeCell(String(requiredVal));
}

function renderEnvTable(render, payload, emptyMessage) {
  const facts = sortRows(payload.facts || [], render.sort_by || 'id');
  const rows = [];
  const seenFactKeys = new Set();

  for (const fact of facts) {
    const keys = Array.isArray(fact.data?.keys) ? fact.data.keys : [];
    const defaults = fact.data?.defaults;
    const required = fact.data?.required;

    for (const rawKey of keys) {
      const keyName = String(rawKey).trim();
      if (!keyName) continue;
      const dedupKey = `${fact.id}::${keyName}`;
      if (seenFactKeys.has(dedupKey)) continue;
      seenFactKeys.add(dedupKey);

      let defVal;
      if (defaults && typeof defaults === 'object' && !Array.isArray(defaults)) {
        defVal = Object.prototype.hasOwnProperty.call(defaults, keyName)
          ? defaults[keyName]
          : undefined;
      } else {
        defVal = defaults;
      }

      rows.push({
        key: keyName,
        defaultVal: defVal === undefined || defVal === null ? '—' : wrapCode(String(defVal)),
        requiredVal: formatRequiredStatus(required, keyName),
        description: escapeCell(fact.statement || '—'),
      });
    }
  }

  // Fallback to env_keys from files/symbols if no config facts were matched
  if (rows.length === 0) {
    const fallbackKeys = new Set();
    for (const f of payload.files || []) {
      for (const k of f.env_keys || []) fallbackKeys.add(k);
    }
    for (const s of payload.symbols || []) {
      for (const k of s.env_keys || []) fallbackKeys.add(k);
    }
    for (const k of [...fallbackKeys].sort(compareStrings)) {
      rows.push({
        key: k,
        defaultVal: '—',
        requiredVal: '—',
        description: 'Referenced via process.env',
      });
    }
  }

  if (rows.length === 0) {
    return emptyMessage || 'No environment variables are read by this repository.';
  }

  return renderMarkdownTable(
    ['Variable', 'Default', 'Required', 'Description'],
    rows.map((r) => [wrapCode(r.key), r.defaultVal, r.requiredVal, r.description])
  );
}

function renderLinkedRepoTable(render, payload, emptyMessage) {
  const factsById = new Map((payload.facts || []).map((f) => [f.id, f]));
  const rows = [];

  for (const lnk of payload.linked_facts || []) {
    const localFact = factsById.get(lnk.local_fact_id);
    const localLabel =
      Array.isArray(localFact?.data?.identifiers) && localFact.data.identifiers.length > 0
        ? localFact.data.identifiers.map(wrapCode).join(', ')
        : localFact?.statement
          ? escapeCell(localFact.statement)
          : wrapCode(lnk.local_fact_id);

    const remoteIds =
      Array.isArray(lnk.resolved_fact?.data?.identifiers) &&
      lnk.resolved_fact.data.identifiers.length > 0
        ? lnk.resolved_fact.data.identifiers.map(wrapCode).join(', ')
        : wrapCode(lnk.target_id);

    const detail = lnk.resolved_fact?.statement
      ? escapeCell(lnk.resolved_fact.statement)
      : localFact?.statement
        ? escapeCell(localFact.statement)
        : '—';

    rows.push({
      repo: lnk.repo,
      relation: lnk.relation,
      localItem: localLabel,
      remoteTarget: remoteIds,
      details: detail,
    });
  }

  for (const dep of payload.repo?.dependencies || []) {
    if (!dep.resolved_repo) continue;
    rows.push({
      repo: dep.resolved_repo,
      relation: `dependency:${dep.scope}`,
      localItem: wrapCode(dep.name),
      remoteTarget: wrapCode(dep.resolved_repo),
      details: dep.version ? `Version ${escapeCell(dep.version)}` : 'Linked repository dependency',
    });
  }

  if (rows.length === 0) {
    return emptyMessage || 'No cross-repository dependencies or interface links detected.';
  }

  rows.sort((a, b) => {
    const cmpRepo = compareStrings(a.repo, b.repo);
    if (cmpRepo !== 0) return cmpRepo;
    const cmpRel = compareStrings(a.relation, b.relation);
    if (cmpRel !== 0) return cmpRel;
    return compareStrings(a.localItem, b.localItem);
  });

  return renderMarkdownTable(
    ['Target Repo', 'Relation / Scope', 'Local Item', 'Remote Target / Package', 'Details'],
    rows.map((r) => [
      wrapCode(r.repo),
      wrapCode(r.relation),
      r.localItem,
      r.remoteTarget,
      r.details,
    ])
  );
}

/**
 * Deterministically renders a contract section instance into Markdown.
 */
export function renderDeterministicSection(section, instance, { index } = {}) {
  if (instance.status === 'omitted_empty') return '';
  if (instance.status === 'placeholder_empty') {
    return interpolateRepoName(section.empty_message || '', index).trim();
  }

  const render = section.render || { template: 'table' };
  const payload = instance.payload || {
    repo: null,
    facts: [],
    symbols: [],
    files: [],
    linked_facts: [],
  };
  const emptyMessage = section.empty_message
    ? interpolateRepoName(section.empty_message, index).trim()
    : '';

  if (render.columns && render.columns.length > 0 && render.template !== 'list') {
    return renderGenericTable(render, payload, emptyMessage);
  }

  switch (render.template) {
    case 'table':
      return renderGenericTable(render, payload, emptyMessage);
    case 'list':
      return renderList(render, payload, emptyMessage);
    case 'signature_index':
      return renderSignatureIndex(render, payload, emptyMessage);
    case 'scripts_table':
      return renderScriptsTable(render, payload, emptyMessage);
    case 'dependencies_table':
      return renderDependenciesTable(render, payload, emptyMessage);
    case 'env_table':
      return renderEnvTable(render, payload, emptyMessage);
    case 'linked_repo_table':
      return renderLinkedRepoTable(render, payload, emptyMessage);
    default:
      return renderGenericTable(render, payload, emptyMessage);
  }
}
