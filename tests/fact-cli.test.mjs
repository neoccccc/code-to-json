import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readJsonFile, writeCanonicalIndex } from '../skills/code-to-json/scripts/lib/canonical.mjs';
import {
  buildPlan,
  buildStatus,
  buildTodo,
  linkLoadedIndexes,
  queryIndex,
} from '../skills/code-to-json/scripts/lib/link-query.mjs';
import {
  applyPatch,
  buildNestedClosureSet,
  getSymbolEnrichmentTier,
  validateIndex,
} from '../skills/code-to-json/scripts/lib/patch-validate.mjs';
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
  assert.deepEqual(index.repo.languages, ['javascript']);
  assert.equal(index.files.some((f) => f.path === 'package.json'), false);
  assert.deepEqual(index.repo.packages, []);
  assert.deepEqual(index.repo.dependencies, []);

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
        id: 'fact:interface:app-entry',
        category: 'interface',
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

  // 3. Accept valid concrete patch (with file_tags & symbol_tags) and pass strict validation
  const goodPatch = applyPatch(baseIndex, {
    file_summaries: { 'file:src/app.js': 'Application entrypoint module.' },
    file_details: {
      'file:src/app.js': {
        role: 'Application entrypoint module.',
        responsibilities: ['Exports the start() application entrypoint.'],
      },
    },
    file_tags: {
      'file:src/app.js': ['interface'],
    },
    symbol_summaries: { 'sym:src/app.js#start:function': 'Returns constant startup value 42.' },
    symbol_details: {
      'sym:src/app.js#start:function': {
        purpose: 'Provides the application startup value.',
        behavior: ['Returns numeric literal 42.'],
        outputs: 'number (42)',
        side_effects: [],
        errors: [],
      },
    },
    symbol_tags: {
      'sym:src/app.js#start:function': ['interface'],
    },
    facts: [
      {
        id: 'fact:interface:app-entry',
        category: 'interface',
        tags: ['interface'],
        statement: 'Application exposes start() in src/app.js.',
        data: {
          role: 'provider',
          channel: 'ModuleExport',
          identifiers: ['start'],
        },
        sources: [{ file: 'file:src/app.js', symbol: 'sym:src/app.js#start:function', lines: [1, 3] }],
      },
    ],
  });
  assert.equal(goodPatch.ok, true, JSON.stringify(goodPatch.errors));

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
    file_tags: {
      'file:src/service.js': ['domain'],
      'file:src/util.js': ['utility'],
    },
    symbol_summaries: {
      'sym:src/service.js#firstStep:function': 'Increments x by 1.',
      'sym:src/service.js#secondStep:function': 'Multiplies y by 10.',
      'sym:src/util.js#formatId:function': 'Trims ID string.',
    },
    symbol_tags: {
      'sym:src/service.js#firstStep:function': ['domain'],
      'sym:src/service.js#secondStep:function': ['domain'],
      'sym:src/util.js#formatId:function': ['utility'],
    },
    facts: [
      {
        id: 'fact:flow:first-step-increment',
        category: 'flow',
        statement: 'firstStep increments input by 1.',
        data: { trigger: 'firstStep', steps: ['sym:src/service.js#firstStep:function'], values: { increment: 1 } },
        sources: [{ file: 'file:src/service.js', symbol: 'sym:src/service.js#firstStep:function', lines: [1, 3] }],
      },
      {
        id: 'fact:flow:second-step-multiplier',
        category: 'flow',
        statement: 'secondStep multiplies input by 10.',
        data: { trigger: 'secondStep', steps: ['sym:src/service.js#secondStep:function'], values: { multiplier: 10 } },
        sources: [{ file: 'file:src/service.js', symbol: 'sym:src/service.js#secondStep:function', lines: [5, 7] }],
      },
      {
        id: 'fact:interface:id-formatter',
        category: 'interface',
        statement: 'Formatting helper exposed from util module.',
        data: { role: 'provider', channel: 'Helper', identifiers: ['formatId'], values: { target: 'file:src/util.js' } },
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
  assert.deepEqual(secondSym.tags, ['domain']);

  // Renamed file symbol kept its summary/tags and is NOT stale!
  const renamedSym = symMap.get('sym:src/helpers/id-util.js#formatId:function');
  assert.ok(renamedSym);
  assert.equal(renamedSym.stale, false);
  assert.equal(renamedSym.summary, 'Trims ID string.');
  assert.deepEqual(renamedSym.tags, ['utility']);

  // Only `fact:flow:first-step-increment` became stale; `second-step-multiplier` updated lines [12, 14] & stayed fresh!
  assert.deepEqual(report.stale_facts, ['fact:flow:first-step-increment']);
  const factMap = new Map(synced.facts.map((f) => [f.id, f]));
  const secondFact = factMap.get('fact:flow:second-step-multiplier');
  assert.equal(secondFact.stale, false);
  assert.deepEqual(secondFact.sources[0].lines, [12, 14]);

  const renamedFact = factMap.get('fact:interface:id-formatter');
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
  fwScan.repo.packages = [
    { ecosystem: 'npm', name: '@acme/cdk-framework', version: '3.0.0', path: '.' },
  ];
  wfScan.repo.dependencies = [
    {
      ecosystem: 'npm',
      name: '@acme/cdk-framework',
      version: '^3.0.0',
      scope: 'runtime',
      source: 'package.json',
      resolved_repo: null,
    },
  ];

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
    file_details: {
      'file:src/config.js': {
        role: 'Upload configuration constants.',
        responsibilities: ['Defines BASE_MB upload size ceiling.'],
      },
      'file:src/limits.js': {
        role: 'Derived upload byte limit module.',
        responsibilities: ['Computes MAX_BYTES from BASE_MB.'],
      },
      'file:src/upload.js': {
        role: 'Upload validation handler.',
        responsibilities: ['Validates upload payload size against MAX_BYTES.'],
      },
    },
    file_tags: {
      'file:src/config.js': ['config'],
      'file:src/limits.js': ['config'],
      'file:src/upload.js': ['interface', 'security'],
    },
    symbol_summaries: {
      'sym:src/config.js#BASE_MB:constant': 'Base upload cap in MB.',
      'sym:src/limits.js#MAX_BYTES:constant': 'Derived byte limit.',
      'sym:src/upload.js#handleUpload:function': 'Rejects payloads above MAX_BYTES.',
    },
    symbol_tags: {
      'sym:src/config.js#BASE_MB:constant': ['config'],
      'sym:src/limits.js#MAX_BYTES:constant': ['config'],
      'sym:src/upload.js#handleUpload:function': ['interface', 'security'],
    },
    symbol_details: {
      'sym:src/config.js#BASE_MB:constant': {
        purpose: 'Defines the base upload size limit in megabytes.',
      },
      'sym:src/limits.js#MAX_BYTES:constant': {
        purpose: 'Derives the maximum upload size in bytes from BASE_MB.',
      },
      'sym:src/upload.js#handleUpload:function': {
        purpose: 'Validates upload payload size against MAX_BYTES.',
        behavior: ['Checks whether size exceeds MAX_BYTES and throws TooLarge or returns true.'],
        inputs: { size: 'Payload size in bytes.' },
        outputs: 'boolean (true when payload size is within MAX_BYTES)',
        side_effects: [],
        errors: ["Throws Error('TooLarge') when size > MAX_BYTES."],
      },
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
        id: 'fact:flow:mid-layer',
        category: 'flow',
        statement: 'runMid formats messages via logger.',
        data: { trigger: 'runMid', steps: ['sym:src/mid.js#runMid:function'] },
        sources: [{ file: 'file:src/mid.js', symbol: 'sym:src/mid.js#runMid:function', lines: [2, 4] }],
      },
      {
        id: 'fact:flow:top-layer',
        category: 'flow',
        statement: 'runTop delegates to runMid.',
        data: { trigger: 'runTop', steps: ['sym:src/top.js#runTop:function'] },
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
  const midFact = syncedA.facts.find((f) => f.id === 'fact:flow:mid-layer');
  const topFact = syncedA.facts.find((f) => f.id === 'fact:flow:top-layer');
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

  // Verify shared CLI scripts & JSON schemas stay byte-identical across both skills
  assert.equal(
    fs.readFileSync(path.join(destBootstrap, 'scripts/fact-cli.mjs'), 'utf8'),
    fs.readFileSync(path.join(destUpdate, 'scripts/fact-cli.mjs'), 'utf8')
  );
  assert.equal(
    fs.readFileSync(path.join(destBootstrap, 'references/fact_index.schema.json'), 'utf8'),
    fs.readFileSync(path.join(destUpdate, 'references/fact_index.schema.json'), 'utf8')
  );
  assert.equal(
    fs.readFileSync(path.join(destBootstrap, 'references/taxonomy.schema.json'), 'utf8'),
    fs.readFileSync(path.join(destUpdate, 'references/taxonomy.schema.json'), 'utf8')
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

  // Ensure `.github/skills/` and `ai-docs/` files themselves were ignored during scan!
  const defaultIndexPath = path.join(targetRepo, 'ai-docs', 'fact_index.json');
  const index = readJsonFile(defaultIndexPath);
  assert.deepEqual(
    index.files.map((f) => f.path),
    ['src/worker.js']
  );
  assert.equal(index.symbols.length, 2);

  // 2. Patch a fact and run standalone `fact-index-update` `sync` + `validate` from `.github/skills/fact-index-update/`
  const patchPayload = JSON.stringify({
    file_summaries: { 'file:src/worker.js': 'Job worker module.' },
    file_tags: { 'file:src/worker.js': ['domain'] },
    symbol_summaries: {
      'sym:src/worker.js#RETRIES:constant': 'Max retry count.',
      'sym:src/worker.js#runJob:function': 'Runs job with RETRIES.',
    },
    symbol_tags: {
      'sym:src/worker.js#RETRIES:constant': ['config'],
      'sym:src/worker.js#runJob:function': ['domain'],
    },
    facts: [
      {
        id: 'fact:flow:worker-retries',
        category: 'flow',
        statement: 'runJob enforces 3 retries.',
        data: { trigger: 'runJob', steps: ['sym:src/worker.js#runJob:function'], values: { retries: 3 } },
        sources: [{ file: 'file:src/worker.js', symbol: 'sym:src/worker.js#runJob:function', lines: [2, 4] }],
      },
    ],
  });
  execFileSync('node', [copiedBootstrapCli, 'patch', '--index', defaultIndexPath, '--input', '-'], {
    input: patchPayload,
    encoding: 'utf8',
  });

  // Verify validate without --repo infers repo root from <repo>/ai-docs/fact_index.json
  const valRes = JSON.parse(
    execFileSync('node', [copiedUpdateCli, 'validate', '--index', defaultIndexPath], { encoding: 'utf8' })
  );
  assert.equal(valRes.ok, true);

  // Modify RETRIES = 5 -> verify standalone `fact-index-update` `sync` cascades `worker-retries` to stale!
  writeFiles(targetRepo, {
    'src/worker.js': `export const RETRIES = 5;\nexport function runJob(id) {\n  return { id, retries: RETRIES };\n}\n`,
  });
  const syncRes = JSON.parse(
    execFileSync('node', [copiedUpdateCli, 'sync', '--repo', targetRepo], { encoding: 'utf8' })
  );
  assert.equal(syncRes.ok, true);
  assert.deepEqual(syncRes.report.stale_facts, ['fact:flow:worker-retries']);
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
        id: 'fact:interface:ts-entry',
        category: 'interface',
        statement: 'OrderHandler handles orders.',
        data: { role: 'provider', channel: 'OrderHandler', identifiers: ['OrderHandler.handle'] },
        sources: [{ file: 'file:src/handlers/order.ts', symbol: null, lines: [1, 10] }],
      },
    ],
  }).index;

  const lazyValidation = validateIndex(lazyPatch, { strict: true });
  assert.equal(lazyValidation.ok, false);
  // Must flag missing file/symbol summaries, missing details, missing tags, and uncovered env key DEFAULT_CURRENCY!
  assert.ok(lazyValidation.errors.some((e) => e.includes('code/config file(s) are missing summary')));
  assert.ok(lazyValidation.errors.some((e) => e.includes('public/private symbol(s) are missing summary')));
  assert.ok(
    lazyValidation.errors.some((e) => e.includes('code/config file(s) are missing or have invalid details'))
  );
  assert.ok(lazyValidation.errors.some((e) => e.includes('symbol(s) are missing or have invalid details')));
  assert.ok(lazyValidation.errors.some((e) => e.includes('code/config file(s) are missing valid tags')));
  assert.ok(lazyValidation.errors.some((e) => e.includes('symbol(s) are missing valid tags')));
  assert.ok(lazyValidation.errors.some((e) => e.includes('DEFAULT_CURRENCY')));

  // 4. Populate complete summaries + details + tags + env config -> passes `validate --strict`!
  const fileSummaries = {};
  const fileDetails = {};
  const fileTags = {};
  for (const f of lazyPatch.files) {
    fileSummaries[f.id] = `Summary for ${f.path}.`;
    fileDetails[f.id] = {
      role: `Module ${f.path}.`,
      responsibilities: [`Implements ${f.path}.`],
    };
    fileTags[f.id] = ['domain'];
  }
  const symbolSummaries = {};
  const symbolTags = {};
  for (const s of lazyPatch.symbols) {
    symbolSummaries[s.id] = `Summary for ${s.qualified_name}.`;
    symbolTags[s.id] = ['domain'];
  }
  const symbolDetails = {
    'sym:src/domain/types.ts#OrderPayload:interface': {
      purpose: 'Represents an incoming order request payload.',
      fields: { orderId: 'Unique order identifier.', amount: 'Numeric order amount.' },
    },
    'sym:src/domain/types.ts#CurrencyCode:type': {
      purpose: 'Supported currency codes for orders.',
      invariants: ["Must be 'USD' or 'CAD'."],
    },
    'sym:src/domain/types.ts#OrderState:enum': {
      purpose: 'Lifecycle states of an order.',
      fields: { Created: 'Order created state.', Paid: 'Order paid state.' },
    },
    'sym:src/handlers/order.ts#internalHelpers:constant': {
      purpose: 'Container for internal amount clamping and currency formatting helpers.',
    },
    'sym:src/handlers/order.ts#internalHelpers.clampAmount:method': {
      behavior: ['Clamps negative numeric amounts to 0, otherwise returns val.'],
      inputs: { val: 'Raw numeric order amount.' },
      outputs: 'Non-negative clamped number.',
      side_effects: [],
      errors: [],
    },
    'sym:src/handlers/order.ts#internalHelpers.formatCurrency:method': {
      behavior: ['Normalizes CurrencyCode to lowercase string.'],
      inputs: { code: 'CurrencyCode enum/union string.' },
      outputs: 'Lowercase currency code string.',
      side_effects: [],
      errors: [],
    },
    'sym:src/handlers/order.ts#BaseHandler:class': {
      purpose: 'Abstract base order handler declaring retry limit and validate contract.',
      state: ['maxRetries: readonly retry cap initialized to 3.'],
    },
    'sym:src/handlers/order.ts#BaseHandler.maxRetries:property': {
      purpose: 'Readonly maximum retry count (3) for BaseHandler.',
    },
    'sym:src/handlers/order.ts#BaseHandler.validate:method': {
      behavior: ['Abstract validation contract implemented by subclasses.'],
      inputs: { input: 'OrderPayload to validate.' },
      outputs: 'Boolean indicating whether the payload is valid.',
      side_effects: [],
      errors: [],
    },
    'sym:src/handlers/order.ts#OrderHandler:class': {
      purpose: 'Concrete order handler validating payloads and resolving currency.',
      state: ['Inherits readonly maxRetries from BaseHandler.'],
    },
    'sym:src/handlers/order.ts#OrderHandler.validate:method': {
      behavior: ['Clamps input.amount via internalHelpers.clampAmount and returns whether it exceeds 0.'],
      inputs: { input: 'OrderPayload to validate.' },
      outputs: 'Boolean true when clamped amount > 0.',
      side_effects: [],
      errors: [],
    },
    'sym:src/handlers/order.ts#OrderHandler.handle:method': {
      behavior: [
        'Reads DEFAULT_CURRENCY fallback, validates payload, and formats the resolved currency code.',
      ],
      inputs: { payload: 'OrderPayload to process.' },
      outputs: 'Promise<string> normalized currency code.',
      side_effects: ['Reads process.env.DEFAULT_CURRENCY.'],
      errors: ["Throws Error('Invalid') when this.validate(payload) returns false."],
    },
    'sym:src/ui/Badge.tsx#StatusBadge:function': {
      behavior: ['Selects Paid or Open label from props.state and renders a span element.'],
      inputs: { props: 'Component props holding OrderState.' },
      outputs: 'JSX span element showing the order status label.',
      side_effects: [],
      errors: [],
    },
  };

  const completePatch = applyPatch(lazyPatch, {
    file_summaries: fileSummaries,
    file_details: fileDetails,
    file_tags: fileTags,
    symbol_summaries: symbolSummaries,
    symbol_details: symbolDetails,
    symbol_tags: symbolTags,
    facts: [
      {
        id: 'fact:config:default-currency',
        category: 'config',
        statement: 'DEFAULT_CURRENCY configures fallback order currency (default USD).',
        data: { keys: ['DEFAULT_CURRENCY'], defaults: { DEFAULT_CURRENCY: 'USD' } },
        sources: [{ file: 'file:src/handlers/order.ts', symbol: 'sym:src/handlers/order.ts#OrderHandler.handle:method', lines: [20, 24] }],
      },
    ],
  }).index;

  const strictPass = validateIndex(completePatch, { strict: true });
  assert.equal(strictPass.ok, true, JSON.stringify(strictPass.errors));
  assert.equal(buildTodo(completePatch).progress.complete, true);
});

