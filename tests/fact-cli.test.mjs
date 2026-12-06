import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readJsonFile, writeCanonicalIndex } from '../skills/code-to-json/scripts/lib/canonical.mjs';
import { linkLoadedIndexes, queryIndex } from '../skills/code-to-json/scripts/lib/link-query.mjs';
import { applyPatch, validateIndex } from '../skills/code-to-json/scripts/lib/patch-validate.mjs';
import { scanRepository, syncRepository } from '../skills/code-to-json/scripts/lib/repo-scan.mjs';

const CLI_PATH = path.resolve('skills/code-to-json/scripts/fact-cli.mjs');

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

  // 4. End-to-end CLI binary execution smoke test
  const fwPath = path.join(tmp, 'fw-index.json');
  writeCanonicalIndex(fwPath, entries[0].index);
  const cliOut = JSON.parse(
    execFileSync('node', [CLI_PATH, 'validate', '--index', fwPath], { encoding: 'utf8' })
  );
  assert.equal(cliOut.ok, true);
});
