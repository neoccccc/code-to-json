import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  GRAPH_VERSION,
  canonicalizeGraph,
  sha256Buffer,
  toPosixPath,
} from './canonical.mjs';
import {
  loadTsConfigPaths,
  loadWorkspacePackages,
  resolveTypeScriptGraph,
} from './resolver.mjs';
import { getTsDialectForPath, parseTypeScriptFile } from './ts-ast.mjs';

const IGNORED_DIRS = new Set([
  '.git',
  '.fact-index',
  '.fact_work',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.cache',
  '.husky',
  '.github',
  'docs',
  'ai-docs',
]);

const IGNORED_REL_PREFIXES = [
  '.github/skills/',
  '.agents/skills/',
  '.agent/skills/',
  '.claude/skills/',
];

const TEST_OR_FIXTURE_DIR_REGEX =
  /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|__snapshots__|fixtures|testdata|test|tests|e2e|cypress|playwright)\//i;
const TEST_OR_FIXTURE_FILE_REGEX =
  /(?:^|\/)[^/]+\.(?:test|spec|stories|story|mock|mocks|fixture|fixtures)\.[^/]+$/i;
const GENERATED_OR_MINIFIED_REGEX = /\.(?:min|bundle)\.(?:ts|tsx|js|mjs|cjs)$|\.(?:map|snap)$/i;

export function isTestOrFixturePath(posixRelPath) {
  if (!posixRelPath) return false;
  return (
    TEST_OR_FIXTURE_DIR_REGEX.test(posixRelPath) ||
    TEST_OR_FIXTURE_FILE_REGEX.test(posixRelPath)
  );
}

function runGit(repoRoot, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function parseGitRemoteToRepoId(remoteUrl) {
  if (!remoteUrl) return null;
  const sshMatch = remoteUrl.match(/^[^@]+@[^:]+:([^/]+\/.+?)(?:\.git)?$/);
  if (sshMatch) return sshMatch[1];
  try {
    const parsed = new URL(remoteUrl);
    const cleaned = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
    if (cleaned) return cleaned;
  } catch {
    // ignore malformed URL
  }
  return null;
}

function readRootPackageName(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof parsed.name === 'string' && parsed.name.trim().length > 0
      ? parsed.name.trim()
      : null;
  } catch {
    return null;
  }
}

function shouldSkipPath(posixRelPath, { includeTests = false } = {}) {
  if (!posixRelPath) return true;
  if (!getTsDialectForPath(posixRelPath)) return true;
  for (const prefix of IGNORED_REL_PREFIXES) {
    if (posixRelPath.startsWith(prefix)) return true;
  }
  const parts = posixRelPath.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (IGNORED_DIRS.has(parts[i])) return true;
  }
  if (GENERATED_OR_MINIFIED_REGEX.test(posixRelPath)) return true;
  if (!includeTests && isTestOrFixturePath(posixRelPath)) return true;
  return false;
}

function walkFilesystemFallback(repoRoot, { includeTests = false } = {}) {
  const results = [];
  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(currentDir, entry.name));
      } else if (entry.isFile()) {
        const rel = toPosixPath(path.relative(repoRoot, path.join(currentDir, entry.name)));
        if (!shouldSkipPath(rel, { includeTests })) {
          results.push(rel);
        }
      }
    }
  }
  walk(repoRoot);
  return results.sort();
}

function listTsFiles(repoRoot, { includeTests = false } = {}) {
  const insideGit = runGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  if (insideGit === 'true') {
    const out = runGit(repoRoot, ['ls-files', '-co', '--exclude-standard', '-z']);
    if (out !== null) {
      return out
        .split('\0')
        .map((p) => toPosixPath(p))
        .filter((p) => p && !shouldSkipPath(p, { includeTests }))
        .filter((p) => {
          try {
            const st = fs.lstatSync(path.join(repoRoot, p));
            return !st.isSymbolicLink() && st.isFile();
          } catch {
            return false;
          }
        })
        .sort();
    }
  }
  return walkFilesystemFallback(repoRoot, { includeTests });
}

function getHeaderMetadata(repoRoot, repoIdOverride = null) {
  const commit = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const statusOut = runGit(repoRoot, ['status', '--porcelain']);
  const dirty = statusOut ? statusOut.length > 0 : false;
  const remoteUrl = runGit(repoRoot, ['config', '--get', 'remote.origin.url']);
  const remoteId = parseGitRemoteToRepoId(remoteUrl);
  const rootPkgName = readRootPackageName(repoRoot);
  const fallbackName = path.basename(path.resolve(repoRoot));

  return {
    snapshot: {
      commit: commit || null,
      dirty,
      generated_at: new Date().toISOString(),
    },
    repo: {
      id: repoIdOverride || remoteId || rootPkgName || fallbackName,
      name: rootPkgName || fallbackName,
    },
  };
}

