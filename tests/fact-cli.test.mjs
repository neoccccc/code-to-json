import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readJsonFile, writeCanonicalIndex } from '../skills/code-to-json/scripts/lib/canonical.mjs';
import { buildTodo, linkLoadedIndexes, queryIndex } from '../skills/code-to-json/scripts/lib/link-query.mjs';
import { applyPatch, validateIndex } from '../skills/code-to-json/scripts/lib/patch-validate.mjs';
import { scanRepository, syncRepository } from '../skills/code-to-json/scripts/lib/repo-scan.mjs';

const BOOTSTRAP_CLI_PATH = path.resolve('skills/code-to-json/scripts/fact-cli.mjs');
const UPDATE_CLI_PATH = path.resolve('skills/fact-index-update/scripts/fact-cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `c2j-${prefix}-`));
}

function writeFiles(root, fileMap) {
  for (const [relPath, content] of Object.entries(fileMap)) {
    const abs = path.join(root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('JS AST scan extracts exhaustive public/private symbols, docstrings, constants, env_keys, and resolved calls', async (t) => {
  const tmp = makeTempDir('ast');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'package.json': JSON.stringify(
      {
        name: '@acme/sample-app',
        version: '1.2.0',
        type: 'module',
        scripts: { test: 'node --test', start: 'node src/server.js' },
        dependencies: { fastify: '^5.0.0' },
      },
      null,
      2
    ),
    'src/math.js': `/**
 * Multiplies value by factor.
 */
export function multiply(value, factor = 2) {
  function clamp(n) {
    return n < 0 ? 0 : n;
  }
  return clamp(value * factor);
}

const INTERNAL_LIMIT = 100;
`,
    'src/server.js': `import { multiply } from './math.js';

const { PORT = '3000', API_SECRET } = process.env;
export const DEFAULT_TIMEOUT_MS = 5000;

export class OrderProcessor {
  constructor(db) {
    this.db = db;
  }

  process(amount) {
    const total = multiply(amount, 3);
    return this.#format(total, process.env.REGION);
  }

  #format(total, region) {
    return { total, region, port: PORT, secret: Boolean(API_SECRET) };
  }
}
`,
  });

  git(tmp, ['init', '-b', 'main']);
  git(tmp, ['remote', 'add', 'origin', 'git@github.com:acme/sample-app.git']);
  git(tmp, ['add', '.']);
  git(tmp, ['commit', '-m', 'init']);

  const index = await scanRepository(tmp);

  assert.equal(index.repo.id, 'acme/sample-app');
  assert.deepEqual(index.repo.languages, ['javascript', 'json']);
  assert.equal(index.repo.packages[0].name, '@acme/sample-app');
  assert.equal(index.repo.dependencies[0].name, 'fastify');

  const serverFile = index.files.find((f) => f.id === 'file:src/server.js');
  assert.ok(serverFile);
  assert.deepEqual(serverFile.env_keys, ['API_SECRET', 'PORT', 'REGION']);
  assert.deepEqual(serverFile.exports, ['DEFAULT_TIMEOUT_MS', 'OrderProcessor']);
  assert.equal(serverFile.imports[0].resolved_file, 'file:src/math.js');

  const symById = new Map(index.symbols.map((s) => [s.id, s]));

  // Exported function + JSDoc + nested private helper call
  const multSym = symById.get('sym:src/math.js#multiply:function');
  assert.ok(multSym);
  assert.equal(multSym.exported, true);
  assert.equal(multSym.docstring, 'Multiplies value by factor.');
  assert.deepEqual(multSym.calls, ['sym:src/math.js#multiply.clamp:function']);

  // Nested private function inside multiply
  const clampSym = symById.get('sym:src/math.js#multiply.clamp:function');
  assert.ok(clampSym);
  assert.equal(clampSym.exported, false);

  // Private constant with primitive literal value
  const limitSym = symById.get('sym:src/math.js#INTERNAL_LIMIT:constant');
  assert.ok(limitSym);
  assert.equal(limitSym.exported, false);
  assert.equal(limitSym.value, 100);

  // Exported constant
  const timeoutSym = symById.get('sym:src/server.js#DEFAULT_TIMEOUT_MS:constant');
  assert.ok(timeoutSym);
  assert.equal(timeoutSym.exported, true);
  assert.equal(timeoutSym.value, 5000);

  // Class method resolving cross-file imported call `multiply`
  const processSym = symById.get('sym:src/server.js#OrderProcessor.process:method');
  assert.ok(processSym);
  assert.ok(processSym.calls.includes('sym:src/math.js#multiply:function'));
});

test('patch and validate enforce non-empty concrete data and valid source bounds', async (t) => {
  const tmp = makeTempDir('validate');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/app.js': `export function start() {\n  return 42;\n}\n`,
  });

  const baseIndex = await scanRepository(tmp, { repoId: 'acme/app' });

  // 1. Reject empty data: {}
  const badEmptyData = applyPatch(baseIndex, {
    facts: [
      {
        id: 'fact:overview:app-entry',
        category: 'overview',
        statement: 'App starts at src/app.js.',
        data: {},
        sources: [{ file: 'file:src/app.js', symbol: 'sym:src/app.js#start:function', lines: [1, 3] }],
      },
    ],
  });
  assert.equal(badEmptyData.ok, false);
  assert.match(badEmptyData.errors[0], /fact\.data is required/);

  // 2. Reject interface missing role/identifiers
  const badInterface = applyPatch(baseIndex, {
    facts: [
      {
        id: 'fact:interface:bad-route',
        category: 'interface',
        statement: 'Exposes route.',
        data: { channel: 'HTTP' },
        sources: [{ file: 'file:src/app.js', symbol: null, lines: [1, 3] }],
      },
    ],
  });
  assert.equal(badInterface.ok, false);
  assert.ok(badInterface.errors.some((e) => e.includes('fact.data.role')));

  // 3. Accept valid concrete patch and pass strict validation
  const goodPatch = applyPatch(baseIndex, {
    file_summaries: { 'file:src/app.js': 'Application entrypoint module.' },
    symbol_summaries: { 'sym:src/app.js#start:function': 'Returns constant startup value 42.' },
    facts: [
      {
        id: 'fact:overview:app-entry',
        category: 'overview',
        statement: 'Application enters via start() in src/app.js.',
        data: {
          entrypoints: ['file:src/app.js', 'sym:src/app.js#start:function'],
        },
        sources: [{ file: 'file:src/app.js', symbol: 'sym:src/app.js#start:function', lines: [1, 3] }],
      },
    ],
  });
  assert.equal(goodPatch.ok, true);

  const strictCheck = validateIndex(goodPatch.index, { strict: true });
  assert.equal(strictCheck.ok, true, JSON.stringify(strictCheck.errors));
});

