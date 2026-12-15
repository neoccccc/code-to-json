import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { linkLoadedIndexes } from '../skills/code-to-json/scripts/lib/link-query.mjs';
import { applyPatch } from '../skills/code-to-json/scripts/lib/patch-validate.mjs';
import { scanRepository, syncRepository } from '../skills/code-to-json/scripts/lib/repo-scan.mjs';

import {
  DEFAULT_ENTITY_TAGS,
  DEFAULT_FACT_CATEGORIES,
  readJsonFile,
  resolveTaxonomyConfig,
} from '../skills/doc-contract/scripts/lib/canonical.mjs';
import { previewContract } from '../skills/doc-contract/scripts/lib/preview-selector.mjs';
import { lintContract } from '../skills/doc-contract/scripts/lib/validate-lint.mjs';

const CONTRACT_CLI_PATH = path.resolve('skills/doc-contract/scripts/contract-cli.mjs');
const PRESETS_DIR = path.resolve('skills/doc-contract/presets');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dc-${prefix}-`));
}

function writeFiles(root, fileMap) {
  for (const [relPath, content] of Object.entries(fileMap)) {
    const abs = path.join(root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runCli(args, expectFailure = false, { cwd = undefined } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CONTRACT_CLI_PATH, ...args], {
      encoding: 'utf8',
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.equal(expectFailure, false, `Expected CLI to fail for args: ${args.join(' ')}`);
    return JSON.parse(stdout);
  } catch (err) {
    if (!expectFailure) throw err;
    const raw = err.stdout || err.stderr || '{}';
    return { status: err.status, output: JSON.parse(raw) };
  }
}

function makeMinimalValidContract(overrides = {}) {
  return {
    schema_version: '0.1',
    id: 'sample-contract',
    title: '{{repo.name}} Spec',
    description: 'Portable sample contract.',
    audience: 'engineers',
    fact_index_version: '0.3',
    output: {
      format: 'markdown',
      default_path: 'docs/SPEC.md',
      provenance: 'lockfile_only',
    },
    requires_taxonomy: {
      fact_categories: [],
      optional_fact_categories: [...DEFAULT_FACT_CATEGORIES],
      entity_tags: [],
      optional_entity_tags: [...DEFAULT_ENTITY_TAGS],
    },
    sections: [
      {
        id: 'overview',
        heading: 'Overview',
        level: 2,
        mode: 'synthesized',
        on_empty: 'error',
        select: { repo: ['metadata'] },
        format: {
          coverage: 'highlight',
          instructions: 'Summarize the repository.',
        },
      },
    ],
    ...overrides,
  };
}

test('1. all 5 built-in presets pass lint cleanly with v0.3 defaults and lockfile_only provenance', () => {
  const expectedPresets = [
    'architecture',
    'api-reference',
    'runbook',
    'onboarding',
    'data-dictionary',
  ];

  for (const name of expectedPresets) {
    const filePath = path.join(PRESETS_DIR, `${name}.contract.json`);
    assert.ok(fs.existsSync(filePath), `Missing preset: ${filePath}`);
    const contract = readJsonFile(filePath);
    assert.equal(contract.fact_index_version, '0.3');
    assert.equal(contract.output.provenance, 'lockfile_only');
    assert.ok(
      contract.output.default_path.startsWith('ai-docs/generated/'),
      `Preset ${name} default_path must live under ai-docs/generated/ (got ${contract.output.default_path})`
    );

    const res = runCli(['lint', '--contract', filePath]);
    assert.equal(res.ok, true, `Preset ${name} failed lint: ${JSON.stringify(res.errors)}`);
    assert.equal(res.default_taxonomy_compatible, true);
    assert.deepEqual(res.errors, []);
  }
});

test('2. CLI list-presets and init (--preset, --blank, --force) work as expected', (t) => {
  const listed = runCli(['list-presets']);
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 5);
  assert.deepEqual(
    listed.presets.map((p) => p.preset),
    ['api-reference', 'architecture', 'data-dictionary', 'onboarding', 'runbook']
  );

  const tmp = makeTempDir('init');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const presetDest = path.join(tmp, 'arch.contract.json');
  const initPreset = runCli(['init', '--preset', 'architecture', '--out', presetDest]);
  assert.equal(initPreset.ok, true);
  assert.equal(initPreset.contract_id, 'architecture-overview');
  assert.equal(initPreset.default_taxonomy_compatible, true);

  // Refuse overwrite without --force
  const overwriteBlocked = runCli(
    ['init', '--preset', 'runbook', '--out', presetDest],
    true
  );
  assert.equal(overwriteBlocked.status, 1);
  assert.equal(overwriteBlocked.output.ok, false);
  assert.match(overwriteBlocked.output.error, /already exists/);

  // Allow overwrite with --force
  const overwriteOk = runCli(['init', '--preset', 'runbook', '--out', presetDest, '--force']);
  assert.equal(overwriteOk.ok, true);
  assert.equal(overwriteOk.contract_id, 'operational-runbook');

  // Blank scaffold passes lint
  const blankDest = path.join(tmp, 'custom.contract.json');
  const initBlank = runCli([
    'init',
    '--blank',
    '--id',
    'service-handbook',
    '--title',
    '{{repo.name}} Handbook',
    '--out-doc',
    'docs/HANDBOOK.md',
    '--out',
    blankDest,
  ]);
  assert.equal(initBlank.ok, true);
  const blankLint = runCli(['lint', '--contract', blankDest]);
  assert.equal(blankLint.ok, true);
  assert.equal(blankLint.default_taxonomy_compatible, true);

  // Default --out places contracts under ai-docs/contracts/ and --blank --out-doc under ai-docs/generated/
  const defaultPresetRes = runCli(['init', '--preset', 'architecture'], false, { cwd: tmp });
  assert.equal(defaultPresetRes.ok, true);
  assert.equal(
    defaultPresetRes.contract_path,
    path.join(tmp, 'ai-docs', 'contracts', 'architecture.contract.json')
  );
  assert.ok(fs.existsSync(defaultPresetRes.contract_path));

  const defaultBlankRes = runCli(['init', '--blank', '--id', 'my-spec'], false, { cwd: tmp });
  assert.equal(defaultBlankRes.ok, true);
  assert.equal(
    defaultBlankRes.contract_path,
    path.join(tmp, 'ai-docs', 'contracts', 'my-spec.contract.json')
  );
  assert.equal(
    readJsonFile(defaultBlankRes.contract_path).output.default_path,
    'ai-docs/generated/CUSTOM.md'
  );
});

test('3. schema & portability linter rejects forbidden selectors, embedded IDs, repo paths, invalid mode fields, and undeclared taxonomy', () => {
  // Forbidden ids/paths selector
  const withIds = makeMinimalValidContract({
    sections: [
      {
        id: 'bad-ids',
        heading: 'Bad',
        level: 2,
        mode: 'synthesized',
        on_empty: 'omit',
        select: { ids: ['fact:interface:orders'], facts: { categories: ['interface'] } },
        format: { coverage: 'highlight', instructions: 'Bad selector.' },
      },
    ],
  });
  const resIds = lintContract(withIds);
  assert.equal(resIds.ok, false);
  assert.ok(resIds.errors.some((e) => e.includes('forbidden repo-specific selector')));

  // Embedded file:/sym:/fact: IDs in instructions
  const withEmbeddedId = makeMinimalValidContract({
    sections: [
      {
        id: 'bad-embed',
        heading: 'Bad Embed',
        level: 2,
        mode: 'synthesized',
        on_empty: 'omit',
        select: { repo: ['metadata'] },
        format: {
          coverage: 'highlight',
          instructions: 'Read sym:src/orders.ts#createOrder:function and fact:flow:checkout.',
        },
      },
    ],
  });
  const resEmbed = lintContract(withEmbeddedId);
  assert.equal(resEmbed.ok, false);
  assert.ok(resEmbed.errors.some((e) => e.includes('sym: ID')));
  assert.ok(resEmbed.errors.some((e) => e.includes('fact: ID')));

  // Repo-relative source path and absolute path
  const withPaths = makeMinimalValidContract({
    sections: [
      {
        id: 'bad-paths',
        heading: 'Module src/billing/charge.ts',
        level: 2,
        mode: 'synthesized',
        on_empty: 'omit',
        select: { repo: ['metadata'] },
        format: {
          coverage: 'highlight',
          instructions: 'Inspect /home/dev/service/index.ts for details.',
        },
      },
    ],
  });
  const resPaths = lintContract(withPaths);
  assert.equal(resPaths.ok, false);
  assert.ok(resPaths.errors.some((e) => e.includes('repo-relative directory path')));
  assert.ok(resPaths.errors.some((e) => e.includes('absolute filesystem path')));

  // Focus on deterministic section + missing empty_message + invalid render.columns[].from
  const badDet = makeMinimalValidContract({
    sections: [
      {
        id: 'bad-det',
        heading: 'Env Vars',
        level: 2,
        mode: 'deterministic',
        on_empty: 'placeholder',
        select: { facts: { categories: ['config'] } },
        focus: { include: 'Only prod vars' },
        render: {
          template: 'table',
          source: 'facts',
          columns: [{ header: 'Bad', from: 'nonexistent.field' }],
        },
      },
    ],
  });
  const resDet = lintContract(badDet);
  assert.equal(resDet.ok, false);
  assert.ok(resDet.errors.some((e) => e.includes('empty_message')));
  assert.ok(resDet.errors.some((e) => e.includes('deterministic sections cannot use semantic focus')));
  assert.ok(resDet.errors.some((e) => e.includes('not a valid v0.3 field path')));

  // Undeclared category / tag in requires_taxonomy
  const undeclaredTax = makeMinimalValidContract({
    requires_taxonomy: {
      fact_categories: [],
      entity_tags: [],
    },
    sections: [
      {
        id: 'sec-check',
        heading: 'Security',
        level: 2,
        mode: 'synthesized',
        on_empty: 'omit',
        select: {
          facts: { categories: ['interface'] },
          symbols: { tags_any: ['security'] },
        },
        format: { coverage: 'exhaustive', instructions: 'List security interfaces.' },
      },
    ],
  });
  const resUndeclared = lintContract(undeclaredTax);
  assert.equal(resUndeclared.ok, false);
  assert.ok(resUndeclared.errors.some((e) => e.includes("category 'interface'")));
  assert.ok(resUndeclared.errors.some((e) => e.includes("tag 'security'")));
});

test('4. --source-index leak detection catches leaked repo, package, symbol, file path, and env_key', async (t) => {
  const tmp = makeTempDir('leak');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  writeFiles(tmp, {
    'package.json': JSON.stringify({
      name: '@acme/widget-ledger',
      version: '1.0.0',
      type: 'module',
    }),
    'src/ledger/reconcileWidgets.ts': `export function reconcileLedgerEntries(batchId: string): boolean {
  const key = process.env.LEDGER_SIGNING_SECRET;
  return Boolean(batchId && key);
}
`,
  });

  const index = await scanRepository(tmp, { repoId: 'acme/widget-ledger' });
  const indexPath = path.join(tmp, 'fact_index.json');
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2));

  const leakyContract = makeMinimalValidContract({
    title: 'acme/widget-ledger Architecture',
    sections: [
      {
        id: 'overview',
        heading: 'Overview for @acme/widget-ledger',
        level: 2,
        mode: 'synthesized',
        on_empty: 'error',
        select: { repo: ['metadata'] },
        format: {
          coverage: 'highlight',
          instructions:
            'Explain reconcileLedgerEntries and verify LEDGER_SIGNING_SECRET from reconcileWidgets.ts.',
        },
      },
    ],
  });
  const contractPath = path.join(tmp, 'leaky.contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(leakyContract, null, 2));

  const failedLint = runCli(
    ['lint', '--contract', contractPath, '--source-index', indexPath],
    true
  );
  assert.equal(failedLint.status, 1);
  assert.equal(failedLint.output.ok, false);
  const joined = failedLint.output.errors.join('\n');
  assert.match(joined, /acme\/widget-ledger/);
  assert.match(joined, /@acme\/widget-ledger/);
  assert.match(joined, /reconcileLedgerEntries/);
  assert.match(joined, /LEDGER_SIGNING_SECRET/);

  // Generalize contract and verify leak check passes
  const cleanContract = makeMinimalValidContract();
  fs.writeFileSync(contractPath, JSON.stringify(cleanContract, null, 2));
  const passedLint = runCli(['lint', '--contract', contractPath, '--source-index', indexPath]);
  assert.equal(passedLint.ok, true);
  assert.deepEqual(passedLint.errors, []);
});

test('5. custom taxonomy compatibility and linkable_only: true across default vs custom taxonomies', async (t) => {
  const tmp = makeTempDir('custom-tax');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const customTaxObj = {
    version: '0.1',
    extends_defaults: true,
    fact_categories: {
      'event-bus': {
        description: 'Async pub/sub topics and queues.',
        required_data: {
          role: 'enum:provider|consumer',
          channel: 'string',
          identifiers: 'string[]',
        },
        linkable: true,
      },
    },
    entity_tags: {
      values: {
        pii: 'Handles personally identifiable information',
      },
    },
  };
  const taxPath = path.join(tmp, 'fact-taxonomy.json');
  fs.writeFileSync(taxPath, JSON.stringify(customTaxObj, null, 2));

  const customContract = makeMinimalValidContract({
    id: 'event-pii-spec',
    requires_taxonomy: {
      fact_categories: ['event-bus'],
      optional_fact_categories: ['interface'],
      entity_tags: ['pii'],
      optional_entity_tags: [],
    },
    sections: [
      {
        id: 'linkable-boundaries',
        heading: 'Linkable Boundaries ({{group}})',
        level: 2,
        mode: 'synthesized',
        repeat_by: 'fact_channel',
        on_empty: 'omit',
        select: {
          facts: { linkable_only: true, role: 'provider' },
        },
        expand: { follow_sources: true },
        format: {
          coverage: 'exhaustive',
          instructions: 'Document every linkable provider boundary.',
        },
      },
      {
        id: 'pii-handlers',
        heading: 'PII Handlers',
        level: 2,
        mode: 'synthesized',
        on_empty: 'omit',
        select: {
          symbols: { tags_any: ['pii'] },
        },
        format: { coverage: 'exhaustive', instructions: 'Document PII-tagged symbols.' },
      },
    ],
  });

  // Lint without --taxonomy marks default_taxonomy_compatible: false, passes structural checks
  const lintNoTax = lintContract(customContract);
  assert.equal(lintNoTax.ok, true);
  assert.equal(lintNoTax.default_taxonomy_compatible, false);

  // Lint with --taxonomy verifies custom category & tag exist
  const resolvedTax = resolveTaxonomyConfig(taxPath);
  const lintWithTax = lintContract(customContract, { taxonomy: resolvedTax });
  assert.equal(lintWithTax.ok, true);

  // Build repo with custom taxonomy
  const repoDir = path.join(tmp, 'repo-custom');
  writeFiles(repoDir, {
    'fact-taxonomy.json': JSON.stringify(customTaxObj, null, 2),
    'src/events.js': `export function publishOrder(order) {\n  return { topic: 'orders.created', id: order.id };\n}\nexport function getRoute() {\n  return '/orders';\n}\n`,
  });
  const customIndex = await scanRepository(repoDir, { repoId: 'acme/custom-svc' });
  const patchRes = applyPatch(customIndex, {
    file_summaries: { 'file:src/events.js': 'Publishes order events and serves HTTP route.' },
    file_details: {
      'file:src/events.js': {
        role: 'Order interface module',
        responsibilities: ['Exposes HTTP route', 'Publishes orders.created event'],
      },
    },
    file_tags: { 'file:src/events.js': ['interface', 'pii'] },
    symbol_summaries: {
      'sym:src/events.js#publishOrder:function': 'Publishes order event to orders.created.',
      'sym:src/events.js#getRoute:function': 'Returns HTTP route path.',
    },
    symbol_details: {
      'sym:src/events.js#publishOrder:function': {
        behavior: ['Serializes order id onto orders.created payload'],
        inputs: { order: 'Order payload containing id' },
        outputs: 'Published event envelope',
        side_effects: [],
        errors: [],
      },
      'sym:src/events.js#getRoute:function': {
        behavior: ['Returns static /orders route path'],
        outputs: 'Route path string',
        side_effects: [],
        errors: [],
      },
    },
    symbol_tags: {
      'sym:src/events.js#publishOrder:function': ['interface', 'pii'],
      'sym:src/events.js#getRoute:function': ['interface'],
    },
    facts: [
      {
        id: 'fact:interface:orders-http',
        category: 'interface',
        tags: ['interface'],
        statement: 'Exposes GET /orders HTTP endpoint.',
        data: { role: 'provider', channel: 'HTTP', identifiers: ['GET /orders'] },
        sources: [{ file: 'file:src/events.js', symbol: 'sym:src/events.js#getRoute:function', lines: [4, 6] }],
      },
      {
        id: 'fact:event-bus:orders-created',
        category: 'event-bus',
        tags: ['interface', 'pii'],
        statement: 'Publishes orders.created Kafka topic.',
        data: { role: 'provider', channel: 'Kafka', identifiers: ['orders.created'] },
        sources: [{ file: 'file:src/events.js', symbol: 'sym:src/events.js#publishOrder:function', lines: [1, 3] }],
      },
    ],
  });
  assert.equal(patchRes.ok, true, `Patch failed: ${JSON.stringify(patchRes.errors)}`);

  // Preview on custom index: linkable_only matches BOTH HTTP and Kafka!
  const customPreview = previewContract(customContract, patchRes.index);
  assert.equal(customPreview.ok, true);
  assert.equal(customPreview.taxonomy_compatibility.compatible, true);
  const boundariesSec = customPreview.sections.find((s) => s.id === 'linkable-boundaries');
  assert.equal(boundariesSec.instances.length, 2);
  assert.deepEqual(
    boundariesSec.instances.map((i) => i.group),
    ['HTTP', 'Kafka']
  );
  const piiSec = customPreview.sections.find((s) => s.id === 'pii-handlers');
  assert.equal(piiSec.instances[0].counts.symbols, 1);

  // Preview same custom contract on a DEFAULT-taxonomy index -> fails clearly with missing taxonomy report
  const defaultRepoDir = path.join(tmp, 'repo-default');
  writeFiles(defaultRepoDir, {
    'src/util.js': 'export const VERSION = "1.0.0";\n',
  });
  const defaultIndex = await scanRepository(defaultRepoDir, { repoId: 'acme/default-lib' });
  const defaultPreview = previewContract(customContract, defaultIndex);
  assert.equal(defaultPreview.ok, false);
  assert.equal(defaultPreview.taxonomy_compatibility.compatible, false);
  assert.deepEqual(defaultPreview.taxonomy_compatibility.missing_required_categories, ['event-bus']);
  assert.deepEqual(defaultPreview.taxonomy_compatibility.missing_required_tags, ['pii']);
});

test('6. end-to-end cross-repo preview across rich service + minimal library + incremental input_hash stability', async (t) => {
  const tmp = makeTempDir('e2e-preview');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Repo A: rich microservice
  const repoA = path.join(tmp, 'orders-svc');
  writeFiles(repoA, {
    'package.json': JSON.stringify({
      name: '@acme/orders-svc',
      version: '1.0.0',
      type: 'module',
      scripts: { test: 'node --test', start: 'node src/api/server.js' },
      dependencies: { '@acme/billing-client': '^1.0.0' },
    }),
    'db/schema.sql': 'CREATE TABLE orders (id TEXT PRIMARY KEY, total INTEGER NOT NULL);\n',
    'src/domain/pricing.js': `export function computeTotal(price, qty) {
  if (qty <= 0) throw new Error('Invalid quantity');
  return price * qty;
}
`,
    'src/api/server.js': `import { computeTotal } from '../domain/pricing.js';

