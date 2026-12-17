import {
  ALLOWED_MODIFIERS,
  EDGE_KINDS,
  GRAPH_VERSION,
  NODE_KINDS,
  SYMBOL_KINDS,
  UNRESOLVED_KINDS,
  compareStrings,
} from './canonical.mjs';

const SHA256_REGEX = /^[a-f0-9]{64}$/;
const FILE_ID_REGEX = /^file:.+/;
const SYM_ID_REGEX = /^sym:.+#.+:[a-z_]+(@[0-9]+)?$/;
const EXT_ID_REGEX = /^ext:.+/;

const DEPENDENCY_EDGE_KINDS = new Set([
  'imports',
  'calls',
  'instantiates',
  'extends',
  'implements',
  'overrides',
  'decorates',
  'returns',
  'type_of',
  'references',
]);

const HIERARCHY_EDGE_KINDS = new Set(['extends', 'implements', 'overrides']);

export function buildStats(graph) {
  const nodes = graph.nodes || [];
  const edges = graph.edges || [];
  const unresolved = graph.unresolved || [];

  const nodesByKind = Object.create(null);
  let filesTotal = 0;
  let symbolsTotal = 0;
  for (const n of nodes) {
    nodesByKind[n.kind] = (nodesByKind[n.kind] || 0) + 1;
    if (n.kind === 'file') filesTotal += 1;
    else symbolsTotal += 1;
  }

  const edgesByKind = Object.create(null);
  const externalPackages = new Set();
  for (const e of edges) {
    edgesByKind[e.kind] = (edgesByKind[e.kind] || 0) + 1;
    if (e.target.startsWith('ext:')) {
      externalPackages.add(e.target);
    }
  }

  return {
    version: graph.version || null,
    repo: graph.repo?.id || null,
    nodes_total: nodes.length,
    files_total: filesTotal,
    symbols_total: symbolsTotal,
    nodes_by_kind: { ...nodesByKind },
    edges_total: edges.length,
    edges_by_kind: { ...edgesByKind },
    external_targets: externalPackages.size,
    unresolved_total: unresolved.length,
  };
}