test('symbols with docstrings still require symbol_summaries in todo, status, and strict validation', async (t) => {
  const tmp = makeTempDir('docstring-requires-summary');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/calc.js': `/**
 * Outdated comment: adds two numbers.
 */
export function compute(a, b) {
  return a * b;
}
`,
  });

  const scanned = await scanRepository(tmp, { repoId: 'acme/doc-test' });
  const sym = scanned.symbols.find((s) => s.id === 'sym:src/calc.js#compute:function');
  assert.ok(sym);
  assert.equal(sym.docstring, 'Outdated comment: adds two numbers.');
  assert.equal(sym.summary, null);

  // Status and todo must treat the symbol as needing both a summary and details despite its docstring
  const statusBefore = buildStatus(scanned);
  assert.equal(statusBefore.symbols.documented, 0);
  assert.equal(statusBefore.symbols.undocumented_required, 1);
  assert.equal(statusBefore.symbols.detailed, 0);
  assert.equal(statusBefore.symbols.undetailed_required, 1);

  const todoBefore = buildTodo(scanned);
  assert.equal(todoBefore.progress.undocumented_symbols_remaining, 1);
  assert.equal(todoBefore.progress.undetailed_symbols_remaining, 1);
  assert.deepEqual(
    todoBefore.files_by_directory.src[0].symbols_needing_summary.map((s) => s.id),
    ['sym:src/calc.js#compute:function']
  );

  // Patching only file summary/details/tags and fact without symbol_summaries/symbol_details/symbol_tags must fail strict validation
  const withoutSymSummary = applyPatch(scanned, {
    file_summaries: { 'file:src/calc.js': 'Calculation helper.' },
    file_details: {
      'file:src/calc.js': {
        role: 'Arithmetic helper module.',
        responsibilities: ['Exports compute() multiplication helper.'],
      },
    },
    file_tags: { 'file:src/calc.js': ['utility'] },
    facts: [
      {
        id: 'fact:interface:calc-entry',
        category: 'interface',
        statement: 'Calculation exposes compute().',
        data: { role: 'provider', channel: 'ModuleExport', identifiers: ['compute'] },
        sources: [{ file: 'file:src/calc.js', symbol: 'sym:src/calc.js#compute:function', lines: [4, 6] }],
      },
    ],
  }).index;

  const strictMissing = validateIndex(withoutSymSummary, { strict: true });
  assert.equal(strictMissing.ok, false);
  assert.ok(strictMissing.errors.some((e) => e.includes('sym:src/calc.js#compute:function')));
  assert.ok(strictMissing.errors.some((e) => e.includes('missing summary')));
  assert.ok(strictMissing.errors.some((e) => e.includes('missing or have invalid details')));
  assert.ok(strictMissing.errors.some((e) => e.includes('missing valid tags')));

  // Adding symbol_summaries, symbol_details, and symbol_tags resolves the gap and passes strict validation
  const withSymSummary = applyPatch(withoutSymSummary, {
    symbol_summaries: {
      'sym:src/calc.js#compute:function': 'Multiplies a and b (ignoring outdated docstring).',
    },
    symbol_details: {
      'sym:src/calc.js#compute:function': {
        purpose: 'Multiplies two numeric inputs.',
        behavior: ['Returns the product a * b.'],
        inputs: { a: 'First multiplicand.', b: 'Second multiplicand.' },
        outputs: 'Numeric product a * b.',
        side_effects: [],
        errors: [],
      },
    },
    symbol_tags: {
      'sym:src/calc.js#compute:function': ['utility'],
    },
  }).index;

  const statusAfter = buildStatus(withSymSummary);
  assert.equal(statusAfter.symbols.documented, 1);
  assert.equal(statusAfter.symbols.undocumented_required, 0);
  assert.equal(statusAfter.symbols.detailed, 1);
  assert.equal(statusAfter.symbols.undetailed_required, 0);

  const strictPass = validateIndex(withSymSummary, { strict: true });
  assert.equal(strictPass.ok, true, JSON.stringify(strictPass.errors));
  assert.equal(buildTodo(withSymSummary).progress.complete, true);
});

test('AST metadata extraction captures params, return_type, async, generator, throws, env_keys, branches, and isolates nested symbols', async (t) => {
  const tmp = makeTempDir('ast-metadata');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/meta.ts': `export async function processJob(
  id: string,
  retries: number = 3,
  tag?: string,
  ...flags: boolean[]
): Promise<string> {
  function innerCheck(val: number) {
    if (val < 0) {
      throw new RangeError('Negative value');
    }
    return process.env.INNER_KEY || 'ok';
  }
  const mode = flags.length > 0 ? 'strict' : 'fast';
  if (!id) {
    throw new Error('Missing id');
  }
  const base = process.env.OUTER_KEY || 'default';
  return \`\${base}:\${mode}:\${retries}:\${tag ?? ''}:\${innerCheck(retries)}\`;
}

export function* genItems(x: number) {
  yield x;
}
`,
    'src/patterns.js': `export const inc = x => x + 1;

export function configure({ limit = 15, dir = null } = {}) {
  return { limit, dir };
}
`,
  });

  const index = await scanRepository(tmp, { repoId: 'acme/ast-meta' });
  const symMap = new Map(index.symbols.map((s) => [s.id, s]));

  // Outer async function metadata & isolation from nested helper
  const outer = symMap.get('sym:src/meta.ts#processJob:function');
  assert.ok(outer);
  assert.equal(outer.async, true);
  assert.equal(outer.generator, false);
  assert.equal(outer.return_type, 'Promise<string>');
  assert.deepEqual(outer.params, [
    { name: 'id', type: 'string', default: null, optional: false, rest: false },
    { name: 'retries', type: 'number', default: '3', optional: true, rest: false },
    { name: 'tag', type: 'string', default: null, optional: true, rest: false },
    { name: 'flags', type: 'boolean[]', default: null, optional: false, rest: true },
  ]);
  assert.deepEqual(outer.throws, ["new Error('Missing id')"]);
  assert.deepEqual(outer.env_keys, ['OUTER_KEY']);
  assert.equal(outer.branches, 2);

  // Inner nested helper has its own isolated throws, env_keys, and branches
  const inner = symMap.get('sym:src/meta.ts#processJob.innerCheck:function');
  assert.ok(inner);
  assert.deepEqual(inner.throws, ["new RangeError('Negative value')"]);
  assert.deepEqual(inner.env_keys, ['INNER_KEY']);
  assert.equal(inner.branches, 1);

  // Generator function
  const gen = symMap.get('sym:src/meta.ts#genItems:function');
  assert.ok(gen);
  assert.equal(gen.generator, true);
  assert.equal(gen.async, false);

  // Unparenthesized arrow function
  const inc = symMap.get('sym:src/patterns.js#inc:function');
  assert.ok(inc);
  assert.deepEqual(inc.params, [
    { name: 'x', type: null, default: null, optional: false, rest: false },
  ]);

  // Destructured object params with defaults
  const configure = symMap.get('sym:src/patterns.js#configure:function');
  assert.ok(configure);
  assert.deepEqual(configure.params, [
    { name: 'limit', type: null, default: '15', optional: true, rest: false },
    { name: 'dir', type: null, default: 'null', optional: true, rest: false },
  ]);
});