export const PORT = process.env.PORT || '3000';

export function handleCreateOrder(req) {
  return { total: computeTotal(req.price, req.qty), port: PORT };
}
`,
  });

  // Repo B: sibling provider
  const repoB = path.join(tmp, 'billing-client');
  writeFiles(repoB, {
    'package.json': JSON.stringify({
      name: '@acme/billing-client',
      version: '1.0.0',
      type: 'module',
    }),
    'src/index.js': 'export function chargeCard(amount) {\n  return { charged: amount };\n}\n',
  });

  // Repo C: minimal pure utility library
  const repoC = path.join(tmp, 'tiny-util');
  writeFiles(repoC, {
    'package.json': JSON.stringify({
      name: '@acme/tiny-util',
      version: '0.1.0',
      type: 'module',
    }),
    'index.js': 'export function add(a, b) {\n  return a + b;\n}\n',
  });

  const rawA = await scanRepository(repoA, { repoId: 'acme/orders-svc' });
  const rawB = await scanRepository(repoB, { repoId: 'acme/billing-client' });
  const rawC = await scanRepository(repoC, { repoId: 'acme/tiny-util' });

  const patchedA = applyPatch(rawA, {
    file_summaries: {
      'file:db/schema.sql': 'SQL DDL defining orders table.',
      'file:src/domain/pricing.js': 'Pricing calculation helpers.',
      'file:src/api/server.js': 'HTTP handler for creating orders.',
    },
    file_details: {
      'file:db/schema.sql': {
        role: 'Database schema',
        responsibilities: ['Defines orders table'],
      },
      'file:src/domain/pricing.js': {
        role: 'Domain pricing module',
        responsibilities: ['Computes order total and validates quantity'],
      },
      'file:src/api/server.js': {
        role: 'Order HTTP API handler',
        responsibilities: ['Reads PORT env var', 'Handles order creation requests'],
        side_effects: ['Reads process.env.PORT'],
      },
    },
    file_tags: {
      'file:db/schema.sql': ['data'],
      'file:src/domain/pricing.js': ['domain'],
      'file:src/api/server.js': ['interface', 'config'],
    },
    symbol_summaries: {
      'sym:src/domain/pricing.js#computeTotal:function': 'Multiplies price by positive qty.',
      'sym:src/api/server.js#PORT:constant': 'Server listen port from process.env.PORT.',
      'sym:src/api/server.js#handleCreateOrder:function': 'Computes order total for request.',
    },
    symbol_details: {
      'sym:src/domain/pricing.js#computeTotal:function': {
        behavior: ['Throws when qty <= 0', 'Returns price * qty'],
        inputs: { price: 'Unit price', qty: 'Positive item count' },
        outputs: 'Total integer price',
        side_effects: [],
        errors: ['Throws Error when qty <= 0'],
      },
      'sym:src/api/server.js#PORT:constant': {
        purpose: 'Reads process.env.PORT defaulting to 3000.',
      },
      'sym:src/api/server.js#handleCreateOrder:function': {
        behavior: ['Calls computeTotal with req.price and req.qty'],
        inputs: { req: 'Order request object' },
        outputs: 'Object containing total and port',
        side_effects: [],
        errors: [],
      },
    },
    symbol_tags: {
      'sym:src/domain/pricing.js#computeTotal:function': ['domain'],
      'sym:src/api/server.js#PORT:constant': ['config'],
      'sym:src/api/server.js#handleCreateOrder:function': ['interface'],
    },
    facts: [
      {
        id: 'fact:interface:provider-create-order',
        category: 'interface',
        tags: ['interface'],
        statement: 'Exposes POST /orders via handleCreateOrder.',
        data: { role: 'provider', channel: 'HTTP', identifiers: ['POST /orders'] },
        sources: [
          {
            file: 'file:src/api/server.js',
            symbol: 'sym:src/api/server.js#handleCreateOrder:function',
            lines: [5, 7],
          },
        ],
      },
      {
        id: 'fact:interface:consumer-charge-card',
        category: 'interface',
        tags: ['interface'],
        statement: 'Consumes billing charge RPC.',
        data: { role: 'consumer', channel: 'RPC', identifiers: ['chargeCard'] },
        sources: [
          {
            file: 'file:src/api/server.js',
            symbol: 'sym:src/api/server.js#handleCreateOrder:function',
            lines: [5, 7],
          },
        ],
      },
      {
        id: 'fact:flow:order-checkout',
        category: 'flow',
        tags: ['domain'],
        statement: 'Order checkout calls handleCreateOrder -> computeTotal.',
        data: {
          trigger: 'POST /orders',
          steps: ['sym:src/api/server.js#handleCreateOrder:function'],
        },
        sources: [
          {
            file: 'file:src/api/server.js',
            symbol: 'sym:src/api/server.js#handleCreateOrder:function',
            lines: [5, 7],
          },
        ],
      },
      {
        id: 'fact:config:server-port',
        category: 'config',
        tags: ['config'],
        statement: 'Reads PORT environment variable.',
        data: { keys: ['PORT'], defaults: { PORT: '3000' } },
        sources: [
          { file: 'file:src/api/server.js', symbol: 'sym:src/api/server.js#PORT:constant', lines: [3, 3] },
        ],
      },
      {
        id: 'fact:operations:npm-scripts',
        category: 'operations',
        tags: ['operations'],
        statement: 'Defines test and start scripts.',
        data: { commands: { test: 'node --test', start: 'node src/api/server.js' } },
        sources: [{ file: 'file:package.json', symbol: null, lines: [1, 8] }],
      },
      {
        id: 'fact:data:orders-table',
        category: 'data',
        tags: ['data'],
        statement: 'Orders SQL table stores id and total.',
        data: { name: 'orders', fields: ['id', 'total'], format: 'sql' },
        sources: [{ file: 'file:db/schema.sql', symbol: null, lines: [1, 1] }],
      },
    ],
  });
  assert.equal(patchedA.ok, true, JSON.stringify(patchedA.errors));

  const patchedB = applyPatch(rawB, {
    facts: [
      {
        id: 'fact:interface:provider-charge-card',
        category: 'interface',
        tags: ['interface'],
        statement: 'Provides chargeCard RPC.',
        data: { role: 'provider', channel: 'RPC', identifiers: ['chargeCard'] },
        sources: [
          { file: 'file:src/index.js', symbol: 'sym:src/index.js#chargeCard:function', lines: [1, 3] },
        ],
      },
    ],
  });
  assert.equal(patchedB.ok, true);

  const linkRes = linkLoadedIndexes([
    { key: 'a', index: patchedA.index },
    { key: 'b', index: patchedB.index },
  ]);
  const linkedA = linkRes.entries[0].index;
  const linkedB = linkRes.entries[1].index;

  // Test all 5 presets on rich Repo A (with sibling Repo B) and minimal Repo C
  const archContract = readJsonFile(path.join(PRESETS_DIR, 'architecture.contract.json'));
  for (const presetFile of fs.readdirSync(PRESETS_DIR)) {
    const contract = readJsonFile(path.join(PRESETS_DIR, presetFile));
    const prevA = previewContract(contract, linkedA, { siblingIndexes: [linkedB] });
    assert.equal(prevA.ok, true, `Preset ${presetFile} failed preview on Repo A: ${JSON.stringify(prevA.errors)}`);
    assert.equal(prevA.taxonomy_compatibility.compatible, true);

    const prevC = previewContract(contract, rawC);
    assert.equal(prevC.ok, true, `Preset ${presetFile} failed preview on Repo C: ${JSON.stringify(prevC.errors)}`);
    assert.equal(prevC.taxonomy_compatibility.compatible, true);
  }

  // Verify expand (follow_data_refs + call_depth: 1 + follow_links) and repeat_by on Repo A architecture
  const archPrevA = previewContract(archContract, linkedA, { siblingIndexes: [linkedB] });
  const subsystems = archPrevA.sections.find((s) => s.id === 'subsystem-boundaries');
  assert.deepEqual(
    subsystems.instances.map((i) => i.group),
    ['.root', 'db', 'src/api', 'src/domain']
  );

  const flows = archPrevA.sections.find((s) => s.id === 'core-flows');
  assert.equal(flows.instances.length, 1);
  // Expanded via follow_data_refs (handleCreateOrder) + call_depth: 1 (computeTotal + PORT)
  assert.ok(flows.instances[0].matched_ids.includes('sym:src/api/server.js#handleCreateOrder:function'));
  assert.ok(flows.instances[0].matched_ids.includes('sym:src/domain/pricing.js#computeTotal:function'));

  const linksSec = archPrevA.sections.find((s) => s.id === 'cross-repo-links');
  assert.equal(linksSec.instances[0].status, 'ready');
  assert.equal(linksSec.instances[0].counts.linked_facts, 1);

  // Verify incremental input_hash sensitivity: modify pricing.js callee body, sync, and confirm
  // core-flows hash changes while env-configuration hash stays identical
  writeFiles(repoA, {
    'src/domain/pricing.js': `export function computeTotal(price, qty) {
  if (qty <= 0) throw new Error('Invalid quantity');
  return Math.round(price * qty);
}
`,
  });
  const syncedA = await syncRepository(repoA, linkedA);
  const archAfter = previewContract(archContract, syncedA.index, { siblingIndexes: [linkedB] });

  const flowHashBefore = flows.instances[0].input_hash;
  const flowHashAfter = archAfter.sections.find((s) => s.id === 'core-flows').instances[0].input_hash;
  const envHashBefore = archPrevA.sections.find((s) => s.id === 'env-configuration').instances[0].input_hash;
  const envHashAfter = archAfter.sections.find((s) => s.id === 'env-configuration').instances[0].input_hash;

  assert.notEqual(flowHashBefore, flowHashAfter);
  assert.equal(envHashBefore, envHashAfter);
});