export function validateGraph(graph) {
  const errors = [];

  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    return { ok: false, errors: ['Graph root must be a JSON object.'] };
  }

  if (graph.version !== GRAPH_VERSION) {
    errors.push(`Expected graph version '${GRAPH_VERSION}', got '${graph.version}'.`);
  }

  if (!graph.snapshot || typeof graph.snapshot !== 'object') {
    errors.push('Missing snapshot object.');
  } else {
    if (graph.snapshot.commit !== null && typeof graph.snapshot.commit !== 'string') {
      errors.push('snapshot.commit must be a string or null.');
    }
    if (typeof graph.snapshot.dirty !== 'boolean') {
      errors.push('snapshot.dirty must be a boolean.');
    }
    if (typeof graph.snapshot.generated_at !== 'string' || !graph.snapshot.generated_at) {
      errors.push('snapshot.generated_at must be a non-empty string.');
    }
  }

  if (!graph.repo || typeof graph.repo !== 'object') {
    errors.push('Missing repo object.');
  } else {
    if (typeof graph.repo.id !== 'string' || !graph.repo.id) {
      errors.push('repo.id must be a non-empty string.');
    }
    if (typeof graph.repo.name !== 'string' || !graph.repo.name) {
      errors.push('repo.name must be a non-empty string.');
    }
  }

  if (!Array.isArray(graph.nodes)) {
    errors.push('nodes must be an array.');
  }
  if (!Array.isArray(graph.edges)) {
    errors.push('edges must be an array.');
  }
  if (!Array.isArray(graph.unresolved)) {
    errors.push('unresolved must be an array.');
  }

  if (errors.length > 0 && (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges))) {
    return { ok: false, errors };
  }

  const nodeIds = new Set();
  const filePaths = new Set();

  for (const node of graph.nodes) {
    if (!node || typeof node !== 'object') {
      errors.push('Every entry in nodes[] must be an object.');
      continue;
    }
    if (typeof node.id !== 'string' || !node.id) {
      errors.push('Node is missing string id.');
      continue;
    }
    if (nodeIds.has(node.id)) {
      errors.push(`Duplicate node id '${node.id}'.`);
    }
    nodeIds.add(node.id);

    if (!NODE_KINDS.has(node.kind)) {
      errors.push(`${node.id}: invalid node kind '${node.kind}'.`);
    }
    if (typeof node.name !== 'string' || !node.name) {
      errors.push(`${node.id}: missing non-empty name.`);
    }
    if (typeof node.path !== 'string' || !node.path) {
      errors.push(`${node.id}: missing non-empty path.`);
    }
    if (
      !Array.isArray(node.lines) ||
      node.lines.length !== 2 ||
      !Number.isInteger(node.lines[0]) ||
      !Number.isInteger(node.lines[1]) ||
      node.lines[0] < 1 ||
      node.lines[1] < node.lines[0]
    ) {
      errors.push(`${node.id}: lines must be [start, end] with 1 <= start <= end.`);
    }
    if (typeof node.hash !== 'string' || !SHA256_REGEX.test(node.hash)) {
      errors.push(`${node.id}: hash must be a 64-character lowercase hex SHA-256.`);
    }

    if (node.kind === 'file') {
      if (!FILE_ID_REGEX.test(node.id)) {
        errors.push(`${node.id}: file node id must match ^file:.+`);
      }
      if (node.language !== 'typescript' && node.language !== 'tsx') {
        errors.push(`${node.id}: file language must be 'typescript' or 'tsx'.`);
      }
      if (node.docstring !== undefined && (typeof node.docstring !== 'string' || !node.docstring)) {
        errors.push(`${node.id}: docstring must be a non-empty string when present.`);
      }
      if (node.generated !== undefined && node.generated !== true) {
        errors.push(`${node.id}: generated must be true when present.`);
      }
      if (node.has_parse_error !== undefined && node.has_parse_error !== true) {
        errors.push(`${node.id}: has_parse_error must be true when present.`);
      }
      filePaths.add(node.path);
    } else if (SYMBOL_KINDS.has(node.kind)) {
      if (!SYM_ID_REGEX.test(node.id)) {
        errors.push(`${node.id}: symbol node id must match ^sym:<path>#<qualified>:<kind>(@<n>)?`);
      }
      if (typeof node.qualified_name !== 'string' || !node.qualified_name) {
        errors.push(`${node.id}: missing qualified_name.`);
      }
      if (typeof node.exported !== 'boolean') {
        errors.push(`${node.id}: exported must be a boolean.`);
      }
      if (node.signature !== undefined && (typeof node.signature !== 'string' || !node.signature)) {
        errors.push(`${node.id}: signature must be a non-empty string when present.`);
      }
      if (node.modifiers !== undefined) {
        if (!Array.isArray(node.modifiers) || node.modifiers.length === 0) {
          errors.push(`${node.id}: modifiers must be a non-empty string[] when present.`);
        } else {
          for (const mod of node.modifiers) {
            if (!ALLOWED_MODIFIERS.has(mod)) {
              errors.push(`${node.id}: invalid modifier '${mod}'.`);
            }
          }
        }
      }
      if (node.type_parameters !== undefined) {
        if (
          !Array.isArray(node.type_parameters) ||
          node.type_parameters.length === 0 ||
          node.type_parameters.some((t) => typeof t !== 'string' || !t)
        ) {
          errors.push(`${node.id}: type_parameters must be a non-empty string[] when present.`);
        }
      }
      if (node.params !== undefined) {
        if (!Array.isArray(node.params) || node.params.length === 0) {
          errors.push(`${node.id}: params must be a non-empty array when present.`);
        } else {
          for (const p of node.params) {
            if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name) {
              errors.push(`${node.id}: each param must have a non-empty string name.`);
            }
            if (p?.type !== undefined && (typeof p.type !== 'string' || !p.type)) {
              errors.push(`${node.id}: param '${p.name}' type must be a non-empty string when present.`);
            }
          }
        }
      }
      if (node.return_type !== undefined && (typeof node.return_type !== 'string' || !node.return_type)) {
        errors.push(`${node.id}: return_type must be a non-empty string when present.`);
      }
      if (node.type !== undefined && (typeof node.type !== 'string' || !node.type)) {
        errors.push(`${node.id}: type must be a non-empty string when present.`);
      }
      if (node.decorators !== undefined) {
        if (
          !Array.isArray(node.decorators) ||
          node.decorators.length === 0 ||
          node.decorators.some((d) => typeof d !== 'string' || !d)
        ) {
          errors.push(`${node.id}: decorators must be a non-empty string[] when present.`);
        }
      }
      if (node.docstring !== undefined && (typeof node.docstring !== 'string' || !node.docstring)) {
        errors.push(`${node.id}: docstring must be a non-empty string when present.`);
      }
    }
  }

  // Verify every symbol references an indexed file path
  for (const node of graph.nodes) {
    if (node.kind !== 'file' && node.path && !filePaths.has(node.path)) {
      errors.push(`${node.id}: path '${node.path}' has no matching file node.`);
    }
  }

  for (const edge of graph.edges) {
    if (!edge || typeof edge !== 'object') {
      errors.push('Every entry in edges[] must be an object.');
      continue;
    }
    if (!EDGE_KINDS.has(edge.kind)) {
      errors.push(`Edge ${edge.source} -> ${edge.target}: invalid kind '${edge.kind}'.`);
    }
    if (!nodeIds.has(edge.source)) {
      errors.push(`Edge source '${edge.source}' does not exist in nodes[].`);
    }
    const isExtTarget = typeof edge.target === 'string' && EXT_ID_REGEX.test(edge.target);
    if (isExtTarget) {
      if (edge.kind !== 'imports') {
        errors.push(
          `Edge ${edge.source} -> ${edge.target}: external target 'ext:' is only allowed on 'imports' edges.`
        );
      }
    } else if (!nodeIds.has(edge.target)) {
      errors.push(`Edge target '${edge.target}' does not exist in nodes[].`);
    }
    if (edge.line !== undefined && (!Number.isInteger(edge.line) || edge.line < 1)) {
      errors.push(`Edge ${edge.source} -> ${edge.target}: line must be an integer >= 1.`);
    }
  }

  for (const item of graph.unresolved || []) {
    if (!item || typeof item !== 'object') {
      errors.push('Every entry in unresolved[] must be an object.');
      continue;
    }
    if (!nodeIds.has(item.source)) {
      errors.push(`Unresolved ref source '${item.source}' does not exist in nodes[].`);
    }
    if (!UNRESOLVED_KINDS.has(item.kind)) {
      errors.push(`Unresolved ref '${item.name}': invalid kind '${item.kind}'.`);
    }
    if (typeof item.name !== 'string' || !item.name) {
      errors.push(`Unresolved ref from '${item.source}': missing name.`);
    }
    if (!Number.isInteger(item.line) || item.line < 1) {
      errors.push(`Unresolved ref '${item.name}': line must be an integer >= 1.`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function buildAdjacency(graph) {
  const nodeById = new Map();
  const outgoing = new Map();
  const incoming = new Map();
  const unresolvedBySource = new Map();

  for (const n of graph.nodes || []) {
    nodeById.set(n.id, n);
    outgoing.set(n.id, []);
    incoming.set(n.id, []);
  }

  for (const e of graph.edges || []) {
    if (!outgoing.has(e.source)) outgoing.set(e.source, []);
    outgoing.get(e.source).push(e);
    if (!incoming.has(e.target)) incoming.set(e.target, []);
    incoming.get(e.target).push(e);
  }

  for (const u of graph.unresolved || []) {
    if (!unresolvedBySource.has(u.source)) unresolvedBySource.set(u.source, []);
    unresolvedBySource.get(u.source).push(u);
  }

  return { nodeById, outgoing, incoming, unresolvedBySource };
}

function parseKindFilter(kindsRaw, fallbackSet) {
  if (!kindsRaw) return fallbackSet;
  const parts = Array.isArray(kindsRaw)
    ? kindsRaw
    : String(kindsRaw)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  if (parts.length === 0) return fallbackSet;
  for (const k of parts) {
    if (!EDGE_KINDS.has(k)) {
      throw new Error(`Unknown edge kind '${k}'. Allowed: ${[...EDGE_KINDS].join(', ')}`);
    }
  }
  return new Set(parts);
}

function bfsSubgraph(adj, startId, { direction, maxDepth, allowedKinds }) {
  if (!adj.nodeById.has(startId)) {
    throw new Error(`Node '${startId}' not found in graph.`);
  }

  const visitedDepth = new Map([[startId, 0]]);
  const queue = [{ id: startId, depth: 0 }];
  const traversedEdges = [];
  const edgeSeen = new Set();

  while (queue.length > 0) {
    const { id, depth } = queue.shift();
    if (depth >= maxDepth) continue;

    const edgeList = direction === 'out' ? adj.outgoing.get(id) || [] : adj.incoming.get(id) || [];
    for (const edge of edgeList) {
      if (allowedKinds && !allowedKinds.has(edge.kind)) continue;
      const eKey = `${edge.source}\0${edge.target}\0${edge.kind}\0${edge.line ?? 0}`;
      if (!edgeSeen.has(eKey)) {
        edgeSeen.add(eKey);
        traversedEdges.push(edge);
      }
      const nextId = direction === 'out' ? edge.target : edge.source;
      if (!visitedDepth.has(nextId)) {
        visitedDepth.set(nextId, depth + 1);
        if (adj.nodeById.has(nextId)) {
          queue.push({ id: nextId, depth: depth + 1 });
        }
      }
    }
  }

  const results = [];
  for (const [id, depth] of visitedDepth.entries()) {
    if (id === startId) continue;
    const node = adj.nodeById.get(id) || { id, kind: 'external' };
    results.push({ depth, node });
  }
  results.sort((a, b) => a.depth - b.depth || compareStrings(a.node.id, b.node.id));

  return {
    root: adj.nodeById.get(startId),
    direction,
    max_depth: maxDepth,
    count: results.length,
    nodes: results,
    edges: traversedEdges,
  };
}

function findShortestPath(adj, fromId, toId, allowedKinds) {
  if (!adj.nodeById.has(fromId)) {
    throw new Error(`Start node '${fromId}' not found in graph.`);
  }
  if (!adj.nodeById.has(toId) && !toId.startsWith('ext:')) {
    throw new Error(`Target node '${toId}' not found in graph.`);
  }
  if (fromId === toId) {
    return { found: true, length: 0, nodes: [adj.nodeById.get(fromId)], edges: [] };
  }

  const prev = new Map(); // nodeId -> { from, edge }
  const visited = new Set([fromId]);
  const queue = [fromId];

  while (queue.length > 0) {
    const curr = queue.shift();
    for (const edge of adj.outgoing.get(curr) || []) {
      if (allowedKinds && !allowedKinds.has(edge.kind)) continue;
      const next = edge.target;
      if (visited.has(next)) continue;
      visited.add(next);
      prev.set(next, { from: curr, edge });
      if (next === toId) {
        const pathNodes = [];
        const pathEdges = [];
        let cursor = toId;
        while (cursor !== fromId) {
          const step = prev.get(cursor);
          pathEdges.unshift(step.edge);
          pathNodes.unshift(adj.nodeById.get(cursor) || { id: cursor, kind: 'external' });
          cursor = step.from;
        }
        pathNodes.unshift(adj.nodeById.get(fromId));
        return { found: true, length: pathEdges.length, nodes: pathNodes, edges: pathEdges };
      }
      if (adj.nodeById.has(next)) {
        queue.push(next);
      }
    }
  }

  return { found: false, length: null, nodes: [], edges: [] };
}

export function traverseGraph(graph, options = {}) {
  const adj = buildAdjacency(graph);
  const depth =
    Number.isInteger(options.depth) && options.depth >= 1 ? options.depth : 1;

  if (options.search) {
    const needle = String(options.search).toLowerCase();
    const kindFilter = options.nodeKind || null;
    const matches = (graph.nodes || []).filter((n) => {
      if (kindFilter && n.kind !== kindFilter) return false;
      return (
        n.id.toLowerCase().includes(needle) ||
        n.name.toLowerCase().includes(needle) ||
        (n.qualified_name && n.qualified_name.toLowerCase().includes(needle)) ||
        n.path.toLowerCase().includes(needle)
      );
    });
    return { mode: 'search', query: options.search, count: matches.length, nodes: matches };
  }

  if (options.node) {
    const node = adj.nodeById.get(options.node);
    if (!node) throw new Error(`Node '${options.node}' not found in graph.`);
    const allowedKinds = parseKindFilter(options.kinds, null);
    const filterEdges = (list) =>
      allowedKinds ? list.filter((e) => allowedKinds.has(e.kind)) : list;
    return {
      mode: 'node',
      node,
      outgoing: filterEdges(adj.outgoing.get(node.id) || []),
      incoming: filterEdges(adj.incoming.get(node.id) || []),
      unresolved: adj.unresolvedBySource.get(node.id) || [],
    };
  }

  if (options.callers) {
    return {
      mode: 'callers',
      ...bfsSubgraph(adj, options.callers, {
        direction: 'in',
        maxDepth: depth,
        allowedKinds: new Set(['calls']),
      }),
    };
  }

  if (options.callees) {
    return {
      mode: 'callees',
      ...bfsSubgraph(adj, options.callees, {
        direction: 'out',
        maxDepth: depth,
        allowedKinds: new Set(['calls']),
      }),
    };
  }

  if (options.deps) {
    return {
      mode: 'deps',
      ...bfsSubgraph(adj, options.deps, {
        direction: 'out',
        maxDepth: depth,
        allowedKinds: parseKindFilter(options.kinds, DEPENDENCY_EDGE_KINDS),
      }),
    };
  }

  if (options.dependents || options.impact) {
    const targetId = options.dependents || options.impact;
    return {
      mode: options.impact ? 'impact' : 'dependents',
      ...bfsSubgraph(adj, targetId, {
        direction: 'in',
        maxDepth: options.depth ? depth : options.impact ? 3 : 1,
        allowedKinds: parseKindFilter(options.kinds, DEPENDENCY_EDGE_KINDS),
      }),
    };
  }

  if (options.hierarchy) {
    const maxDepth = options.depth ? depth : 10;
    const ancestors = bfsSubgraph(adj, options.hierarchy, {
      direction: 'out',
      maxDepth,
      allowedKinds: HIERARCHY_EDGE_KINDS,
    });
    const descendants = bfsSubgraph(adj, options.hierarchy, {
      direction: 'in',
      maxDepth,
      allowedKinds: HIERARCHY_EDGE_KINDS,
    });
    return {
      mode: 'hierarchy',
      root: ancestors.root,
      ancestors: ancestors.nodes,
      descendants: descendants.nodes,
      edges: [...ancestors.edges, ...descendants.edges],
    };
  }

  if (options.from && options.to) {
    return {
      mode: 'path',
      from: options.from,
      to: options.to,
      ...findShortestPath(adj, options.from, options.to, parseKindFilter(options.kinds, null)),
    };
  }

  return { mode: 'stats', stats: buildStats(graph) };
}