test('dual summary + details validation gates enforce AST-backed rules on files, functions, and primitive constants', async (t) => {
  const tmp = makeTempDir('dual-gates');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/worker.js': `export const MAX_RETRIES = 3;

export function executeTask(taskId, attempt = 0) {
  const mode = attempt > 0 ? 'retry' : 'fresh';
  if (!taskId) {
    throw new Error('Missing taskId');
  }
  const endpoint = process.env.TASK_ENDPOINT || 'local';
  return \`\${endpoint}:\${mode}:\${taskId}\`;
}
`,
  });

  const scanned = await scanRepository(tmp, { repoId: 'acme/gates' });

  // 1. Unknown key in file_details
  const badFileKey = applyPatch(scanned, {
    file_details: {
      'file:src/worker.js': {
        role: 'Worker module.',
        responsibilities: ['Runs tasks.'],
        bogus_key: 'not allowed',
      },
    },
  });
  assert.equal(badFileKey.ok, false);
  assert.ok(badFileKey.errors.some((e) => e.includes("unknown file detail key 'bogus_key'")));

  // 2. Unknown key in symbol_details
  const badSymKey = applyPatch(scanned, {
    symbol_details: {
      'sym:src/worker.js#MAX_RETRIES:constant': {
        purpose: 'Retry cap.',
        unexpected: true,
      },
    },
  });
  assert.equal(badSymKey.ok, false);
  assert.ok(badSymKey.errors.some((e) => e.includes("unknown symbol detail key 'unexpected'")));

  // 3. Missing AST param in details.inputs
  const missingParam = applyPatch(scanned, {
    symbol_details: {
      'sym:src/worker.js#executeTask:function': {
        behavior: ['Selects mode and validates taskId.', 'Reads TASK_ENDPOINT and formats result.'],
        inputs: { taskId: 'Task identifier.' },
        outputs: 'Formatted execution string.',
        side_effects: ['Reads process.env.TASK_ENDPOINT.'],
        errors: ["Throws Error('Missing taskId') if taskId is falsy."],
      },
    },
  });
  assert.equal(missingParam.ok, false);
  assert.ok(missingParam.errors.some((e) => e.includes("details.inputs is missing param 'attempt'")));

  // 4. Empty errors: [] when AST throws is non-empty
  const emptyErrors = applyPatch(scanned, {
    symbol_details: {
      'sym:src/worker.js#executeTask:function': {
        behavior: ['Selects mode and validates taskId.', 'Reads TASK_ENDPOINT and formats result.'],
        inputs: { taskId: 'Task identifier.', attempt: 'Retry attempt count.' },
        outputs: 'Formatted execution string.',
        side_effects: ['Reads process.env.TASK_ENDPOINT.'],
        errors: [],
      },
    },
  });
  assert.equal(emptyErrors.ok, false);
  assert.ok(emptyErrors.errors.some((e) => e.includes('details.errors must be non-empty when symbol throws')));

  // 5. Missing env_key mention in details when AST env_keys is non-empty
  const missingEnvMention = applyPatch(scanned, {
    symbol_details: {
      'sym:src/worker.js#executeTask:function': {
        behavior: ['Selects mode and validates taskId.', 'Formats execution string.'],
        inputs: { taskId: 'Task identifier.', attempt: 'Retry attempt count.' },
        outputs: 'Formatted execution string.',
        side_effects: ['Reads process environment configuration.'],
        errors: ["Throws Error('Missing taskId') if taskId is falsy."],
      },
    },
  });
  assert.equal(missingEnvMention.ok, false);
  assert.ok(missingEnvMention.errors.some((e) => e.includes("details must document env key 'TASK_ENDPOINT'")));

  // 6. Only 1 behavior item on a function with branches >= 2
  const tooFewBehavior = applyPatch(scanned, {
    symbol_details: {
      'sym:src/worker.js#executeTask:function': {
        behavior: ['Validates taskId, reads TASK_ENDPOINT, and formats result.'],
        inputs: { taskId: 'Task identifier.', attempt: 'Retry attempt count.' },
        outputs: 'Formatted execution string.',
        side_effects: ['Reads process.env.TASK_ENDPOINT.'],
        errors: ["Throws Error('Missing taskId') if taskId is falsy."],
      },
    },
  });
  assert.equal(tooFewBehavior.ok, false);
  assert.ok(tooFewBehavior.errors.some((e) => e.includes('details.behavior must have at least 2 items')));

  // 7. Missing purpose on primitive constant
  const missingConstPurpose = applyPatch(scanned, {
    symbol_details: {
      'sym:src/worker.js#MAX_RETRIES:constant': {
        state: [],
      },
    },
  });
  assert.equal(missingConstPurpose.ok, false);
  assert.ok(
    missingConstPurpose.errors.some((e) => e.includes('details.purpose must be a non-empty string for constant'))
  );

  const validFacts = [
    {
      id: 'fact:config:task-endpoint',
      category: 'config',
      statement: 'TASK_ENDPOINT configures task target (defaults to local).',
      data: { keys: ['TASK_ENDPOINT'], defaults: { TASK_ENDPOINT: 'local' } },
      sources: [{ file: 'file:src/worker.js', symbol: 'sym:src/worker.js#executeTask:function', lines: [3, 10] }],
    },
    {
      id: 'fact:flow:execute-task',
      category: 'flow',
      statement: 'executeTask runs up to MAX_RETRIES (3) against TASK_ENDPOINT.',
      data: { trigger: 'executeTask', steps: ['sym:src/worker.js#executeTask:function'], values: { MAX_RETRIES: 3 } },
      sources: [{ file: 'file:src/worker.js', symbol: 'sym:src/worker.js#MAX_RETRIES:constant', lines: [1, 1] }],
    },
  ];
  const validFileSummaries = { 'file:src/worker.js': 'Task worker module.' };
  const validFileTags = { 'file:src/worker.js': ['domain'] };
  const validSymbolSummaries = {
    'sym:src/worker.js#MAX_RETRIES:constant': 'Maximum task retry limit (3).',
    'sym:src/worker.js#executeTask:function': 'Executes a task with retry mode and endpoint.',
  };
  const validSymbolTags = {
    'sym:src/worker.js#MAX_RETRIES:constant': ['config'],
    'sym:src/worker.js#executeTask:function': ['domain'],
  };
  const validFileDetails = {
    'file:src/worker.js': {
      role: 'Task execution worker module.',
      responsibilities: ['Defines MAX_RETRIES and executeTask().'],
      side_effects: ['Reads process.env.TASK_ENDPOINT.'],
    },
  };
  const validSymbolDetails = {
    'sym:src/worker.js#MAX_RETRIES:constant': {
      purpose: 'Defines the maximum retry count (3) for task execution.',
    },
    'sym:src/worker.js#executeTask:function': {
      behavior: [
        'Determines retry vs fresh mode from attempt and throws if taskId is missing.',
        'Reads process.env.TASK_ENDPOINT and returns the formatted execution string.',
      ],
      inputs: { taskId: 'Unique task identifier.', attempt: 'Zero-based retry attempt number.' },
      outputs: 'Colon-delimited execution descriptor string.',
      side_effects: ['Reads process.env.TASK_ENDPOINT.'],
      errors: ["Throws Error('Missing taskId') when taskId is falsy."],
    },
  };

  // 8. Summaries without details fails strict validation on full-tier executeTask (while MAX_RETRIES is summary-tier and still requires summary+tags)
  const summariesOnly = applyPatch(scanned, {
    file_summaries: validFileSummaries,
    symbol_summaries: validSymbolSummaries,
    facts: validFacts,
  }).index;
  const strictSummariesOnly = validateIndex(summariesOnly, { strict: true });
  assert.equal(strictSummariesOnly.ok, false);
  assert.ok(
    strictSummariesOnly.errors.some(
      (e) => e.includes('missing or have invalid details') && e.includes('sym:src/worker.js#executeTask:function')
    )
  );
  assert.ok(
    strictSummariesOnly.errors.some(
      (e) => e.includes('missing valid tags') && e.includes('sym:src/worker.js#MAX_RETRIES:constant')
    )
  );

  // 9. Details without summaries fails strict validation (including on MAX_RETRIES)
  const detailsOnly = applyPatch(scanned, {
    file_details: validFileDetails,
    symbol_details: validSymbolDetails,
    facts: validFacts,
  }).index;
  const strictDetailsOnly = validateIndex(detailsOnly, { strict: true });
  assert.equal(strictDetailsOnly.ok, false);
  assert.ok(
    strictDetailsOnly.errors.some((e) => e.includes('sym:src/worker.js#MAX_RETRIES:constant'))
  );
  assert.ok(strictDetailsOnly.errors.some((e) => e.includes('missing summary')));

  // 10. Summaries, valid details, and valid tags pass strict validation, todo, and status
  const bothPresent = applyPatch(scanned, {
    file_summaries: validFileSummaries,
    symbol_summaries: validSymbolSummaries,
    file_details: validFileDetails,
    symbol_details: validSymbolDetails,
    file_tags: validFileTags,
    symbol_tags: validSymbolTags,
    facts: validFacts,
  }).index;
  const strictBoth = validateIndex(bothPresent, { strict: true });
  assert.equal(strictBoth.ok, true, JSON.stringify(strictBoth.errors));
  assert.equal(buildTodo(bothPresent).progress.complete, true);

  const status = buildStatus(bothPresent);
  assert.equal(status.files.summarized, 1);
  assert.equal(status.files.detailed, 1);
  assert.equal(status.files.tagged, 1);
  assert.equal(status.files.unsummarized_required, 0);
  assert.equal(status.files.undetailed_required, 0);
  assert.equal(status.files.untagged_required, 0);
  assert.equal(status.symbols.documented, 2);
  assert.equal(status.symbols.detailed, 2);
  assert.equal(status.symbols.tagged, 2);
  assert.equal(status.symbols.undocumented_required, 0);
  assert.equal(status.symbols.undetailed_required, 0);
  assert.equal(status.symbols.untagged_required, 0);
});