test('incremental PR sync preserves shifted unchanged symbols, flags modified facts stale, and handles renames', async (t) => {
  const tmp = makeTempDir('sync');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/service.js': `export function firstStep(x) {
  return x + 1;
}

export function secondStep(y) {
  return y * 10;
}
`,
    'src/util.js': `export function formatId(id) {
  return String(id).trim();
}
`,
  });

  const initial = await scanRepository(tmp, { repoId: 'acme/sync-demo' });
  const enriched = applyPatch(initial, {
    file_summaries: {
      'file:src/service.js': 'Core step functions.',
      'file:src/util.js': 'ID formatting utility.',
    },
    symbol_summaries: {
      'sym:src/service.js#firstStep:function': 'Increments x by 1.',
      'sym:src/service.js#secondStep:function': 'Multiplies y by 10.',
      'sym:src/util.js#formatId:function': 'Trims ID string.',
    },
    facts: [
      {
        id: 'fact:constraint:first-step-increment',
        category: 'constraint',
        statement: 'firstStep increments input by 1.',
        data: { targets: ['sym:src/service.js#firstStep:function'], values: { increment: 1 } },
        sources: [{ file: 'file:src/service.js', symbol: 'sym:src/service.js#firstStep:function', lines: [1, 3] }],
      },
      {
        id: 'fact:constraint:second-step-multiplier',
        category: 'constraint',
        statement: 'secondStep multiplies input by 10.',
        data: { targets: ['sym:src/service.js#secondStep:function'], values: { multiplier: 10 } },
        sources: [{ file: 'file:src/service.js', symbol: 'sym:src/service.js#secondStep:function', lines: [5, 7] }],
      },
      {
        id: 'fact:architecture:id-formatter',
        category: 'architecture',
        statement: 'Formatting lives in util module.',
        data: { targets: ['file:src/util.js'] },
        sources: [{ file: 'file:src/util.js', symbol: 'sym:src/util.js#formatId:function', lines: [1, 3] }],
      },
    ],
  }).index;

  // Simulate PR:
  // 1. Add lines at top of src/service.js AND modify `firstStep` (increment 1 -> 5), while `secondStep` shifts down UNCHANGED!
  // 2. Rename `src/util.js` -> `src/helpers/id-util.js` without changing content!
  fs.rmSync(path.join(tmp, 'src/util.js'));
  writeFiles(tmp, {
    'src/service.js': `// Added header banner in PR
// Line 2
// Line 3
export function bannerHelper() {
  return 'v2';
}

export function firstStep(x) {
  return x + 5;
}

export function secondStep(y) {
  return y * 10;
}
`,
    'src/helpers/id-util.js': `export function formatId(id) {
  return String(id).trim();
}
`,
  });

  const { index: synced, report } = await syncRepository(tmp, enriched);

  // `secondStep` shifted from lines [5, 7] -> [12, 14], NOT modified!
  assert.deepEqual(report.shifted_unchanged_symbols, ['sym:src/service.js#secondStep:function']);
  assert.deepEqual(report.modified_symbols, ['sym:src/service.js#firstStep:function']);
  assert.deepEqual(report.added_symbols, ['sym:src/service.js#bannerHelper:function']);
  assert.deepEqual(report.renamed_files, [{ from: 'file:src/util.js', to: 'file:src/helpers/id-util.js' }]);

  const symMap = new Map(synced.symbols.map((s) => [s.id, s]));
  const secondSym = symMap.get('sym:src/service.js#secondStep:function');
  assert.deepEqual(secondSym.lines, [12, 14]);
  assert.equal(secondSym.stale, false);
  assert.equal(secondSym.summary, 'Multiplies y by 10.');

  // Renamed file symbol kept its summary and is NOT stale!
  const renamedSym = symMap.get('sym:src/helpers/id-util.js#formatId:function');
  assert.ok(renamedSym);
  assert.equal(renamedSym.stale, false);
  assert.equal(renamedSym.summary, 'Trims ID string.');

  // Only `fact:constraint:first-step-increment` became stale; `second-step-multiplier` updated lines [12, 14] & stayed fresh!
  assert.deepEqual(report.stale_facts, ['fact:constraint:first-step-increment']);
  const factMap = new Map(synced.facts.map((f) => [f.id, f]));
  const secondFact = factMap.get('fact:constraint:second-step-multiplier');
  assert.equal(secondFact.stale, false);
  assert.deepEqual(secondFact.sources[0].lines, [12, 14]);

  const renamedFact = factMap.get('fact:architecture:id-formatter');
  assert.equal(renamedFact.stale, false);
  assert.equal(renamedFact.sources[0].file, 'file:src/helpers/id-util.js');
  assert.equal(renamedFact.sources[0].symbol, 'sym:src/helpers/id-util.js#formatId:function');
});

test('multi-repo link connects custom CDK packages, provider/consumer identifiers, async callbacks, and preserves manual links', async (t) => {
  const tmp = makeTempDir('multirepo');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoFramework = path.join(tmp, 'framework-repo');
  const repoWorkflow = path.join(tmp, 'workflow-repo');

  writeFiles(repoFramework, {
    'package.json': JSON.stringify({ name: '@acme/cdk-framework', version: '3.0.0', type: 'module' }, null, 2),
    'src/cdk.js': `export class WorkflowConstruct {\n  constructor(scope, id, props) { this.props = props; }\n}\n`,
    'src/dispatch.js': `export async function triggerWorkflow(docId) {\n  return invoke(process.env.WORKFLOW_TARGET, { docId });\n}\n`,
    'src/snsCallback.js': `export async function onExternalDone(msg) {\n  return msg.docId;\n}\n`,
  });

  writeFiles(repoWorkflow, {
    'package.json': JSON.stringify(
      {
        name: '@acme/doc-workflow-service',
        version: '1.0.0',
        type: 'module',
        dependencies: { '@acme/cdk-framework': '^3.0.0' },
      },
      null,
      2
    ),
    'infra/stack.js': `import { WorkflowConstruct } from '@acme/cdk-framework';\nexport function buildStack(app) {\n  return new WorkflowConstruct(app, 'DocWorkflow', { target: '/ocr/\${stage}/workflow-fn', timeout: 60 });\n}\n`,
    'src/handler.js': `export async function handler(event) {\n  return fetch(process.env.VENDOR_URL, { body: JSON.stringify({ docId: event.docId, callback: 'ocr-\${stage}-external-done' }) });\n}\n`,
  });

  const fwScan = await scanRepository(repoFramework, { repoId: 'acme/framework-repo' });
  const wfScan = await scanRepository(repoWorkflow, { repoId: 'acme/workflow-repo' });

  const fwEnriched = applyPatch(fwScan, {
    facts: [
      {
        id: 'fact:interface:consumer-workflow-dispatch',
        category: 'interface',
        statement: 'Dispatches OCR workflow via /ocr/{stage}/workflow-fn.',
        data: {
          role: 'consumer',
          channel: 'WorkflowInvoke',
          identifiers: ['/ocr/{stage}/workflow-fn'],
          inputs: ['docId'],
        },
        sources: [{ file: 'file:src/dispatch.js', symbol: 'sym:src/dispatch.js#triggerWorkflow:function', lines: [1, 3] }],
      },
      {
        id: 'fact:interface:provider-external-done-callback',
        category: 'interface',
        statement: 'Subscribes to ocr-{stage}-external-done completion notifications.',
        data: {
          role: 'provider',
          channel: 'TopicSubscription',
          identifiers: ['ocr-${env}-external-done'],
          inputs: ['docId'],
        },
        sources: [{ file: 'file:src/snsCallback.js', symbol: 'sym:src/snsCallback.js#onExternalDone:function', lines: [1, 3] }],
      },
    ],
  }).index;

  const wfEnriched = applyPatch(wfScan, {
    facts: [
      {
        id: 'fact:interface:provider-doc-workflow',
        category: 'interface',
        statement: 'Registers DocWorkflow handler on /ocr/${stage}/workflow-fn with timeout 60.',
        data: {
          role: 'provider',
          channel: 'WorkflowConstruct',
          identifiers: ['DocWorkflow', '/ocr/${stage}/workflow-fn'],
          inputs: ['docId'],
          values: { timeout: 60 },
        },
        sources: [
          { file: 'file:infra/stack.js', symbol: 'sym:infra/stack.js#buildStack:function', lines: [2, 4] },
          { file: 'file:src/handler.js', symbol: 'sym:src/handler.js#handler:function', lines: [1, 3] },
        ],
      },
      {
        id: 'fact:interface:consumer-external-vendor',
        category: 'interface',
        statement: 'Sends document job to VENDOR_URL with callback topic ocr-${stage}-external-done.',
        data: {
          role: 'consumer',
          channel: 'HTTPS',
          identifiers: ['VENDOR_URL'],
          callback_identifiers: ['ocr-${stage}-external-done'],
          inputs: ['docId'],
        },
        links: [
          {
            repo: 'external/ocr-vendor',
            target_id: 'vendor-job-api',
            relation: 'calls_external',
            origin: 'manual',
          },
        ],
        sources: [{ file: 'file:src/handler.js', symbol: 'sym:src/handler.js#handler:function', lines: [1, 3] }],
      },
    ],
  }).index;

  const { entries, report } = linkLoadedIndexes([
    { key: 'fw', index: fwEnriched },
    { key: 'wf', index: wfEnriched },
  ]);

  // 1. Package dependency linked Repo B -> Framework Repo
  assert.equal(report.package_links.length, 1);
  assert.equal(entries[1].index.repo.dependencies[0].resolved_repo, 'acme/framework-repo');

  // 2. Direct workflow invocation + async callback loop both linked!
  assert.equal(report.interface_links.length, 2);

  const wfVendorFact = entries[1].index.facts.find(
    (f) => f.id === 'fact:interface:consumer-external-vendor'
  );
  // Both manual external link AND auto-linked callback to framework-repo are present!
  assert.equal(wfVendorFact.links.length, 2);
  assert.ok(wfVendorFact.links.some((l) => l.origin === 'manual' && l.repo === 'external/ocr-vendor'));
  assert.ok(
    wfVendorFact.links.some(
      (l) =>
        l.origin === 'linked' &&
        l.repo === 'acme/framework-repo' &&
        l.target_id === 'fact:interface:provider-external-done-callback' &&
        l.relation === 'async_callback_to'
    )
  );

  // 3. Query slicing for Document Contracts works cleanly
  const providerSlice = queryIndex(entries[1].index, {
    section: 'facts',
    category: 'interface',
    role: 'provider',
  });
  assert.equal(providerSlice.facts.length, 1);
  assert.equal(providerSlice.facts[0].id, 'fact:interface:provider-doc-workflow');

  // 4. End-to-end CLI binary execution smoke test across both skill launchers
  const fwPath = path.join(tmp, 'fw-index.json');
  writeCanonicalIndex(fwPath, entries[0].index);
  const bootstrapCliOut = JSON.parse(
    execFileSync('node', [BOOTSTRAP_CLI_PATH, 'validate', '--index', fwPath], { encoding: 'utf8' })
  );
  assert.equal(bootstrapCliOut.ok, true);

  const updateCliOut = JSON.parse(
    execFileSync('node', [UPDATE_CLI_PATH, 'status', '--index', fwPath], { encoding: 'utf8' })
  );
  assert.equal(updateCliOut.repo_id, 'acme/framework-repo');
});

test('Tree-sitter AST refs + fact.data IDs cascade staleness across multi-hop constants, callers, topological todo, and patch', async (t) => {
  const tmp = makeTempDir('cascade');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/config.js': `export const BASE_MB = 10;\n`,
    'src/limits.js': `import { BASE_MB } from './config.js';\nexport const MAX_BYTES = BASE_MB * 1024 * 1024;\n`,
    'src/upload.js': `import { MAX_BYTES } from './limits.js';\nexport function handleUpload(size) {\n  if (size > MAX_BYTES) throw new Error('TooLarge');\n  return true;\n}\n`,
  });

  const initial = await scanRepository(tmp, { repoId: 'acme/upload-svc' });

  // Verify Tree-sitter extracted non-call constant `refs` deterministically!
  const symMap0 = new Map(initial.symbols.map((s) => [s.id, s]));
  assert.deepEqual(symMap0.get('sym:src/limits.js#MAX_BYTES:constant').refs, [
    'sym:src/config.js#BASE_MB:constant',
  ]);
  assert.deepEqual(symMap0.get('sym:src/upload.js#handleUpload:function').refs, [
    'sym:src/limits.js#MAX_BYTES:constant',
  ]);

  const enriched = applyPatch(initial, {
    file_summaries: {
      'file:src/config.js': 'Base upload config.',
      'file:src/limits.js': 'Computed byte limits.',
      'file:src/upload.js': 'Upload endpoint handler.',
    },
    symbol_summaries: {
      'sym:src/config.js#BASE_MB:constant': 'Base upload cap in MB.',
      'sym:src/limits.js#MAX_BYTES:constant': 'Derived byte limit.',
      'sym:src/upload.js#handleUpload:function': 'Rejects payloads above MAX_BYTES.',
    },
    facts: [
      {
        id: 'fact:config:base-upload-mb',
        category: 'config',
        statement: 'BASE_MB defaults to 10.',
        data: { keys: ['BASE_MB'], defaults: { BASE_MB: 10 } },
        sources: [{ file: 'file:src/config.js', symbol: 'sym:src/config.js#BASE_MB:constant', lines: [1, 1] }],
      },
      {
        id: 'fact:interface:provider-upload',
        category: 'interface',
        statement: 'handleUpload enforces a 10MB payload ceiling.',
        data: {
          role: 'provider',
          channel: 'Function',
          identifiers: ['handleUpload'],
          values: { maxMb: 10 },
        },
        sources: [{ file: 'file:src/upload.js', symbol: 'sym:src/upload.js#handleUpload:function', lines: [2, 5] }],
      },
      {
        id: 'fact:flow:upload-pipeline',
        category: 'flow',
        statement: 'Upload flow validates size via provider-upload interface (10MB cap).',
        data: {
          trigger: 'uploadRequest',
          steps: ['fact:interface:provider-upload'],
        },
        sources: [{ file: 'file:src/upload.js', symbol: 'sym:src/upload.js#handleUpload:function', lines: [2, 5] }],
      },
    ],
  }).index;

  // Edit ONLY src/config.js (10 -> 50)! Leave limits.js and upload.js untouched!
  writeFiles(tmp, {
    'src/config.js': `export const BASE_MB = 50;\n`,
  });

  const { index: synced, report } = await syncRepository(tmp, enriched);

  // All 3 facts deterministically cascaded to stale without any agent `depends_on`!
  assert.deepEqual(report.stale_facts, [
    'fact:config:base-upload-mb',
    'fact:flow:upload-pipeline',
    'fact:interface:provider-upload',
  ]);

  const postUploadFact = synced.facts.find((f) => f.id === 'fact:interface:provider-upload');
  assert.equal(postUploadFact.stale, true);
  assert.match(postUploadFact.stale_reason, /upstream_symbol_changed:sym:src\/config\.js#BASE_MB:constant->sym:src\/upload\.js#handleUpload:function/);

  // Verify topological ordering in `todo`: depth 0 base facts come BEFORE depth 1 composite flow fact!
  const todo = buildTodo(synced);
  const depths = new Map(todo.stale_facts.map((f) => [f.id, f.dependency_depth]));
  assert.equal(depths.get('fact:config:base-upload-mb'), 0);
  assert.equal(depths.get('fact:interface:provider-upload'), 0);
  assert.equal(depths.get('fact:flow:upload-pipeline'), 1);
  assert.equal(todo.stale_facts.at(-1).id, 'fact:flow:upload-pipeline');

  // Verify `patch` safety net: if agent refreshes everything first, then later updates `provider-upload` ALONE,
  // `upload-pipeline` automatically flips back to stale so `validate --strict` catches it!
  const allResolved = applyPatch(synced, {
    mark_fresh: ['file:src/config.js', 'sym:src/config.js#BASE_MB:constant'],
    facts: [
      {
        id: 'fact:config:base-upload-mb',
        category: 'config',
        statement: 'BASE_MB defaults to 50.',
        data: { keys: ['BASE_MB'], defaults: { BASE_MB: 50 } },
        sources: [{ file: 'file:src/config.js', symbol: 'sym:src/config.js#BASE_MB:constant', lines: [1, 1] }],
      },
      {
        id: 'fact:interface:provider-upload',
        category: 'interface',
        statement: 'handleUpload enforces a 50MB payload ceiling.',
        data: { role: 'provider', channel: 'Function', identifiers: ['handleUpload'], values: { maxMb: 50 } },
        sources: [{ file: 'file:src/upload.js', symbol: 'sym:src/upload.js#handleUpload:function', lines: [2, 5] }],
      },
      {
        id: 'fact:flow:upload-pipeline',
        category: 'flow',
        statement: 'Upload flow validates size via provider-upload interface (50MB cap).',
        data: { trigger: 'uploadRequest', steps: ['fact:interface:provider-upload'] },
        sources: [{ file: 'file:src/upload.js', symbol: 'sym:src/upload.js#handleUpload:function', lines: [2, 5] }],
      },
    ],
  }).index;
  assert.equal(validateIndex(allResolved, { strict: true }).ok, true);

  // Now update ONLY `fact:interface:provider-upload` (50 -> 100) without updating `fact:flow:upload-pipeline`
  const partialPatch = applyPatch(allResolved, {
    facts: [
      {
        id: 'fact:interface:provider-upload',
        category: 'interface',
        statement: 'handleUpload enforces a 100MB payload ceiling.',
        data: { role: 'provider', channel: 'Function', identifiers: ['handleUpload'], values: { maxMb: 100 } },
        sources: [{ file: 'file:src/upload.js', symbol: 'sym:src/upload.js#handleUpload:function', lines: [2, 5] }],
      },
    ],
  }).index;

  const flowAfterPartial = partialPatch.facts.find((f) => f.id === 'fact:flow:upload-pipeline');
  assert.equal(flowAfterPartial.stale, true);
  assert.equal(flowAfterPartial.stale_reason, 'upstream_fact_updated:fact:interface:provider-upload');
  assert.equal(validateIndex(partialPatch, { strict: true }).ok, false);
});

test('body-only helper change stays bounded to 1 hop while cross-repo target_hash change cascades across repos', async (t) => {
  const tmp = makeTempDir('bounded-and-cross');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');

  writeFiles(repoA, {
    'src/logger.js': `export function logMsg(msg) {\n  return '[v1] ' + msg;\n}\n`,
    'src/mid.js': `import { logMsg } from './logger.js';\nexport function runMid(x) {\n  return logMsg(x);\n}\n`,
    'src/top.js': `import { runMid } from './mid.js';\nexport function runTop(x) {\n  return runMid(x);\n}\n`,
  });

  writeFiles(repoB, {
    'src/provider.js': `export function handleRpc(req) {\n  return req.docId;\n}\n`,
  });

  const scanA = await scanRepository(repoA, { repoId: 'acme/repo-a' });
  const scanB = await scanRepository(repoB, { repoId: 'acme/repo-b' });

  const enrichedA = applyPatch(scanA, {
    facts: [
      {
        id: 'fact:architecture:mid-layer',
        category: 'architecture',
        statement: 'runMid formats messages via logger.',
        data: { targets: ['sym:src/mid.js#runMid:function'] },
        sources: [{ file: 'file:src/mid.js', symbol: 'sym:src/mid.js#runMid:function', lines: [2, 4] }],
      },
      {
        id: 'fact:architecture:top-layer',
        category: 'architecture',
        statement: 'runTop delegates to runMid.',
        data: { targets: ['sym:src/top.js#runTop:function'] },
        sources: [{ file: 'file:src/top.js', symbol: 'sym:src/top.js#runTop:function', lines: [2, 4] }],
      },
      {
        id: 'fact:interface:consumer-rpc',
        category: 'interface',
        statement: 'Calls doc-rpc with docId.',
        data: { role: 'consumer', channel: 'RPC', identifiers: ['doc-rpc'], inputs: ['docId'] },
        sources: [{ file: 'file:src/top.js', symbol: 'sym:src/top.js#runTop:function', lines: [2, 4] }],
      },
      {
        id: 'fact:flow:top-rpc-flow',
        category: 'flow',
        statement: 'Executes consumer-rpc during top flow.',
        data: { trigger: 'runTop', steps: ['fact:interface:consumer-rpc'] },
        sources: [{ file: 'file:src/top.js', symbol: 'sym:src/top.js#runTop:function', lines: [2, 4] }],
      },
    ],
  }).index;

  const enrichedB = applyPatch(scanB, {
    facts: [
      {
        id: 'fact:interface:provider-rpc',
        category: 'interface',
        statement: 'Provides doc-rpc accepting docId.',
        data: { role: 'provider', channel: 'RPC', identifiers: ['doc-rpc'], inputs: ['docId'] },
        sources: [{ file: 'file:src/provider.js', symbol: 'sym:src/provider.js#handleRpc:function', lines: [1, 3] }],
      },
    ],
  }).index;

  // 1. Test bounded 1-hop body-only change in Repo A (`logMsg` body changes '[v1]' -> '[v2]', signature identical!)
  writeFiles(repoA, {
    'src/logger.js': `export function logMsg(msg) {\n  return '[v2] ' + msg;\n}\n`,
  });
  const { index: syncedA } = await syncRepository(repoA, enrichedA);
  const midFact = syncedA.facts.find((f) => f.id === 'fact:architecture:mid-layer');
  const topFact = syncedA.facts.find((f) => f.id === 'fact:architecture:top-layer');
  assert.equal(midFact.stale, true); // 1-hop direct caller IS flagged
  assert.equal(topFact.stale, false); // 2-hop caller is NOT spammed by internal logger body tweak!

  // 2. Test cross-repo target_hash cascade when Repo B updates its provider contract!
  const linked1 = linkLoadedIndexes([
    { key: 'a', index: enrichedA },
    { key: 'b', index: enrichedB },
  ]);
  assert.deepEqual(linked1.report.cross_repo_stale_facts, []);

  // Repo B adds required `tenantId` input to `provider-rpc`
  const updatedB = applyPatch(linked1.entries[1].index, {
    facts: [
      {
        id: 'fact:interface:provider-rpc',
        category: 'interface',
        statement: 'Provides doc-rpc accepting docId and tenantId.',
        data: { role: 'provider', channel: 'RPC', identifiers: ['doc-rpc'], inputs: ['docId', 'tenantId'] },
        sources: [{ file: 'file:src/provider.js', symbol: 'sym:src/provider.js#handleRpc:function', lines: [1, 3] }],
      },
    ],
  }).index;

  const linked2 = linkLoadedIndexes([
    { key: 'a', index: linked1.entries[0].index },
    { key: 'b', index: updatedB },
  ]);

  // Both Repo A's `consumer-rpc` AND Repo A's `top-rpc-flow` (which references `consumer-rpc`) cascaded to stale!
  assert.deepEqual(linked2.report.cross_repo_stale_facts, [
    'acme/repo-a::fact:flow:top-rpc-flow',
    'acme/repo-a::fact:interface:consumer-rpc',
  ]);
});

test('both skills include standalone package.json and run cleanly when copied into an isolated target repo .github/skills/', (t) => {
  const targetRepo = makeTempDir('isolated-github-skills');
  t.after(() => fs.rmSync(targetRepo, { recursive: true, force: true }));

  const ghSkillsDir = path.join(targetRepo, '.github/skills');
  const destBootstrap = path.join(ghSkillsDir, 'code-to-json');
  const destUpdate = path.join(ghSkillsDir, 'fact-index-update');
  fs.mkdirSync(ghSkillsDir, { recursive: true });
  fs.cpSync(path.resolve('skills/code-to-json'), destBootstrap, { recursive: true });
  fs.cpSync(path.resolve('skills/fact-index-update'), destUpdate, { recursive: true });

  // Verify standalone package.json exists in each skill and no vendor folder exists
  const bootstrapPkg = readJsonFile(path.join(destBootstrap, 'package.json'));
  const updatePkg = readJsonFile(path.join(destUpdate, 'package.json'));
  assert.ok(bootstrapPkg.dependencies['web-tree-sitter']);
  assert.ok(bootstrapPkg.dependencies['tree-sitter-wasms']);
  assert.ok(updatePkg.dependencies['web-tree-sitter']);
  assert.equal(fs.existsSync(path.join(destBootstrap, 'scripts/vendor')), false);
  assert.equal(fs.existsSync(path.join(destUpdate, 'scripts/vendor')), false);

  // Verify shared CLI scripts & JSON schema stay byte-identical across both skills
  assert.equal(
    fs.readFileSync(path.join(destBootstrap, 'scripts/fact-cli.mjs'), 'utf8'),
    fs.readFileSync(path.join(destUpdate, 'scripts/fact-cli.mjs'), 'utf8')
  );
  assert.equal(
    fs.readFileSync(path.join(destBootstrap, 'references/fact_index.schema.json'), 'utf8'),
    fs.readFileSync(path.join(destUpdate, 'references/fact_index.schema.json'), 'utf8')
  );
  for (const libFile of fs.readdirSync(path.join(destBootstrap, 'scripts/lib'))) {
    assert.equal(
      fs.readFileSync(path.join(destBootstrap, 'scripts/lib', libFile), 'utf8'),
      fs.readFileSync(path.join(destUpdate, 'scripts/lib', libFile), 'utf8'),
      `Mismatch in scripts/lib/${libFile} between code-to-json and fact-index-update`
    );
  }

  // Simulate `npm install --prefix <skill>` offline inside sandbox by linking installed packages
  fs.symlinkSync(path.resolve('node_modules'), path.join(destBootstrap, 'node_modules'));
  fs.symlinkSync(path.resolve('node_modules'), path.join(destUpdate, 'node_modules'));

  writeFiles(targetRepo, {
    'src/worker.js': `export const RETRIES = 3;\nexport function runJob(id) {\n  return { id, retries: RETRIES };\n}\n`,
  });

  const copiedBootstrapCli = path.join(ghSkillsDir, 'code-to-json/scripts/fact-cli.mjs');
  const copiedUpdateCli = path.join(ghSkillsDir, 'fact-index-update/scripts/fact-cli.mjs');

  // 1. Run standalone `code-to-json` `scan` from `.github/skills/code-to-json/`
  const scanRes = JSON.parse(
    execFileSync('node', [copiedBootstrapCli, 'scan', '--repo', targetRepo], { encoding: 'utf8' })
  );
  assert.equal(scanRes.ok, true);

  // Ensure `.github/skills/` files themselves were ignored during scan!
  const index = readJsonFile(path.join(targetRepo, 'fact_index.json'));
  assert.deepEqual(
    index.files.map((f) => f.path),
    ['src/worker.js']
  );
  assert.equal(index.symbols.length, 2);

  // 2. Patch a fact and run standalone `fact-index-update` `sync` + `validate` from `.github/skills/fact-index-update/`
  const patchPayload = JSON.stringify({
    file_summaries: { 'file:src/worker.js': 'Job worker module.' },
    symbol_summaries: {
      'sym:src/worker.js#RETRIES:constant': 'Max retry count.',
      'sym:src/worker.js#runJob:function': 'Runs job with RETRIES.',
    },
    facts: [
      {
        id: 'fact:constraint:worker-retries',
        category: 'constraint',
        statement: 'runJob enforces 3 retries.',
        data: { targets: ['sym:src/worker.js#runJob:function'], values: { retries: 3 } },
        sources: [{ file: 'file:src/worker.js', symbol: 'sym:src/worker.js#runJob:function', lines: [2, 4] }],
      },
    ],
  });
  execFileSync('node', [copiedBootstrapCli, 'patch', '--index', path.join(targetRepo, 'fact_index.json'), '--input', '-'], {
    input: patchPayload,
    encoding: 'utf8',
  });

  // Modify RETRIES = 5 -> verify standalone `fact-index-update` `sync` cascades `worker-retries` to stale!
  writeFiles(targetRepo, {
    'src/worker.js': `export const RETRIES = 5;\nexport function runJob(id) {\n  return { id, retries: RETRIES };\n}\n`,
  });
  const syncRes = JSON.parse(
    execFileSync('node', [copiedUpdateCli, 'sync', '--repo', targetRepo], { encoding: 'utf8' })
  );
  assert.equal(syncRes.ok, true);
  assert.deepEqual(syncRes.report.stale_facts, ['fact:constraint:worker-retries']);
});

test('TypeScript + TSX scan extracts interfaces, types, enums, private/object helpers, tsconfig paths, NodeNext .js->.ts, and enforces strict completeness gates', async (t) => {
  const tmp = makeTempDir('typescript-strict');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'tsconfig.json': `{
      // JSONC comment in tsconfig
      "compilerOptions": {
        "baseUrl": ".",
        "paths": {
          "@domain/*": ["src/domain/*"],
        },
      },
    }`,
    'src/domain/types.ts': `export interface OrderPayload {
  orderId: string;
  amount: number;
}
export type CurrencyCode = 'USD' | 'CAD';
export enum OrderState {
  Created = 'CREATED',
  Paid = 'PAID',
}
`,
    'src/domain/index.ts': `export * from './types.js';\n`,
    'src/handlers/order.ts': `import type { OrderPayload, CurrencyCode } from '@domain/index';

const internalHelpers = {
  clampAmount: (val: number): number => (val < 0 ? 0 : val),
  formatCurrency(code: CurrencyCode): string {
    return code.toLowerCase();
  },
};

export abstract class BaseHandler {
  private readonly maxRetries = 3;
  protected abstract validate(input: OrderPayload): boolean;
}

export class OrderHandler extends BaseHandler {
  protected validate(input: OrderPayload): boolean {
    return internalHelpers.clampAmount(input.amount) > 0;
  }

  public handle = async (payload: OrderPayload): Promise<string> => {
    const cur = (process.env.DEFAULT_CURRENCY || 'USD') as CurrencyCode;
    if (!this.validate(payload)) throw new Error('Invalid');
    return internalHelpers.formatCurrency(cur);
  };
}
`,
    'src/ui/Badge.tsx': `import { OrderState } from '../domain/types.js';
export function StatusBadge(props: { state: OrderState }) {
  const label = props.state === OrderState.Paid ? 'Paid' : 'Open';
  return <span>{label}</span>;
}
`,
  });

  const index = await scanRepository(tmp, { repoId: 'acme/ts-service' });
  const symIds = new Set(index.symbols.map((s) => s.id));

  // 1. All TypeScript interfaces, types, enums, abstract classes, private properties, arrow methods, object helpers, and TSX components extracted!
  assert.ok(symIds.has('sym:src/domain/types.ts#OrderPayload:interface'));
  assert.ok(symIds.has('sym:src/domain/types.ts#CurrencyCode:type'));
  assert.ok(symIds.has('sym:src/domain/types.ts#OrderState:enum'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#internalHelpers:constant'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#internalHelpers.clampAmount:method'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#internalHelpers.formatCurrency:method'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#BaseHandler:class'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#BaseHandler.maxRetries:property'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#BaseHandler.validate:method'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#OrderHandler:class'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#OrderHandler.validate:method'));
  assert.ok(symIds.has('sym:src/handlers/order.ts#OrderHandler.handle:method'));
  assert.ok(symIds.has('sym:src/ui/Badge.tsx#StatusBadge:function'));

  // 2. Verify tsconfig `@domain/index` barrel + NodeNext `../domain/types.js` -> `.ts` resolution AND TS type `refs`!
  const symMap = new Map(index.symbols.map((s) => [s.id, s]));
  const handleMethod = symMap.get('sym:src/handlers/order.ts#OrderHandler.handle:method');
  assert.ok(handleMethod.refs.includes('sym:src/domain/types.ts#OrderPayload:interface'));
  assert.ok(handleMethod.refs.includes('sym:src/domain/types.ts#CurrencyCode:type'));
  assert.ok(handleMethod.calls.includes('sym:src/handlers/order.ts#internalHelpers.formatCurrency:method'));

  const badgeSym = symMap.get('sym:src/ui/Badge.tsx#StatusBadge:function');
  assert.ok(badgeSym.refs.includes('sym:src/domain/types.ts#OrderState:enum'));

  // 3. Verify `validate --strict` REJECTS partial lazy indexing!
  const lazyPatch = applyPatch(index, {
    facts: [
      {
        id: 'fact:overview:ts-entry',
        category: 'overview',
        statement: 'OrderHandler handles orders.',
        data: { entrypoints: ['file:src/handlers/order.ts'] },
        sources: [{ file: 'file:src/handlers/order.ts', symbol: null, lines: [1, 10] }],
      },
    ],
  }).index;

  const lazyValidation = validateIndex(lazyPatch, { strict: true });
  assert.equal(lazyValidation.ok, false);
  // Must flag missing file summaries, missing symbol summaries, uncovered env key DEFAULT_CURRENCY, and uncovered dirs (src/domain, src/ui)!
  assert.ok(lazyValidation.errors.some((e) => e.includes('code/config file(s) are missing summary')));
  assert.ok(lazyValidation.errors.some((e) => e.includes('public/private symbol(s) are missing summary')));
  assert.ok(lazyValidation.errors.some((e) => e.includes('DEFAULT_CURRENCY')));
  assert.ok(lazyValidation.errors.some((e) => e.includes('src/domain')));
  assert.ok(lazyValidation.errors.some((e) => e.includes('src/ui')));

  // 4. Populate complete summaries + env config + directory facts -> passes `validate --strict`!
  const fileSummaries = {};
  for (const f of lazyPatch.files) {
    fileSummaries[f.id] = `Summary for ${f.path}.`;
  }
  const symbolSummaries = {};
  for (const s of lazyPatch.symbols) {
    symbolSummaries[s.id] = `Summary for ${s.qualified_name}.`;
  }

  const completePatch = applyPatch(lazyPatch, {
    file_summaries: fileSummaries,
    symbol_summaries: symbolSummaries,
    facts: [
      {
        id: 'fact:config:default-currency',
        category: 'config',
        statement: 'DEFAULT_CURRENCY configures fallback order currency (default USD).',
        data: { keys: ['DEFAULT_CURRENCY'], defaults: { DEFAULT_CURRENCY: 'USD' } },
        sources: [{ file: 'file:src/handlers/order.ts', symbol: 'sym:src/handlers/order.ts#OrderHandler.handle:method', lines: [20, 24] }],
      },
      {
        id: 'fact:data:order-payload',
        category: 'data',
        statement: 'OrderPayload defines orderId and amount.',
        data: { name: 'OrderPayload', fields: ['orderId', 'amount'] },
        sources: [{ file: 'file:src/domain/types.ts', symbol: 'sym:src/domain/types.ts#OrderPayload:interface', lines: [1, 4] }],
      },
      {
        id: 'fact:interface:ui-status-badge',
        category: 'interface',
        statement: 'StatusBadge renders Paid vs Open label for OrderState.',
        data: { role: 'provider', channel: 'Component', identifiers: ['StatusBadge'], inputs: ['state'] },
        sources: [{ file: 'file:src/ui/Badge.tsx', symbol: 'sym:src/ui/Badge.tsx#StatusBadge:function', lines: [2, 5] }],
      },
    ],
  }).index;

  const strictPass = validateIndex(completePatch, { strict: true });
  assert.equal(strictPass.ok, true, JSON.stringify(strictPass.errors));
  assert.equal(buildTodo(completePatch).progress.complete, true);
});