export async function scanRepository(
  repoRoot,
  { repoId = null, includeTests = false } = {}
) {
  const absRoot = path.resolve(repoRoot);
  const tsRelFiles = listTsFiles(absRoot, { includeTests });
  const knownRelSet = new Set(tsRelFiles);
  const tsConfig = loadTsConfigPaths(absRoot);
  const workspacePackages = loadWorkspacePackages(absRoot);
  const { snapshot, repo } = getHeaderMetadata(absRoot, repoId);

  const parsedByPath = new Map();
  for (const rel of tsRelFiles) {
    const buf = fs.readFileSync(path.join(absRoot, rel));
    const fileHash = sha256Buffer(buf);
    const parsed = await parseTypeScriptFile(rel, buf.toString('utf8'), fileHash);
    if (parsed) {
      parsedByPath.set(rel, parsed);
    }
  }

  const { nodes, edges, unresolved } = resolveTypeScriptGraph(
    parsedByPath,
    knownRelSet,
    tsConfig,
    workspacePackages
  );

  return canonicalizeGraph({
    version: GRAPH_VERSION,
    snapshot,
    repo,
    nodes,
    edges,
    unresolved,
  });
}

/**
 * Synchronize an existing code_graph.json with the current repository state and
 * emit a deterministic node/file diff report so decoupled enrichment files can
 * detect added, modified, shifted, and deleted node IDs without losing hashes.
 */
export async function syncRepository(
  repoRoot,
  existingGraph,
  { includeTests = undefined } = {}
) {
  const prevFiles = (existingGraph.nodes || []).filter((n) => n.kind === 'file');
  const effectiveIncludeTests =
    includeTests !== undefined
      ? Boolean(includeTests)
      : prevFiles.some((f) => isTestOrFixturePath(f.path));

  const nextGraph = await scanRepository(repoRoot, {
    repoId: existingGraph.repo?.id || null,
    includeTests: effectiveIncludeTests,
  });

  const prevFileHashByPath = new Map(prevFiles.map((f) => [f.path, f.hash]));
  const nextFiles = nextGraph.nodes.filter((n) => n.kind === 'file');
  const nextFileHashByPath = new Map(nextFiles.map((f) => [f.path, f.hash]));

  const filesAdded = [];
  const filesModified = [];
  const filesUnchanged = [];
  const filesDeleted = [];

  for (const [p, hash] of nextFileHashByPath.entries()) {
    if (!prevFileHashByPath.has(p)) {
      filesAdded.push(p);
    } else if (prevFileHashByPath.get(p) !== hash) {
      filesModified.push(p);
    } else {
      filesUnchanged.push(p);
    }
  }
  for (const p of prevFileHashByPath.keys()) {
    if (!nextFileHashByPath.has(p)) filesDeleted.push(p);
  }

  const prevNodesById = new Map((existingGraph.nodes || []).map((n) => [n.id, n]));
  const nextNodesById = new Map(nextGraph.nodes.map((n) => [n.id, n]));

  const nodesAdded = [];
  const nodesModified = [];
  const nodesShifted = [];
  const nodesDeleted = [];

  for (const [id, nextNode] of nextNodesById.entries()) {
    const prevNode = prevNodesById.get(id);
    if (!prevNode) {
      nodesAdded.push(id);
    } else if (prevNode.hash !== nextNode.hash) {
      nodesModified.push(id);
    } else if (
      prevNode.lines[0] !== nextNode.lines[0] ||
      prevNode.lines[1] !== nextNode.lines[1]
    ) {
      nodesShifted.push(id);
    }
  }
  for (const id of prevNodesById.keys()) {
    if (!nextNodesById.has(id)) nodesDeleted.push(id);
  }

  return {
    graph: nextGraph,
    report: {
      files_added: filesAdded.length,
      files_modified: filesModified.length,
      files_unchanged: filesUnchanged.length,
      files_deleted: filesDeleted.length,
      nodes_added: nodesAdded,
      nodes_modified: nodesModified,
      nodes_shifted: nodesShifted,
      nodes_deleted: nodesDeleted,
    },
  };
}