test('incremental sync preserves and migrates IDs in details, and todo exposes stale context + max-lines budget', async (t) => {
  const tmp = makeTempDir('sync-details-budget');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/alpha.js': `export function keepAlpha(x) {
  return x + 1;
}
`,
    'src/beta.js': `export function modFn(flag, code) {
  if (flag) {
    throw new Error('BadFlag');
  }
  return process.env.BETA_KEY || code;
}

export function shiftedFn(y) {
  return y * 2;
}
`,
    'src/old-util.js': `export function helperFn(v) {
  return String(v);
}
`,
  });

  const initial = await scanRepository(tmp, { repoId: 'acme/sync-details' });
  const enriched = applyPatch(initial, {
    file_summaries: {
      'file:src/alpha.js': 'Alpha module.',
      'file:src/beta.js': 'Beta module.',
      'file:src/old-util.js': 'Old util module.',
    },
    file_details: {
      'file:src/alpha.js': {
        role: 'Alpha entrypoint.',
        responsibilities: ['Exports keepAlpha.'],
        notes: ['file:src/old-util.js', 'sym:src/old-util.js#helperFn:function'],
      },
      'file:src/beta.js': {
        role: 'Beta processor.',
        responsibilities: ['Validates flags and scales values.'],
      },
      'file:src/old-util.js': {
        role: 'String helper module.',
        responsibilities: ['Exports helperFn.'],
      },
    },
    symbol_summaries: {
      'sym:src/alpha.js#keepAlpha:function': 'Adds 1 to x.',
      'sym:src/beta.js#modFn:function': 'Throws on flag or returns BETA_KEY.',
      'sym:src/beta.js#shiftedFn:function': 'Doubles y.',
      'sym:src/old-util.js#helperFn:function': 'Converts v to string.',
    },
    symbol_details: {
      'sym:src/alpha.js#keepAlpha:function': {
        behavior: ['Increments x by 1.'],
        inputs: { x: 'Numeric value.' },
        outputs: 'Incremented number.',
        side_effects: [],
        errors: [],
        edge_cases: ['sym:src/old-util.js#helperFn:function'],
      },
      'sym:src/beta.js#modFn:function': {
        behavior: ['Throws BadFlag when flag is truthy, else reads BETA_KEY.'],
        inputs: { flag: 'Validation boolean.', code: 'Fallback code.' },
        outputs: 'Fallback string or BETA_KEY.',
        side_effects: ['Reads process.env.BETA_KEY.'],
        errors: ["Throws Error('BadFlag') when flag is truthy."],
      },
      'sym:src/beta.js#shiftedFn:function': {
        behavior: ['Multiplies y by 2.'],
        inputs: { y: 'Numeric input.' },
        outputs: 'Doubled number.',
        side_effects: [],
        errors: [],
      },
      'sym:src/old-util.js#helperFn:function': {
        behavior: ['Converts input v via String(v).'],
        inputs: { v: 'Any value.' },
        outputs: 'String representation of v.',
        side_effects: [],
        errors: [],
      },
    },
    facts: [
      {
        id: 'fact:config:beta-key',
        category: 'config',
        statement: 'BETA_KEY sets beta fallback.',
        data: { keys: ['BETA_KEY'] },
        sources: [{ file: 'file:src/beta.js', symbol: 'sym:src/beta.js#modFn:function', lines: [1, 6] }],
      },
    ],
  }).index;

  // Rename src/old-util.js -> src/lib/new-util.js (unchanged content), shift shiftedFn down, and modify modFn
  fs.rmSync(path.join(tmp, 'src/old-util.js'));
  writeFiles(tmp, {
    'src/beta.js': `// Header line 1
// Header line 2
export function modFn(flag, code) {
  if (flag) {
    throw new Error('BadFlagV2');
  }
  return process.env.BETA_KEY || code;
}

export function shiftedFn(y) {
  return y * 2;
}
`,
    'src/lib/new-util.js': `export function helperFn(v) {
  return String(v);
}
`,
  });

  const { index: synced } = await syncRepository(tmp, enriched);

  const fileById = new Map(synced.files.map((f) => [f.id, f]));
  const symById = new Map(synced.symbols.map((s) => [s.id, s]));

  // 1. Unchanged file/symbol kept summary & details, and migrated renamed IDs inside details!
  const alphaFile = fileById.get('file:src/alpha.js');
  assert.equal(alphaFile.stale, false);
  assert.deepEqual(alphaFile.details.notes, [
    'file:src/lib/new-util.js',
    'sym:src/lib/new-util.js#helperFn:function',
  ]);
  const alphaSym = symById.get('sym:src/alpha.js#keepAlpha:function');
  assert.equal(alphaSym.stale, false);
  assert.deepEqual(alphaSym.details.edge_cases, ['sym:src/lib/new-util.js#helperFn:function']);

  // 2. Shifted unchanged symbol preserved summary & details with stale: false
  const shiftedSym = symById.get('sym:src/beta.js#shiftedFn:function');
  assert.equal(shiftedSym.stale, false);
  assert.equal(shiftedSym.summary, 'Doubles y.');
  assert.deepEqual(shiftedSym.details.behavior, ['Multiplies y by 2.']);

  // 3. Renamed file and symbol preserved both summary & details with stale: false
  const newUtilFile = fileById.get('file:src/lib/new-util.js');
  assert.ok(newUtilFile);
  assert.equal(newUtilFile.stale, false);
  assert.equal(newUtilFile.summary, 'Old util module.');
  assert.equal(newUtilFile.details.role, 'String helper module.');
  const newUtilSym = symById.get('sym:src/lib/new-util.js#helperFn:function');
  assert.ok(newUtilSym);
  assert.equal(newUtilSym.stale, false);
  assert.equal(newUtilSym.summary, 'Converts v to string.');
  assert.deepEqual(newUtilSym.details.behavior, ['Converts input v via String(v).']);

  // 4. Stale todo entries expose existing_summary, existing_details, and AST metadata fields
  const todo = buildTodo(synced);
  const betaFileTodo = Object.values(todo.files_by_directory)
    .flat()
    .find((f) => f.id === 'file:src/beta.js');
  assert.ok(betaFileTodo);
  assert.equal(betaFileTodo.stale, true);
  assert.equal(betaFileTodo.existing_summary, 'Beta module.');
  assert.equal(betaFileTodo.existing_details.role, 'Beta processor.');

  const modTodoSym = betaFileTodo.symbols_needing_summary.find(
    (s) => s.id === 'sym:src/beta.js#modFn:function'
  );
  assert.ok(modTodoSym);
  assert.equal(modTodoSym.stale, true);
  assert.equal(modTodoSym.existing_summary, 'Throws on flag or returns BETA_KEY.');
  assert.deepEqual(modTodoSym.existing_details.errors, [
    "Throws Error('BadFlag') when flag is truthy.",
  ]);
  assert.deepEqual(modTodoSym.params, ['flag', 'code']);
  assert.deepEqual(modTodoSym.throws, ["new Error('BadFlagV2')"]);
  assert.deepEqual(modTodoSym.env_keys, ['BETA_KEY']);
  assert.equal(modTodoSym.branches, 1);
  assert.equal(modTodoSym.line_count, 6);

  // 5. Line-budgeted todo (--max-lines 10): caps multi-file batches & never deadlocks when 1 file > maxLines
  const budgetDir = makeTempDir('todo-budget');
  t.after(() => fs.rmSync(budgetDir, { recursive: true, force: true }));
  writeFiles(budgetDir, {
    'src/f1.js': 'export const A = 1;\nexport const B = 2;\nexport const C = 3;\nexport const D = 4;\n',
    'src/f2.js': 'export const E = 1;\nexport const F = 2;\nexport const G = 3;\nexport const H = 4;\nexport const I = 5;\n',
    'src/f3.js': 'export const J = 1;\nexport const K = 2;\nexport const L = 3;\nexport const M = 4;\nexport const N = 5;\n',
  });
  const multiScan = await scanRepository(budgetDir, { repoId: 'acme/budget' });
  const multiTodo = buildTodo(multiScan, { limit: 15, maxLines: 10 });
  assert.equal(multiTodo.progress.total_files_in_queue, 3);
  assert.equal(multiTodo.progress.files_in_current_batch, 2);
  assert.equal(multiTodo.progress.lines_in_current_batch, 9);

  const multiIdxPath = path.join(budgetDir, 'fact_index.json');
  writeCanonicalIndex(multiIdxPath, multiScan);
  const cliBudgetOut = JSON.parse(
    execFileSync('node', [BOOTSTRAP_CLI_PATH, 'todo', '--index', multiIdxPath, '--max-lines', '10'], {
      encoding: 'utf8',
    })
  );
  assert.equal(cliBudgetOut.progress.files_in_current_batch, 2);
  assert.equal(cliBudgetOut.progress.lines_in_current_batch, 9);

  // Single file exceeding maxLines still returns 1 file (no deadlock)
  const bigDir = makeTempDir('todo-big');
  t.after(() => fs.rmSync(bigDir, { recursive: true, force: true }));
  writeFiles(bigDir, {
    'src/big.js': Array.from({ length: 16 }, (_, i) => `export const V${i} = ${i};`).join('\n') + '\n',
    'src/small.js': 'export const S = 1;\n',
  });
  const bigScan = await scanRepository(bigDir, { repoId: 'acme/big' });
  const bigTodo = buildTodo(bigScan, { limit: 15, maxLines: 10 });
  assert.equal(bigTodo.progress.files_in_current_batch, 1);
  assert.equal(bigTodo.progress.lines_in_current_batch, 16);
});

test('local variable shadowing in refs, CommonJS exports, and sync overload collisions', async (t) => {
  const tmp = makeTempDir('shadow-cjs-overload');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/shadow.js': `const x = 100;
export const fn = (a) => { const x = a + 1; return x; };
export default function (x) { return x + 2; }
`,
    'src/cjs.cjs': `exports.MAX_SIZE = 100;
exports.handler = (req) => {
  function nested() {
    return req;
  }
  return nested();
};
`,
    'src/cjs-class.cjs': `module.exports = class Svc {
  run() {
    return 1;
  }
};
`,
    'src/accessors.js': `export class Box {
  #v = 0;
  get value() {
    return this.#v;
  }
  set value(v) {
    this.#v = v;
  }
}
`,
  });

  const scanned = await scanRepository(tmp, { repoId: 'acme/shadow-cjs' });
  const symMap = new Map(scanned.symbols.map((s) => [s.id, s]));

  // 1. Local variable shadowing in refs
  const topConst = symMap.get('sym:src/shadow.js#x:constant');
  assert.ok(topConst);
  const fnSym = symMap.get('sym:src/shadow.js#fn:function');
  const defSym = symMap.get('sym:src/shadow.js#default:function');
  assert.ok(fnSym);
  assert.ok(defSym);
  assert.ok(!fnSym.refs.includes('sym:src/shadow.js#x:constant'));
  assert.ok(!defSym.refs.includes('sym:src/shadow.js#x:constant'));

  // 2. CommonJS constant, function, nested function, and module.exports class/method
  const maxSize = symMap.get('sym:src/cjs.cjs#MAX_SIZE:constant');
  assert.ok(maxSize);
  assert.equal(maxSize.value, 100);
  assert.equal(maxSize.exported, true);

  const handler = symMap.get('sym:src/cjs.cjs#handler:function');
  assert.ok(handler);
  assert.equal(handler.exported, true);

  const nested = symMap.get('sym:src/cjs.cjs#handler.nested:function');
  assert.ok(nested);

  const cjsClass = symMap.get('sym:src/cjs-class.cjs#default:class');
  assert.ok(cjsClass);
  assert.equal(cjsClass.exported, true);

  const cjsMethod = symMap.get('sym:src/cjs-class.cjs#default.run:method');
  assert.ok(cjsMethod);

  // 3. Overload collision during sync (getter vs setter on same name)
  const getterId = 'sym:src/accessors.js#Box.value:method';
  const setterId = 'sym:src/accessors.js#Box.value:method@2';
  assert.ok(symMap.has(getterId));
  assert.ok(symMap.has(setterId));

  const patched = applyPatch(scanned, {
    symbol_summaries: {
      [getterId]: 'Getter summary',
      [setterId]: 'Setter summary',
    },
    symbol_details: {
      [getterId]: {
        behavior: ['Returns #v.'],
        inputs: {},
        outputs: 'Current value.',
        side_effects: [],
        errors: [],
      },
      [setterId]: {
        behavior: ['Sets #v.'],
        inputs: { v: 'New value.' },
        outputs: 'undefined',
        side_effects: ['Mutates #v.'],
        errors: [],
      },
    },
  });
  assert.equal(patched.ok, true, JSON.stringify(patched.errors));

  // Modify ONLY the getter body while keeping the setter body unchanged
  writeFiles(tmp, {
    'src/accessors.js': `export class Box {
  #v = 0;
  get value() {
    return this.#v + 1;
  }
  set value(v) {
    this.#v = v;
  }
}
`,
  });

  const { index: synced } = await syncRepository(tmp, patched.index);
  const syncedMap = new Map(synced.symbols.map((s) => [s.id, s]));

  const syncedGetter = syncedMap.get(getterId);
  const syncedSetter = syncedMap.get(setterId);
  assert.ok(syncedGetter);
  assert.ok(syncedSetter);
  assert.equal(syncedSetter.summary, 'Setter summary');
  assert.equal(syncedSetter.stale, false);
  assert.equal(syncedGetter.summary, 'Getter summary');
  assert.equal(syncedGetter.stale, true);
});

test('applyPatch rejects invalid/non-string/empty summaries, empty statement, invalid links, and invalid add_links', async (t) => {
  const tmp = makeTempDir('patch-reject');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/app.js': `export const PORT = 8080;
export function start() {
  return PORT;
}
`,
  });

  const base = await scanRepository(tmp, { repoId: 'acme/patch-reject' });
  const seeded = applyPatch(base, {
    facts: [
      {
        id: 'fact:config:port',
        category: 'config',
        statement: 'PORT defaults to 8080.',
        data: { keys: ['PORT'], defaults: { PORT: 8080 } },
        sources: [{ file: 'file:src/app.js', symbol: 'sym:src/app.js#PORT:constant', lines: [1, 1] }],
      },
    ],
  });
  assert.equal(seeded.ok, true, JSON.stringify(seeded.errors));

  // 1. Non-string and whitespace-only file_summaries
  const nonStrFileSum = applyPatch(seeded.index, {
    file_summaries: { 'file:src/app.js': 123 },
  });
  assert.equal(nonStrFileSum.ok, false);
  assert.ok(
    nonStrFileSum.errors.some((e) => e.includes('file_summaries entry must be a non-empty string'))
  );

  const emptyFileSum = applyPatch(seeded.index, {
    file_summaries: { 'file:src/app.js': '   ' },
  });
  assert.equal(emptyFileSum.ok, false);
  assert.ok(
    emptyFileSum.errors.some((e) => e.includes('file_summaries entry must be a non-empty string'))
  );

  // 2. Empty symbol_summaries
  const emptySymSum = applyPatch(seeded.index, {
    symbol_summaries: { 'sym:src/app.js#PORT:constant': '' },
  });
  assert.equal(emptySymSum.ok, false);
  assert.ok(
    emptySymSum.errors.some((e) => e.includes('symbol_summaries entry must be a non-empty string'))
  );

  // 3. Empty/whitespace fact statement
  const emptyStatement = applyPatch(seeded.index, {
    facts: [
      {
        id: 'fact:config:port',
        category: 'config',
        statement: '   ',
        data: { keys: ['PORT'] },
        sources: [{ file: 'file:src/app.js', symbol: 'sym:src/app.js#PORT:constant', lines: [1, 1] }],
      },
    ],
  });
  assert.equal(emptyStatement.ok, false);
  assert.ok(
    emptyStatement.errors.some((e) => e.includes('fact.statement must be a non-empty string'))
  );

  // 4. Invalid fact links (non-array)
  const badLinks = applyPatch(seeded.index, {
    facts: [
      {
        id: 'fact:config:port',
        category: 'config',
        statement: 'PORT defaults to 8080.',
        data: { keys: ['PORT'] },
        sources: [{ file: 'file:src/app.js', symbol: 'sym:src/app.js#PORT:constant', lines: [1, 1] }],
        links: 'bad',
      },
    ],
  });
  assert.equal(badLinks.ok, false);
  assert.ok(badLinks.errors.some((e) => e.includes('fact.links must be an array')));

  // 5. Invalid add_links entry (empty repo)
  const badAddLinks = applyPatch(seeded.index, {
    add_links: [{ fact_id: 'fact:config:port', repo: '', target_id: 'x' }],
  });
  assert.equal(badAddLinks.ok, false);
  assert.ok(
    badAddLinks.errors.some((e) => e.includes('repo and target_id must be non-empty strings'))
  );
});

test('Scoped 5 defaults enforce file/symbol tags and evidence-driven coverage gates (env_keys, scripts, schema_files) without fabricating utility-dir facts', async (t) => {
  const tmp = makeTempDir('scoped5-coverage');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'package.json': JSON.stringify({
      name: 'orders-api',
      version: '1.0.0',
      scripts: { build: 'tsc', test: 'node --test' },
    }),
    'db/schema.sql': `CREATE TABLE orders (id TEXT PRIMARY KEY, total INTEGER);\n`,
    'src/app.js': `export function createApp() {\n  return process.env.PORT || '3000';\n}\n`,
    'src/utils/format.js': `export function fmt(x) {\n  return String(x);\n}\n`,
  });

  const scanned = await scanRepository(tmp, { repoId: 'acme/orders-api' });
  assert.equal(scanned.version, '0.3');
  assert.equal(scanned.files.some((f) => f.path === 'package.json'), false);
  scanned.repo.scripts = { build: 'tsc', test: 'node --test' };
  assert.deepEqual(Object.keys(scanned.taxonomy.fact_categories).sort(), [
    'config',
    'data',
    'flow',
    'interface',
    'operations',
  ]);
  assert.equal(scanned.taxonomy.entity_tags.mode, 'strict');

  // Strict validation rejects unknown tags
  const badTagPatch = applyPatch(scanned, {
    file_tags: { 'file:src/app.js': ['made-up-tag'] },
  });
  assert.equal(badTagPatch.ok, false);
  assert.ok(badTagPatch.errors.some((e) => e.includes("unknown tag 'made-up-tag'")));

  // Without coverage facts, strict validation reports uncovered PORT, scripts, and db/schema.sql
  const missingCoverage = validateIndex(scanned, { strict: true });
  assert.equal(missingCoverage.ok, false);
  assert.ok(missingCoverage.errors.some((e) => e.includes('PORT')));
  assert.ok(missingCoverage.errors.some((e) => e.includes('build')));
  assert.ok(missingCoverage.errors.some((e) => e.includes('file:db/schema.sql')));

  // Complete all files & symbols + satisfy evidence-driven coverage gates ONLY (no fact needed for src/utils/!)
  const patched = applyPatch(scanned, {
    file_summaries: {
      'file:db/schema.sql': 'SQL schema defining orders table.',
      'file:src/app.js': 'Application entrypoint reading PORT.',
      'file:src/utils/format.js': 'String formatting helper.',
    },
    file_details: {
      'file:db/schema.sql': { role: 'Database DDL', responsibilities: ['Defines orders table.'] },
      'file:src/app.js': { role: 'App module', responsibilities: ['Reads PORT in createApp().'] },
      'file:src/utils/format.js': { role: 'Utility module', responsibilities: ['Exports fmt().'] },
    },
    file_tags: {
      'file:db/schema.sql': ['data'],
      'file:src/app.js': ['config', 'interface'],
      'file:src/utils/format.js': ['utility'],
    },
    symbol_summaries: {
      'sym:src/app.js#createApp:function': 'Returns configured PORT or 3000.',
      'sym:src/utils/format.js#fmt:function': 'Converts input to string.',
    },
    symbol_details: {
      'sym:src/app.js#createApp:function': {
        behavior: ['Reads process.env.PORT and falls back to 3000.'],
        inputs: {},
        outputs: 'Port string',
        side_effects: ['Reads process.env.PORT'],
        errors: [],
      },
      'sym:src/utils/format.js#fmt:function': {
        behavior: ['Converts x using String(x).'],
        inputs: { x: 'Value to stringify' },
        outputs: 'String representation of x',
        side_effects: [],
        errors: [],
      },
    },
    symbol_tags: {
      'sym:src/app.js#createApp:function': ['config', 'interface'],
      'sym:src/utils/format.js#fmt:function': ['utility'],
    },
    facts: [
      {
        id: 'fact:config:env-port',
        category: 'config',
        tags: ['config'],
        statement: 'PORT sets HTTP listening port (default 3000).',
        data: { keys: ['PORT'], defaults: { PORT: '3000' } },
        sources: [{ file: 'file:src/app.js', symbol: 'sym:src/app.js#createApp:function', lines: [1, 3] }],
      },
      {
        id: 'fact:operations:npm-scripts',
        category: 'operations',
        tags: ['operations'],
        statement: 'Build and test npm scripts.',
        data: { commands: { build: 'tsc', test: 'node --test' } },
        sources: [{ file: 'file:src/app.js', symbol: null, lines: [1, 3] }],
      },
      {
        id: 'fact:data:orders-table',
        category: 'data',
        tags: ['data'],
        statement: 'SQL orders table stores id and total.',
        data: { name: 'orders', fields: ['id', 'total'], format: 'sql' },
        sources: [{ file: 'file:db/schema.sql', symbol: null, lines: [1, 1] }],
      },
    ],
  });
  assert.equal(patched.ok, true, JSON.stringify(patched.errors));

  const strictRes = validateIndex(patched.index, { strict: true });
  assert.equal(strictRes.ok, true, JSON.stringify(strictRes.errors));
  assert.equal(buildTodo(patched.index).progress.complete, true);
});

test('custom fact-taxonomy.json supports extending/disabling defaults, open tags, query --tag, and linkable custom categories', async (t) => {
  const tmp = makeTempDir('custom-taxonomy');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');

  // Auto-discovered `fact-taxonomy.json` in repoA extends defaults, adds `security` + linkable `webhook`, disables `data`
  writeFiles(repoA, {
    'fact-taxonomy.json': JSON.stringify({
      version: '1.0',
      extends_defaults: true,
      fact_categories: {
        data: null,
        security: {
          description: 'AuthN/AuthZ and rate limit policies',
          required_data: { targets: 'string[]', rules: 'string[]' },
        },
        webhook: {
          description: 'Outbound/inbound webhook contracts',
          required_data: { role: 'enum:provider|consumer', channel: 'string', identifiers: 'string[]' },
          linkable: true,
        },
      },
      entity_tags: {
        values: {
          billing: 'Billing and invoice domain logic',
        },
      },
    }),
    'src/pay.js': `export function charge(id) {\n  return id;\n}\n`,
  });

  // Repo B uses explicit `--config` with `extends_defaults: false` and `mode: "open"`
  const customConfigB = path.join(tmp, 'repo-b-taxonomy.json');
  fs.writeFileSync(
    customConfigB,
    JSON.stringify({
      extends_defaults: false,
      fact_categories: {
        webhook: {
          description: 'Webhook endpoints',
          required_data: { role: 'enum:provider|consumer', channel: 'string', identifiers: 'string[]' },
          linkable: true,
        },
      },
      entity_tags: {
        required_on_files: false,
        required_on_symbols: false,
        mode: 'open',
        values: { payments: 'Payment handlers' },
      },
    })
  );
  writeFiles(repoB, {
    'src/hook.js': `export function onPaid(evt) {\n  return evt;\n}\n`,
  });

  const scanA = await scanRepository(repoA, { repoId: 'acme/repo-a' });
  assert.equal(scanA.taxonomy.source, 'fact-taxonomy.json');
  assert.equal(scanA.taxonomy.fact_categories.data, undefined);
  assert.ok(scanA.taxonomy.fact_categories.security);
  assert.equal(scanA.taxonomy.fact_categories.webhook.linkable, true);
  assert.ok(scanA.taxonomy.entity_tags.values.billing);

  // `todo` exposes the active taxonomy dynamically
  const todoA = buildTodo(scanA);
  assert.ok(todoA.taxonomy.fact_categories.security);
  assert.ok(todoA.taxonomy.entity_tags.values.billing);

  const patchedA = applyPatch(scanA, {
    file_summaries: { 'file:src/pay.js': 'Payment processor.' },
    file_details: { 'file:src/pay.js': { role: 'Billing module', responsibilities: ['Processes charges.'] } },
    file_tags: { 'file:src/pay.js': ['billing', 'security'] },
    symbol_summaries: { 'sym:src/pay.js#charge:function': 'Charges invoice id.' },
    symbol_details: {
      'sym:src/pay.js#charge:function': {
        behavior: ['Charges invoice id.'],
        inputs: { id: 'Invoice id' },
        outputs: 'Invoice id',
        side_effects: [],
        errors: [],
      },
    },
    symbol_tags: { 'sym:src/pay.js#charge:function': ['billing'] },
    facts: [
      {
        id: 'fact:security:charge-auth',
        category: 'security',
        tags: ['billing', 'security'],
        statement: 'charge requires billing auth.',
        data: { targets: ['sym:src/pay.js#charge:function'], rules: ['requireBillingScope'] },
        sources: [{ file: 'file:src/pay.js', symbol: 'sym:src/pay.js#charge:function', lines: [1, 3] }],
      },
      {
        id: 'fact:webhook:paid-consumer',
        category: 'webhook',
        tags: ['billing'],
        statement: 'Consumes invoice.paid webhook.',
        data: { role: 'consumer', channel: 'webhook', identifiers: ['invoice.paid'] },
        sources: [{ file: 'file:src/pay.js', symbol: 'sym:src/pay.js#charge:function', lines: [1, 3] }],
      },
    ],
  });
  assert.equal(patchedA.ok, true, JSON.stringify(patchedA.errors));
  assert.equal(validateIndex(patchedA.index, { strict: true }).ok, true);

  // `query` supports `--tag` and `--section taxonomy`
  const byTag = queryIndex(patchedA.index, { tag: 'security' });
  assert.deepEqual(byTag.files.map((f) => f.id), ['file:src/pay.js']);
  assert.deepEqual(byTag.symbols.map((s) => s.id), []);
  assert.deepEqual(byTag.facts.map((f) => f.id), ['fact:security:charge-auth']);
  const taxOnly = queryIndex(patchedA.index, { section: 'taxonomy' });
  assert.equal(taxOnly.taxonomy.hash, patchedA.index.taxonomy.hash);

  // Repo B loads custom config with open mode & custom tag not in `values`
  const scanB = await scanRepository(repoB, { repoId: 'acme/repo-b', configPath: customConfigB });
  const patchedB = applyPatch(scanB, {
    file_summaries: { 'file:src/hook.js': 'Webhook provider.' },
    file_details: { 'file:src/hook.js': { role: 'Webhook', responsibilities: ['Emits invoice.paid'] } },
    file_tags: { 'file:src/hook.js': ['custom-open-tag'] },
    symbol_summaries: { 'sym:src/hook.js#onPaid:function': 'Emits paid event.' },
    symbol_details: {
      'sym:src/hook.js#onPaid:function': {
        behavior: ['Returns evt payload.'],
        inputs: { evt: 'Event payload' },
        outputs: 'Event payload',
        side_effects: [],
        errors: [],
      },
    },
    facts: [
      {
        id: 'fact:webhook:paid-provider',
        category: 'webhook',
        statement: 'Provides invoice.paid webhook.',
        data: { role: 'provider', channel: 'webhook', identifiers: ['invoice.paid'] },
        sources: [{ file: 'file:src/hook.js', symbol: 'sym:src/hook.js#onPaid:function', lines: [1, 3] }],
      },
    ],
  });
  assert.equal(patchedB.ok, true, JSON.stringify(patchedB.errors));
  assert.equal(validateIndex(patchedB.index, { strict: true }).ok, true);

  // Cross-repo link matches custom `linkable: true` `webhook` category!
  const linked = linkLoadedIndexes([
    { key: 'a', index: patchedA.index },
    { key: 'b', index: patchedB.index },
  ]);
  assert.equal(linked.report.interface_links.length, 1);
  assert.equal(linked.report.interface_links[0].from, 'acme/repo-a::fact:webhook:paid-consumer');
  assert.equal(linked.report.interface_links[0].to, 'acme/repo-b::fact:webhook:paid-provider');
});

test('sync handles taxonomy config evolution and validate --config detects taxonomy hash mismatch', async (t) => {
  const tmp = makeTempDir('sync-taxonomy');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cfgPath = path.join(tmp, 'fact-taxonomy.json');
  writeFiles(tmp, {
    'fact-taxonomy.json': JSON.stringify({
      extends_defaults: true,
      fact_categories: {
        security: {
          description: 'Security controls',
          required_data: { targets: 'string[]' },
        },
      },
      entity_tags: {
        values: {
          auth: 'Authentication logic',
        },
      },
    }),
    'src/auth.js': `export function checkAuth() {\n  return true;\n}\n`,
  });

  const scanned = await scanRepository(tmp, { repoId: 'acme/tax-sync' });
  const patched = applyPatch(scanned, {
    file_summaries: { 'file:src/auth.js': 'Auth helper.' },
    file_details: { 'file:src/auth.js': { role: 'Auth', responsibilities: ['Checks auth'] } },
    file_tags: { 'file:src/auth.js': ['auth'] },
    symbol_summaries: { 'sym:src/auth.js#checkAuth:function': 'Returns true.' },
    symbol_details: {
      'sym:src/auth.js#checkAuth:function': {
        behavior: ['Returns true.'],
        outputs: 'boolean',
        side_effects: [],
        errors: [],
      },
    },
    symbol_tags: { 'sym:src/auth.js#checkAuth:function': ['auth'] },
    facts: [
      {
        id: 'fact:security:auth-check',
        category: 'security',
        tags: ['auth'],
        statement: 'checkAuth validates requests.',
        data: { targets: ['sym:src/auth.js#checkAuth:function'] },
        sources: [{ file: 'file:src/auth.js', symbol: 'sym:src/auth.js#checkAuth:function', lines: [1, 3] }],
      },
      {
        id: 'fact:interface:auth-fn',
        category: 'interface',
        tags: ['interface'],
        statement: 'Exposes checkAuth.',
        data: { role: 'provider', channel: 'Function', identifiers: ['checkAuth'] },
        sources: [{ file: 'file:src/auth.js', symbol: 'sym:src/auth.js#checkAuth:function', lines: [1, 3] }],
      },
    ],
  }).index;
  assert.equal(validateIndex(patched, { strict: true, configPath: cfgPath, repoRoot: tmp }).ok, true);

  // Update `fact-taxonomy.json`: remove `security` category, remove `auth` tag, change `interface` required_data
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      extends_defaults: true,
      fact_categories: {
        interface: {
          description: 'Updated interface requiring inputs',
          required_data: {
            role: 'enum:provider|consumer',
            channel: 'string',
            identifiers: 'string[]',
            inputs: 'string[]',
          },
          linkable: true,
        },
      },
    })
  );

  // `validate --config` before `sync` catches taxonomy hash mismatch
  const staleHashCheck = validateIndex(patched, { configPath: cfgPath, repoRoot: tmp });
  assert.equal(staleHashCheck.ok, false);
  assert.ok(staleHashCheck.errors.some((e) => e.includes('taxonomy hash')));

  const { index: synced, report } = await syncRepository(tmp, patched);
  assert.equal(report.taxonomy_changed, true);
  assert.deepEqual(report.taxonomy_diff.removed_categories, ['security']);
  assert.deepEqual(report.taxonomy_diff.changed_categories, ['interface']);
  assert.deepEqual(report.taxonomy_diff.removed_tags, ['auth']);

  const secFact = synced.facts.find((f) => f.id === 'fact:security:auth-check');
  assert.equal(secFact.stale, true);
  assert.match(secFact.stale_reason, /taxonomy_category_removed:security/);
  assert.match(secFact.stale_reason, /taxonomy_tags_invalid/);

  const ifaceFact = synced.facts.find((f) => f.id === 'fact:interface:auth-fn');
  assert.equal(ifaceFact.stale, true);
  assert.match(ifaceFact.stale_reason, /taxonomy_category_changed:interface/);

  const authFile = synced.files.find((f) => f.id === 'file:src/auth.js');
  assert.equal(authFile.stale, true);
  const authSym = synced.symbols.find((s) => s.id === 'sym:src/auth.js#checkAuth:function');
  assert.equal(authSym.stale, true);

  const todoAfter = buildTodo(synced);
  assert.ok(todoAfter.files_by_directory.src[0].tag_errors.some((e) => e.includes("unknown tag 'auth'")));
});

test('scan excludes test, fixture, story, and minified files by default, supports --include-tests, and sync preserves test inclusion', async (t) => {
  const tmp = makeTempDir('test-exclusion');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/app.js': 'export function runApp() { return 1; }\n',
    'src/app.test.js': 'import { runApp } from "./app.js"; export const t = runApp();\n',
    'src/Button.stories.tsx': 'export const Primary = () => null;\n',
    '__tests__/integration.spec.js': 'export const spec = true;\n',
    'fixtures/sample.json': '{"ok":true}\n',
    'dist-assets/vendor.min.js': 'function minified(){}\n',
  });

  const idxPath = path.join(tmp, 'fact_index.json');
  execFileSync('node', [BOOTSTRAP_CLI_PATH, 'scan', '--repo', tmp, '--out', idxPath], {
    encoding: 'utf8',
  });
  const defaultIdx = readJsonFile(idxPath);
  assert.deepEqual(
    defaultIdx.files.map((f) => f.path),
    ['src/app.js']
  );

  // `--include-tests` includes tests/stories/fixtures, while still skipping minified/generated assets
  execFileSync(
    'node',
    [BOOTSTRAP_CLI_PATH, 'scan', '--repo', tmp, '--out', idxPath, '--include-tests'],
    { encoding: 'utf8' }
  );
  const withTestsIdx = readJsonFile(idxPath);
  assert.deepEqual(
    withTestsIdx.files.map((f) => f.path),
    [
      '__tests__/integration.spec.js',
      'fixtures/sample.json',
      'src/Button.stories.tsx',
      'src/app.js',
      'src/app.test.js',
    ]
  );

  // Running `sync` without `--include-tests` preserves test inclusion when existing index tracked tests
  execFileSync('node', [UPDATE_CLI_PATH, 'sync', '--repo', tmp, '--index', idxPath], {
    encoding: 'utf8',
  });
  const syncedIdx = readJsonFile(idxPath);
  assert.ok(syncedIdx.files.some((f) => f.path === 'src/app.test.js'));
  assert.ok(syncedIdx.files.some((f) => f.path === '__tests__/integration.spec.js'));
});

test('pure barrel re-export modules are deterministically enriched during scan and omitted from todo', async (t) => {
  const tmp = makeTempDir('barrel-auto');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/a.ts': 'export function alpha() { return 1; }\n',
    'src/b.ts': 'export function beta() { return 2; }\n',
    'src/index.ts': "export { alpha } from './a.js';\nexport { beta } from './b.js';\n",
  });

  const scanned = await scanRepository(tmp, { repoId: 'acme/barrel-demo' });
  const barrel = scanned.files.find((f) => f.path === 'src/index.ts');
  assert.ok(barrel);
  assert.match(barrel.summary, /Barrel module re-exporting symbols from src\/a\.ts, src\/b\.ts/);
  assert.equal(barrel.details.role, 'Module barrel re-export entrypoint.');
  assert.deepEqual(barrel.tags, ['interface']);

  const todo = buildTodo(scanned);
  const queuedIds = Object.values(todo.files_by_directory)
    .flat()
    .map((f) => f.id);
  assert.equal(queuedIds.includes('file:src/index.ts'), false);
  assert.deepEqual(queuedIds, ['file:src/a.ts', 'file:src/b.ts']);
});

test('3-tier symbol completeness enforces full details for exported/throwing/env symbols, summary+tags for unexported helpers & exported primitives, and ast_only for nested closures & private constants', async (t) => {
  const tmp = makeTempDir('three-tiers');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/service.ts': `const PRIVATE_LIMIT = 10;
const PRIVATE_ENV_DEFAULT = process.env.SERVICE_MODE || 'prod';
export const PUBLIC_VERSION = '1.0.0';

function internalHelper(x: number) {
  function nestedClosure(y: number) {
    return y + 1;
  }
  return nestedClosure(x) + PRIVATE_LIMIT;
}

export function runService(input: string): string {
  if (!input) {
    throw new Error('Empty input');
  }
  return \`\${PRIVATE_ENV_DEFAULT}:\${internalHelper(1)}:\${PUBLIC_VERSION}:\${input}\`;
}
`,
  });

  const scanned = await scanRepository(tmp, { repoId: 'acme/tiers' });
  const nestedSet = buildNestedClosureSet(scanned.symbols);
  const byId = new Map(scanned.symbols.map((s) => [s.id, s]));

  assert.equal(getSymbolEnrichmentTier(byId.get('sym:src/service.ts#PRIVATE_LIMIT:constant'), nestedSet), 'ast_only');
  assert.equal(getSymbolEnrichmentTier(byId.get('sym:src/service.ts#PRIVATE_ENV_DEFAULT:constant'), nestedSet), 'full');
  assert.equal(getSymbolEnrichmentTier(byId.get('sym:src/service.ts#PUBLIC_VERSION:constant'), nestedSet), 'summary');
  assert.equal(getSymbolEnrichmentTier(byId.get('sym:src/service.ts#internalHelper:function'), nestedSet), 'summary');
  assert.equal(getSymbolEnrichmentTier(byId.get('sym:src/service.ts#internalHelper.nestedClosure:function'), nestedSet), 'ast_only');
  assert.equal(getSymbolEnrichmentTier(byId.get('sym:src/service.ts#runService:function'), nestedSet), 'full');

  const statusBefore = buildStatus(scanned);
  assert.deepEqual(statusBefore.symbols.tiers, { full: 2, summary: 2, ast_only: 2 });

  const todo = buildTodo(scanned, { includeTaxonomy: false });
  assert.equal(todo.taxonomy, undefined);
  assert.equal(todo.symbols_to_summarize, undefined);
  const symEntries = todo.files_by_directory.src[0].symbols_needing_summary;
  assert.deepEqual(
    symEntries.map((s) => s.id),
    [
      'sym:src/service.ts#PRIVATE_ENV_DEFAULT:constant',
      'sym:src/service.ts#PUBLIC_VERSION:constant',
      'sym:src/service.ts#internalHelper:function',
      'sym:src/service.ts#runService:function',
    ]
  );

  // Patch only required tiers using compact `files`/`symbols` shape; leave ast_only untouched
  const patched = applyPatch(scanned, {
    files: {
      'file:src/service.ts': {
        summary: 'Service execution module.',
        tags: ['domain'],
        details: {
          role: 'Service module',
          responsibilities: ['Runs runService with SERVICE_MODE configuration.'],
          side_effects: ['Reads process.env.SERVICE_MODE'],
        },
      },
    },
    symbols: {
      'sym:src/service.ts#PRIVATE_ENV_DEFAULT:constant': {
        summary: 'Default service mode read from SERVICE_MODE.',
        tags: ['config'],
        details: { purpose: 'Reads process.env.SERVICE_MODE with prod fallback.' },
      },
      'sym:src/service.ts#PUBLIC_VERSION:constant': {
        summary: 'Public API version string 1.0.0.',
        tags: ['config'],
      },
      'sym:src/service.ts#internalHelper:function': {
        summary: 'Applies nestedClosure and PRIVATE_LIMIT offset.',
        tags: ['utility'],
      },
      'sym:src/service.ts#runService:function': {
        summary: 'Validates input and formats service response.',
        tags: ['domain', 'interface'],
        details: {
          behavior: ['Throws on empty input.', 'Combines mode, helper output, and version.'],
          inputs: { input: 'Non-empty request string.' },
          outputs: 'Formatted response string.',
          side_effects: [],
          errors: ["Throws Error('Empty input') when input is falsy."],
        },
      },
    },
    facts: [
      {
        id: 'fact:config:service-mode',
        category: 'config',
        tags: ['config'],
        statement: 'SERVICE_MODE sets service mode (default prod).',
        data: { keys: ['SERVICE_MODE'], defaults: { SERVICE_MODE: 'prod' } },
        sources: [{ file: 'file:src/service.ts', symbol: 'sym:src/service.ts#PRIVATE_ENV_DEFAULT:constant', lines: [2, 2] }],
      },
      {
        id: 'fact:interface:run-service',
        category: 'interface',
        tags: ['interface'],
        statement: 'Exposes runService.',
        data: { role: 'provider', channel: 'ModuleExport', identifiers: ['runService'] },
        sources: [{ file: 'file:src/service.ts', symbol: 'sym:src/service.ts#runService:function', lines: [12, 17] }],
      },
    ],
  });
  assert.equal(patched.ok, true, JSON.stringify(patched.errors));

  const strictRes = validateIndex(patched.index, { strict: true });
  assert.equal(strictRes.ok, true, JSON.stringify(strictRes.errors));
  assert.equal(buildTodo(patched.index).progress.complete, true);

  // ast_only symbols stay in AST with summary: null, details: null, tags: []
  const nestedAst = patched.index.symbols.find((s) => s.id === 'sym:src/service.ts#internalHelper.nestedClosure:function');
  assert.ok(nestedAst);
  assert.equal(nestedAst.summary, null);
  assert.equal(nestedAst.details, null);
  assert.deepEqual(nestedAst.tags, []);
});

test('compact patch supports --partial error recovery, --dry-run, and --input-dir shard merging', async (t) => {
  const tmp = makeTempDir('partial-merge');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/a.js': 'export function fnA(x) { return x; }\n',
    'src/b.js': 'export function fnB(y) { return y; }\n',
  });

  const idxPath = path.join(tmp, 'fact_index.json');
  const scanned = await scanRepository(tmp, { repoId: 'acme/partial' });
  writeCanonicalIndex(idxPath, scanned);

  // 1. Unit test partial apply: valid entities commit, errored symbol stays stale, bad embedded fact is rolled back
  const partialRes = applyPatch(
    scanned,
    {
      files: {
        'file:src/a.js': {
          summary: 'Module A.',
          tags: ['domain'],
          details: { role: 'Module A', responsibilities: ['Exports fnA.'] },
        },
      },
      symbols: {
        'sym:src/a.js#fnA:function': {
          summary: 'Returns x.',
          tags: ['domain'],
          details: {
            behavior: ['Returns x.'],
            inputs: { x: 'Input x.' },
            outputs: 'x',
            side_effects: [],
            errors: [],
          },
        },
        'sym:src/b.js#fnB:function': {
          summary: 'Returns y.',
          tags: ['invalid-tag'],
          details: {
            behavior: ['Returns y.'],
            inputs: { y: 'Input y.' },
            outputs: 'y',
            side_effects: [],
            errors: [],
          },
        },
      },
      facts: [
        {
          id: 'fact:interface:good-a',
          category: 'interface',
          tags: ['interface'],
          statement: 'Exposes fnA.',
          data: { role: 'provider', channel: 'Export', identifiers: ['fnA'] },
          sources: [{ file: 'file:src/a.js', symbol: 'sym:src/a.js#fnA:function', lines: [1, 1] }],
        },
        {
          id: 'fact:flow:bad-ref',
          category: 'flow',
          tags: ['domain'],
          statement: 'Broken ref.',
          data: { trigger: 'fnA', steps: ['sym:src/missing.js#nope:function'] },
          sources: [{ file: 'file:src/a.js', symbol: 'sym:src/a.js#fnA:function', lines: [1, 1] }],
        },
      ],
    },
    { partial: true }
  );

  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.partial_applied, true);
  assert.equal(partialRes.applied.files, 1);
  assert.equal(partialRes.applied.symbols, 1); // fnA applied cleanly; fnB errored on tag
  assert.equal(partialRes.applied.facts, 1); // good-a kept; bad-ref rolled back
  assert.ok(partialRes.index.facts.some((f) => f.id === 'fact:interface:good-a'));
  assert.equal(partialRes.index.facts.some((f) => f.id === 'fact:flow:bad-ref'), false);
  const fnBAfter = partialRes.index.symbols.find((s) => s.id === 'sym:src/b.js#fnB:function');
  assert.equal(fnBAfter.summary, 'Returns y.');
  assert.deepEqual(fnBAfter.tags, []);

  // 2. CLI `--dry-run` does not mutate fact_index.json on disk
  const workDir = path.join(tmp, '.fact_work');
  fs.mkdirSync(workDir, { recursive: true });
  const shard1Path = path.join(workDir, 'patch-shard-1.json');
  const shard2Path = path.join(workDir, 'patch-shard-2.json');

  fs.writeFileSync(
    shard1Path,
    JSON.stringify({
      files: {
        'file:src/a.js': {
          summary: 'Module A.',
          tags: ['domain'],
          details: { role: 'Module A', responsibilities: ['Exports fnA.'] },
        },
      },
      symbols: {
        'sym:src/a.js#fnA:function': {
          summary: 'Returns x.',
          tags: ['domain'],
          details: {
            behavior: ['Returns x.'],
            inputs: { x: 'Input x.' },
            outputs: 'x',
            side_effects: [],
            errors: [],
          },
        },
      },
    })
  );

  fs.writeFileSync(
    shard2Path,
    JSON.stringify({
      files: {
        'file:src/b.js': {
          summary: 'Module B.',
          tags: ['domain'],
          details: { role: 'Module B', responsibilities: ['Exports fnB.'] },
        },
      },
      symbols: {
        'sym:src/b.js#fnB:function': {
          summary: 'Returns y.',
          tags: ['domain'],
          details: {
            behavior: ['Returns y.'],
            inputs: { y: 'Input y.' },
            outputs: 'y',
            side_effects: [],
            errors: [],
          },
        },
      },
      facts: [
        {
          id: 'fact:interface:exports',
          category: 'interface',
          tags: ['interface'],
          statement: 'Exposes fnA and fnB.',
          data: { role: 'provider', channel: 'Export', identifiers: ['fnA', 'fnB'] },
          sources: [{ file: 'file:src/a.js', symbol: 'sym:src/a.js#fnA:function', lines: [1, 1] }],
        },
      ],
    })
  );

  const beforeDryRun = fs.readFileSync(idxPath, 'utf8');
  const dryOut = JSON.parse(
    execFileSync('node', [BOOTSTRAP_CLI_PATH, 'patch', '--index', idxPath, '--input', shard1Path, '--dry-run'], {
      encoding: 'utf8',
    })
  );
  assert.equal(dryOut.ok, true);
  assert.equal(dryOut.dry_run, true);
  assert.equal(dryOut.applied.files, 1);
  assert.equal(fs.readFileSync(idxPath, 'utf8'), beforeDryRun);

  // 3. CLI `--input-dir` merges both shard patch files in one write and passes strict validation
  const mergeOut = JSON.parse(
    execFileSync('node', [BOOTSTRAP_CLI_PATH, 'patch', '--index', idxPath, '--input-dir', workDir, '--partial'], {
      encoding: 'utf8',
    })
  );
  assert.equal(mergeOut.ok, true);
  assert.equal(mergeOut.files_processed, 2);
  assert.equal(mergeOut.applied.files, 2);
  assert.equal(mergeOut.applied.symbols, 2);
  assert.equal(mergeOut.applied.facts, 1);

  const validateOut = JSON.parse(
    execFileSync('node', [BOOTSTRAP_CLI_PATH, 'validate', '--index', idxPath, '--strict'], {
      encoding: 'utf8',
    })
  );
  assert.equal(validateOut.ok, true);
});

test('plan and todo --shard split monolithic directories evenly with zero overlap, full coverage, and offset pagination', async (t) => {
  const tmp = makeTempDir('balanced-shards');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const files = {
    'config/env.js': 'export function getPort() { return process.env.PORT || "3000"; }\n',
    'config/flags.js': 'export function isEnabled() { return true; }\n',
  };
  for (let i = 1; i <= 12; i += 1) {
    files[`src/mod${String(i).padStart(2, '0')}.js`] =
      `export function fn${i}(arg) {\n  if (!arg) throw new Error('bad');\n  return arg + ${i};\n}\n`;
  }
  writeFiles(tmp, files);

  const idxPath = path.join(tmp, 'fact_index.json');
  const scanned = await scanRepository(tmp, { repoId: 'acme/sharded' });
  writeCanonicalIndex(idxPath, scanned);

  const plan = buildPlan(scanned, { shards: 3 });
  assert.equal(plan.recommended_shards, 3);
  assert.equal(plan.total_files, 14);
  assert.equal(plan.shards.length, 3);
  for (const s of plan.shards) {
    assert.ok(s.files_count >= 4 && s.files_count <= 6, `Unexpected shard file count: ${JSON.stringify(s)}`);
  }

  // Gather files from each shard via CLI `todo --shard k/3 --all --no-taxonomy`
  const seenFiles = new Set();
  for (let k = 1; k <= 3; k += 1) {
    const todoOut = JSON.parse(
      execFileSync(
        'node',
        [BOOTSTRAP_CLI_PATH, 'todo', '--index', idxPath, '--shard', `${k}/3`, '--all', '--no-taxonomy'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(todoOut.taxonomy, undefined);
    assert.equal(todoOut.progress.shard, `${k}/3`);
    assert.equal(todoOut.progress.remaining_after_batch, 0);
    const shardFiles = Object.values(todoOut.files_by_directory).flat();
    for (const f of shardFiles) {
      assert.equal(seenFiles.has(f.id), false, `Duplicate file ${f.id} across shards`);
      seenFiles.add(f.id);
    }
  }
  assert.equal(seenFiles.size, 14);

  // Verify `--offset` pagination on shard 1/3
  const page1 = buildTodo(scanned, { shard: '1/3', limit: 2, maxLines: 5000, includeTaxonomy: false });
  const page2 = buildTodo(scanned, { shard: '1/3', offset: 2, limit: 10, maxLines: 5000, includeTaxonomy: false });
  const page1Ids = Object.values(page1.files_by_directory).flat().map((f) => f.id);
  const page2Ids = Object.values(page2.files_by_directory).flat().map((f) => f.id);
  assert.equal(page1Ids.length, 2);
  assert.equal(page1Ids.length + page2Ids.length, page1.progress.total_files_in_queue);
  for (const id of page1Ids) {
    assert.equal(page2Ids.includes(id), false);
  }
});

test('scan excludes configured IGNORED_DIRS and case-insensitive IGNORED_FILES', async (t) => {
  const tmp = makeTempDir('ignored-dirs-files');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'src/main.js': 'export function main() { return 1; }\n',
    'package.json': '{"name":"ignored-demo","version":"1.0.0","scripts":{"test":"node --test"}}\n',
    'package-lock.json': '{}\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'yarn.lock': '# yarn lock\n',
    'README.md': '# Uppercase Readme\n',
    'readme.md': '# Lowercase Readme\n',
    '.DS_Store': 'junk\n',
    '.husky/pre-commit': 'npm test\n',
    '.github/workflows/ci.yml': 'name: CI\n',
    'docs/guide.md': '# Guide\n',
    'codescore-output/report.json': '{"score":100}\n',
    '.confluence-sync/state.json': '{"synced":true}\n',
    'ai-docs/summary.md': '# AI Docs\n',
    'dist/bundle.js': 'export const b = 1;\n',
    'build/out.js': 'export const o = 1;\n',
    'coverage/lcov.info': 'TN:\n',
    '.cache/cache.json': '{}\n',
    'sub/package.json': '{"name":"sub"}\n',
  });

  const scanned = await scanRepository(tmp, { repoId: 'acme/ignored-demo' });
  assert.deepEqual(
    scanned.files.map((f) => f.path),
    ['src/main.js']
  );
  assert.deepEqual(scanned.repo.packages, []);
  assert.deepEqual(scanned.repo.dependencies, []);
  assert.deepEqual(scanned.repo.scripts, {});
});
