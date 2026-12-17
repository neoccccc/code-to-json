import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { linkLoadedIndexes } from '../skills/fact-index-update/scripts/lib/link-query.mjs';
import { applyPatch } from '../skills/fact-index-update/scripts/lib/patch-validate.mjs';
import { scanRepository, syncRepository } from '../skills/fact-index-update/scripts/lib/repo-scan.mjs';
import { previewContract } from '../skills/doc-contract/scripts/lib/preview-selector.mjs';

import {
  DEFAULT_ENTITY_TAGS,
  DEFAULT_FACT_CATEGORIES,
  readJsonFile,
  writeJsonFile,
} from '../skills/doc-generate/scripts/lib/canonical.mjs';
import { selectContractInstances } from '../skills/doc-generate/scripts/lib/selector.mjs';

const DOC_CLI_PATH = path.resolve('skills/doc-generate/scripts/doc-cli.mjs');
const PRESETS_DIR = path.resolve('skills/doc-contract/presets');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dg-${prefix}-`));
}

function writeFiles(root, fileMap) {
  for (const [relPath, content] of Object.entries(fileMap)) {
    const abs = path.join(root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runDocCli(args, { cliPath = DOC_CLI_PATH, expectFailure = false, stdin = null } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], {
      encoding: 'utf8',
      input: stdin,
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

async function createSampleLinkedRepos(tmp) {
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

  const repoB = path.join(tmp, 'billing-client');
  writeFiles(repoB, {
    'package.json': JSON.stringify({
      name: '@acme/billing-client',
      version: '1.0.0',
      type: 'module',
    }),
    'src/index.js': 'export function chargeCard(amount) {\n  return { charged: amount };\n}\n',
  });

  const rawA = await scanRepository(repoA, { repoId: 'acme/orders-svc' });
  const rawB = await scanRepository(repoB, { repoId: 'acme/billing-client' });

  const patchedA = applyPatch(rawA, {
    files: {
      'file:db/schema.sql': {
        summary: 'SQL DDL defining orders table.',
        tags: ['data'],
        details: { role: 'Database schema', responsibilities: ['Defines orders table'] },
      },
      'file:src/domain/pricing.js': {
        summary: 'Pricing calculation helpers.',
        tags: ['domain'],
        details: {
          role: 'Domain pricing module',
          responsibilities: ['Computes order total and validates quantity'],
        },
      },
      'file:src/api/server.js': {
        summary: 'HTTP handler for creating orders.',
        tags: ['interface', 'config', 'security'],
        details: {
          role: 'Order HTTP API handler',
          responsibilities: ['Reads PORT env var', 'Handles order creation requests'],
          side_effects: ['Reads process.env.PORT'],
        },
      },
    },
    symbols: {
      'sym:src/domain/pricing.js#computeTotal:function': {
        summary: 'Multiplies price by positive qty.',
        tags: ['domain'],
        details: {
          behavior: ['Throws when qty <= 0', 'Returns price * qty'],
          inputs: { price: 'Unit price', qty: 'Positive item count' },
          outputs: 'Total integer price',
          side_effects: [],
          errors: ['Throws Error when qty <= 0'],
        },
      },
      'sym:src/api/server.js#PORT:constant': {
        summary: 'Server listen port from process.env.PORT.',
        tags: ['config'],
        details: { purpose: 'Reads process.env.PORT defaulting to 3000.' },
      },
      'sym:src/api/server.js#handleCreateOrder:function': {
        summary: 'Computes order total for request.',
        tags: ['interface', 'security'],
        details: {
          behavior: ['Calls computeTotal with req.price and req.qty'],
          inputs: { req: 'Order request object' },
          outputs: 'Object containing total and port',
          side_effects: [],
          errors: [],
        },
      },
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
        data: { keys: ['PORT'], defaults: { PORT: '3000' }, required: false },
        sources: [
          {
            file: 'file:src/api/server.js',
            symbol: 'sym:src/api/server.js#PORT:constant',
            lines: [3, 3],
          },
        ],
      },
      {
        id: 'fact:operations:npm-scripts',
        category: 'operations',
        tags: ['operations'],
        statement: 'Defines test and start scripts.',
        data: { commands: { test: 'node --test', start: 'node src/api/server.js' } },
        sources: [{ file: 'file:src/api/server.js', symbol: null, lines: [1, 7] }],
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
    files: {
      'file:src/index.js': {
        summary: 'Billing client entry module.',
        tags: ['interface'],
        details: { role: 'Billing RPC provider', responsibilities: ['Exports chargeCard'] },
      },
    },
    symbols: {
      'sym:src/index.js#chargeCard:function': {
        summary: 'Charges a card amount.',
        tags: ['interface'],
        details: {
          behavior: ['Returns charged amount object'],
          inputs: { amount: 'Charge amount' },
          outputs: 'Charge receipt',
          side_effects: [],
          errors: [],
        },
      },
    },
    facts: [
      {
        id: 'fact:interface:provider-charge-card',
        category: 'interface',
        tags: ['interface'],
        statement: 'Provides chargeCard RPC.',
        data: { role: 'provider', channel: 'RPC', identifiers: ['chargeCard'] },
        sources: [
          {
            file: 'file:src/index.js',
            symbol: 'sym:src/index.js#chargeCard:function',
            lines: [1, 3],
          },
        ],
      },
    ],
  });
  assert.equal(patchedB.ok, true, JSON.stringify(patchedB.errors));

  const linkRes = linkLoadedIndexes([
    { key: 'a', index: patchedA.index },
    { key: 'b', index: patchedB.index },
  ]);

  const indexAPath = path.join(repoA, 'ai-docs', 'fact_index.json');
  const indexBPath = path.join(repoB, 'ai-docs', 'fact_index.json');
  writeJsonFile(indexAPath, linkRes.entries[0].index);
  writeJsonFile(indexBPath, linkRes.entries[1].index);

  return {
    repoA,
    repoB,
    indexAPath,
    indexBPath,
    indexA: linkRes.entries[0].index,
    indexB: linkRes.entries[1].index,
  };
}

function buildValidArchitecturePatch(todoItems) {
  const sections = {};
  for (const item of todoItems) {
    if (item.section_id === 'system-overview') {
      sections[item.instance_id] = {
        content: [
          'The orders service processes order creation requests, computes line totals, and persists records while delegating card charges to the billing client.',
          '',
          '```mermaid',
          'flowchart TD',
          '  Client --> HTTPAPI[Order HTTP API]',
          '  HTTPAPI --> Pricing[Pricing Domain]',
          '  HTTPAPI --> Billing[Billing Client RPC]',
          '```',
        ].join('\n'),
      };
    } else if (item.section_id === 'subsystem-boundaries') {
      sections[item.instance_id] = {
        content: `### Module Summary (${item.display_group})\n\nHandles responsibilities for \`${item.display_group}\` based on indexed module specifications.`,
      };
    } else if (item.section_id === 'external-interfaces') {
      sections[item.instance_id] = {
        content: [
          '| Identifier | Inputs | Outputs | Errors / Side Effects |',
          '| :--- | :--- | :--- | :--- |',
          '| `POST /orders` (`handleCreateOrder`) | `req` (`price`, `qty`) | `{ total, port }` | Reads `PORT` env var; throws on invalid quantity |',
        ].join('\n'),
      };
    } else if (item.section_id === 'core-flows') {
      sections[item.instance_id] = {
        content: [
          'Order checkout handles `POST /orders` by invoking `handleCreateOrder` and delegating calculation to `computeTotal`.',
          '',
          '```mermaid',
          'sequenceDiagram',
          '  Client->>handleCreateOrder: POST /orders',
          '  handleCreateOrder->>computeTotal: computeTotal(price, qty)',
          '  computeTotal-->>handleCreateOrder: total',
          '  handleCreateOrder-->>Client: { total, port }',
          '```',
        ].join('\n'),
      };
    } else if (item.section_id === 'state-persistence-security') {
      sections[item.instance_id] = {
        content:
          'Persistent order state resides in the `orders` SQL table (`id`, `total`), while `handleCreateOrder` serves as the security-tagged entry boundary.',
      };
    } else {
      sections[item.instance_id] = {
        content: `Generated summary for ${item.heading}.`,
      };
    }
  }
  return { sections };
}

test('1. hash parity between doc-contract preview and doc-generate selector', async (t) => {
  const tmp = makeTempDir('parity');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { indexA, indexB } = await createSampleLinkedRepos(tmp);

  for (const file of fs.readdirSync(PRESETS_DIR)) {
    const contract = readJsonFile(path.join(PRESETS_DIR, file));
    const prev = previewContract(contract, indexA, { siblingIndexes: [indexB] });
    const sel = selectContractInstances(contract, indexA, { siblingIndexes: [indexB] });

    assert.equal(sel.ok, prev.ok);
    assert.equal(sel.contract_hash, prev.contract_hash);

    const prevInsts = prev.sections.flatMap((s) => s.instances);
    assert.equal(sel.instances.length, prevInsts.length);
    for (let i = 0; i < prevInsts.length; i += 1) {
      assert.equal(sel.instances[i].instance_id, prevInsts[i].instance_id);
      assert.equal(sel.instances[i].section_hash, prevInsts[i].section_hash);
      assert.equal(sel.instances[i].input_hash, prevInsts[i].input_hash);
    }
  }
});

test('2. all 7 deterministic templates render cleanly (including empty-deps metadata fallback)', async (t) => {
  const tmp = makeTempDir('deterministic');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoA, indexAPath, indexBPath } = await createSampleLinkedRepos(tmp);

  const detContractPath = path.join(tmp, 'deterministic.contract.json');
  writeJsonFile(detContractPath, {
    schema_version: '0.1',
    id: 'deterministic-suite',
    title: '{{repo.name}} Deterministic Suite',
    description: 'Exercises all 7 deterministic templates.',
    audience: 'engineers',
    fact_index_version: '0.3',
    output: {
      format: 'markdown',
      default_path: 'docs/DET.md',
      provenance: 'lockfile_only',
    },
    requires_taxonomy: {
      fact_categories: ['config', 'operations', 'interface'],
      optional_fact_categories: ['data'],
      entity_tags: [],
      optional_entity_tags: [...DEFAULT_ENTITY_TAGS],
    },
    sections: [
      {
        id: 'custom-table',
        heading: 'Custom Facts Table',
        level: 2,
        mode: 'deterministic',
        on_empty: 'error',
        select: { facts: { categories: ['data'] } },
        render: {
          template: 'table',
          source: 'facts',
          sort_by: 'id',
          columns: [
            { header: 'Table Name', from: 'data.name' },
            { header: 'Columns', from: 'data.fields' },
            { header: 'Summary', from: 'statement' },
          ],
        },
      },
      {
        id: 'default-list',
        heading: 'File List',
        level: 2,
        mode: 'deterministic',
        on_empty: 'error',
        select: { files: { exclude_non_code: true } },
        render: { template: 'list', source: 'files', sort_by: 'path' },
      },
      {
        id: 'sig-index',
        heading: 'Signatures',
        level: 2,
        mode: 'deterministic',
        on_empty: 'error',
        select: { symbols: { exported: true, kinds: ['function'] } },
        render: { template: 'signature_index', source: 'symbols', sort_by: 'qualified_name' },
      },
      {
        id: 'scripts',
        heading: 'Scripts',
        level: 2,
        mode: 'deterministic',
        on_empty: 'error',
        select: { repo: ['scripts'], facts: { categories: ['operations'] } },
        render: { template: 'scripts_table', source: 'facts', sort_by: 'id' },
      },
      {
        id: 'deps-empty-dev',
        heading: 'Dev Dependencies',
        level: 2,
        mode: 'deterministic',
        on_empty: 'placeholder',
        empty_message: 'No dev dependencies for {{repo.name}}.',
        select: { repo: ['metadata', 'packages', 'dependencies:dev'] },
        render: { template: 'dependencies_table', source: 'repo', sort_by: 'name' },
      },
      {
        id: 'env-vars',
        heading: 'Environment',
        level: 2,
        mode: 'deterministic',
        on_empty: 'error',
        select: { facts: { categories: ['config'] } },
        render: { template: 'env_table', source: 'facts', sort_by: 'id' },
      },
      {
        id: 'links',
        heading: 'Linked Repos',
        level: 2,
        mode: 'deterministic',
        on_empty: 'error',
        select: { repo: ['dependencies:resolved_repo_only'], facts: { has_links: true } },
        expand: { follow_links: true },
        render: { template: 'linked_repo_table', source: 'facts', sort_by: 'id' },
      },
    ],
  });

  const prep = runDocCli([
    'prepare',
    '--contract',
    detContractPath,
    '--repo',
    repoA,
    '--sibling-index',
    indexBPath,
  ]);
  assert.equal(prep.ok, true);
  assert.equal(prep.counts.deterministic_rendered, 7);
  assert.equal(prep.counts.synthesized_pending, 0);
  assert.equal(prep.progress.complete, true);

  const assembled = runDocCli([
    'assemble',
    '--contract',
    detContractPath,
    '--repo',
    repoA,
  ]);
  assert.equal(assembled.ok, true);

  const md = fs.readFileSync(path.join(repoA, 'ai-docs/generated/DET.md'), 'utf8');
  assert.match(md, /^# orders-svc Deterministic Suite/m);
  assert.match(md, /\| Table Name \| Columns \| Summary \|/);
  assert.match(md, /\| orders \| id, total \|/);
  assert.match(md, /- `src\/api\/server\.js`: HTTP handler/);
  assert.match(md, /\| `computeTotal` \| `function` \| `src\/domain\/pricing\.js` \|/);
  assert.match(md, /\| `test` \| `node --test` \|/);
  assert.match(md, /\*\*Languages:\*\* `javascript`, `sql`/);
  assert.match(md, /No dev dependencies for orders-svc\./);
  assert.match(md, /\| `PORT` \| `3000` \| No \|/);
  assert.match(md, /\| `acme\/billing-client` \| `consumes_from` \| `chargeCard` \| `chargeCard` \| Provides chargeCard RPC\. \|/);

  const val = runDocCli([
    'validate',
    '--contract',
    detContractPath,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
    '--strict',
  ]);
  assert.equal(val.ok, true);
});

test('3. end-to-end architecture.contract.json generation, clean lockfile_only prose, and repeat_by fact slug', async (t) => {
  const tmp = makeTempDir('e2e-arch');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoA, indexAPath, indexBPath } = await createSampleLinkedRepos(tmp);
  const archContract = path.join(PRESETS_DIR, 'architecture.contract.json');

  const prep = runDocCli([
    'prepare',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
  ]);
  assert.equal(prep.ok, true);
  assert.equal(prep.counts.deterministic_rendered, 2);
  assert.ok(prep.counts.synthesized_pending >= 5);

  const todo = runDocCli([
    'todo',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
    '--limit',
    '20',
    '--max-tokens',
    '100000',
  ]);
  assert.equal(todo.ok, true);
  assert.equal(todo.count, prep.counts.synthesized_pending);

  const patchPayload = buildValidArchitecturePatch(todo.items);
  const patchRes = runDocCli(
    [
      'patch',
      '--contract',
      archContract,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
      '--input',
      '-',
    ],
    { stdin: JSON.stringify(patchPayload) }
  );
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.progress.complete, true);

  const assembled = runDocCli([
    'assemble',
    '--contract',
    archContract,
    '--index',
    indexAPath,
  ]);
  assert.equal(assembled.ok, true);

  const md = fs.readFileSync(path.join(repoA, 'ai-docs/generated/ARCHITECTURE.md'), 'utf8');
  assert.match(md, /^## Execution Flow: order-checkout$/m);
  assert.doesNotMatch(md, /\b(?:file|sym|fact):/);

  const lock = readJsonFile(path.join(repoA, 'ai-docs/.doc-contracts/architecture-overview.lock.json'));
  assert.equal(lock.schema_version, '0.1');
  assert.equal(lock.provenance, 'lockfile_only');
  assert.ok(lock.instances['core-flows::fact:flow:order-checkout']);

  const val = runDocCli([
    'validate',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
    '--strict',
  ]);
  assert.equal(val.ok, true);
});

test('4. synthesized validation gates: max_words, required_table_columns, required_mermaid, heading nesting, fences, ID leaks, --partial, --dry-run', async (t) => {
  const tmp = makeTempDir('gates');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoA, indexAPath } = await createSampleLinkedRepos(tmp);

  const gatedContractPath = path.join(tmp, 'gated.contract.json');
  writeJsonFile(gatedContractPath, {
    schema_version: '0.1',
    id: 'gated-doc',
    title: '{{repo.name}} Gated',
    description: 'Tests format gates.',
    audience: 'engineers',
    fact_index_version: '0.3',
    output: { format: 'markdown', default_path: 'docs/GATED.md', provenance: 'lockfile_only' },
    requires_taxonomy: {
      fact_categories: ['interface'],
      optional_fact_categories: [],
      entity_tags: [],
      optional_entity_tags: [...DEFAULT_ENTITY_TAGS],
    },
    sections: [
      {
        id: 'bounded-mermaid',
        heading: 'Bounded Mermaid',
        level: 2,
        mode: 'synthesized',
        on_empty: 'error',
        select: { repo: ['metadata'] },
        format: {
          coverage: 'highlight',
          max_words: 20,
          required_mermaid: 'flowchart',
          instructions: 'Short prose plus flowchart.',
        },
      },
      {
        id: 'table-section',
        heading: 'Required Table',
        level: 2,
        mode: 'synthesized',
        on_empty: 'error',
        select: { facts: { categories: ['interface'] } },
        format: {
          coverage: 'exhaustive',
          required_table_columns: ['Route', 'Handler'],
          instructions: 'Provide table.',
        },
      },
    ],
  });

  runDocCli(['prepare', '--contract', gatedContractPath, '--index', indexAPath]);

  // Reject: >20 prose words, wrong mermaid type, heading level <= 2, unclosed fence, raw ID leak, missing table columns
  const tooManyWords = Array.from({ length: 25 }, (_, i) => `word${i}`).join(' ');
  const badPatch = runDocCli(
    [
      'patch',
      '--contract',
      gatedContractPath,
      '--index',
      indexAPath,
      '--input',
      '-',
    ],
    {
      expectFailure: true,
      stdin: JSON.stringify({
        sections: {
          'bounded-mermaid': {
            content: `${tooManyWords}\n\n## Illegal H2\n\n\`\`\`mermaid\nsequenceDiagram\n  A->>B: ping\n\`\`\``,
          },
          'table-section': {
            content: 'See file:src/api/server.js\n\n| Wrong | Header |\n| :--- | :--- |\n| a | b |\n\n```js\nunclosed',
          },
        },
      }),
    }
  );
  assert.equal(badPatch.status, 1);
  assert.equal(badPatch.output.ok, false);
  const joinedErrs = badPatch.output.errors.join('\n');
  assert.match(joinedErrs, /exceeds format\.max_words/);
  assert.match(joinedErrs, /must be deeper than section level 2/);
  assert.match(joinedErrs, /missing required Mermaid 'flowchart'/);
  assert.match(joinedErrs, /raw file: ID/);
  assert.match(joinedErrs, /missing required GFM table/);
  assert.match(joinedErrs, /unclosed Markdown code fence/);

  // --dry-run does not persist valid entry
  const dryRes = runDocCli(
    [
      'patch',
      '--contract',
      gatedContractPath,
      '--index',
      indexAPath,
      '--dry-run',
      '--input',
      '-',
    ],
    {
      stdin: JSON.stringify({
        sections: {
          'bounded-mermaid': {
            content:
              '### Flow\n\nConcise summary of the service.\n\n```mermaid\nflowchart TD\n  A[Client] --> B[API]\n  B --> C[Pricing]\n  C --> D[Store]\n  D --> E[Billing]\n  E --> F[Logs]\n  F --> G[Done]\n  G --> H[Resp]\n```',
          },
        },
      }),
    }
  );
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dry_run, true);
  const lockAfterDry = readJsonFile(path.join(repoA, 'ai-docs/.doc-contracts/gated-doc.lock.json'));
  assert.equal(lockAfterDry.instances['bounded-mermaid'].stale, true);

  // --partial commits valid bounded-mermaid (with large mermaid diagram ignored by prose word count) even when table-section fails
  const partialRes = runDocCli(
    [
      'patch',
      '--contract',
      gatedContractPath,
      '--index',
      indexAPath,
      '--partial',
      '--input',
      '-',
    ],
    {
      expectFailure: true,
      stdin: JSON.stringify({
        sections: {
          'bounded-mermaid': {
            content:
              '### Flow\n\nConcise summary of the service.\n\n```mermaid\nflowchart TD\n  A[Client] --> B[API]\n  B --> C[Pricing]\n  C --> D[Store]\n  D --> E[Billing]\n  E --> F[Logs]\n  F --> G[Done]\n  G --> H[Resp]\n```',
          },
          'table-section': {
            content: 'Missing table.',
          },
        },
      }),
    }
  );
  assert.equal(partialRes.status, 1);
  assert.deepEqual(partialRes.output.applied, ['bounded-mermaid']);
  const lockAfterPartial = readJsonFile(path.join(repoA, 'ai-docs/.doc-contracts/gated-doc.lock.json'));
  assert.equal(lockAfterPartial.instances['bounded-mermaid'].stale, false);
  assert.equal(lockAfterPartial.instances['table-section'].stale, true);
});

test('5. Level 2 focus binding: validates IDs and honors empty focus with on_empty omit/placeholder', async (t) => {
  const tmp = makeTempDir('focus');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoA, indexAPath } = await createSampleLinkedRepos(tmp);

  const focusContractPath = path.join(tmp, 'focus.contract.json');
  writeJsonFile(focusContractPath, {
    schema_version: '0.1',
    id: 'focus-doc',
    title: '{{repo.name}} Focus Doc',
    description: 'Tests Level 2 focus binding.',
    audience: 'engineers',
    fact_index_version: '0.3',
    output: { format: 'markdown', default_path: 'docs/FOCUS.md', provenance: 'lockfile_only' },
    requires_taxonomy: {
      fact_categories: ['interface'],
      optional_fact_categories: [],
      entity_tags: [],
      optional_entity_tags: [...DEFAULT_ENTITY_TAGS],
    },
    sections: [
      {
        id: 'focused-ready',
        heading: 'Focused Providers',
        level: 2,
        mode: 'synthesized',
        on_empty: 'error',
        select: { facts: { categories: ['interface'] } },
        focus: { include: 'Provider facts only', exclude: 'Consumer facts' },
        format: { coverage: 'exhaustive', instructions: 'List providers.' },
      },
      {
        id: 'focused-omit',
        heading: 'Focused Omitted',
        level: 2,
        mode: 'synthesized',
        on_empty: 'omit',
        select: { facts: { categories: ['interface'] } },
        focus: { include: 'GraphQL schemas only' },
        format: { coverage: 'exhaustive', instructions: 'List GraphQL.' },
      },
      {
        id: 'focused-placeholder',
        heading: 'Focused Placeholder',
        level: 2,
        mode: 'synthesized',
        on_empty: 'placeholder',
        empty_message: 'No matching gRPC endpoints.',
        select: { facts: { categories: ['interface'] } },
        focus: { include: 'gRPC endpoints only' },
        format: { coverage: 'exhaustive', instructions: 'List gRPC.' },
      },
    ],
  });

  runDocCli(['prepare', '--contract', focusContractPath, '--index', indexAPath]);

  // Reject missing focus_selected_ids, unknown ID, and overlapping selected/excluded IDs
  const invalidFocus = runDocCli(
    [
      'patch',
      '--contract',
      focusContractPath,
      '--index',
      indexAPath,
      '--input',
      '-',
    ],
    {
      expectFailure: true,
      stdin: JSON.stringify({
        sections: {
          'focused-ready': {
            focus_selected_ids: ['fact:interface:nonexistent'],
            content: 'Bad ID.',
          },
          'focused-omit': {
            focus_selected_ids: ['fact:interface:provider-create-order'],
            focus_excluded_ids: ['fact:interface:provider-create-order'],
            content: 'Overlap.',
          },
          'focused-placeholder': {
            content: 'Missing focus_selected_ids array.',
          },
        },
      }),
    }
  );
  assert.equal(invalidFocus.status, 1);
  assert.match(invalidFocus.output.errors.join('\n'), /unknown or unselected ID/);
  assert.match(invalidFocus.output.errors.join('\n'), /both focus_selected_ids and focus_excluded_ids/);
  assert.match(invalidFocus.output.errors.join('\n'), /focus_selected_ids array is required/);

  // Valid focus bindings: ready + empty-omit + empty-placeholder
  const okFocus = runDocCli(
    [
      'patch',
      '--contract',
      focusContractPath,
      '--index',
      indexAPath,
      '--input',
      '-',
    ],
    {
      stdin: JSON.stringify({
        sections: {
          'focused-ready': {
            focus_selected_ids: ['fact:interface:provider-create-order'],
            focus_excluded_ids: ['fact:interface:consumer-charge-card'],
            content: 'Exposes `POST /orders` for order creation.',
          },
          'focused-omit': {
            focus_selected_ids: [],
            focus_excluded_ids: [
              'fact:interface:provider-create-order',
              'fact:interface:consumer-charge-card',
            ],
            content: '',
          },
          'focused-placeholder': {
            focus_selected_ids: [],
            content: '',
          },
        },
      }),
    }
  );
  assert.equal(okFocus.ok, true);

  runDocCli(['assemble', '--contract', focusContractPath, '--index', indexAPath]);
  const md = fs.readFileSync(path.join(repoA, 'ai-docs/generated/FOCUS.md'), 'utf8');
  assert.match(md, /## Focused Providers/);
  assert.doesNotMatch(md, /## Focused Omitted/);
  assert.match(md, /## Focused Placeholder\n\nNo matching gRPC endpoints\./);

  const val = runDocCli([
    'validate',
    '--contract',
    focusContractPath,
    '--index',
    indexAPath,
    '--strict',
  ]);
  assert.equal(val.ok, true);
});

test('6. incremental update, read-only status drift, lockfile reuse, and manual block preservation', async (t) => {
  const tmp = makeTempDir('incremental-manual');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoA, indexAPath, indexBPath } = await createSampleLinkedRepos(tmp);
  const archContract = path.join(PRESETS_DIR, 'architecture.contract.json');

  // Initial generation using default lockfile under ai-docs/.doc-contracts/
  const prep1 = runDocCli([
    'prepare',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
  ]);
  const todo1 = runDocCli([
    'todo',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
    '--limit',
    '20',
    '--max-tokens',
    '100000',
  ]);
  runDocCli(
    [
      'patch',
      '--contract',
      archContract,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
      '--input',
      '-',
    ],
    { stdin: JSON.stringify(buildValidArchitecturePatch(todo1.items)) }
  );
  runDocCli([
    'assemble',
    '--contract',
    archContract,
    '--index',
    indexAPath,
  ]);

  // Insert unnamed + named manual blocks (with ### subheading) into System Overview (allow_manual_blocks: true)
  const docPath = path.join(repoA, 'ai-docs/generated/ARCHITECTURE.md');
  const origMd = fs.readFileSync(docPath, 'utf8');
  const manualUnnamed = [
    '<!-- doc-contract:manual:start -->',
    '### Team Ownership Notes',
    '',
    'Owned by Checkout Platform Team.',
    '<!-- doc-contract:manual:end -->',
  ].join('\n');
  const manualNamed = [
    '<!-- doc-contract:manual:start:slo-notes -->',
    'Target availability: 99.95%.',
    '<!-- doc-contract:manual:end:slo-notes -->',
  ].join('\n');
  const editedMd = origMd.replace(
    '## Subsystem: db',
    `${manualUnnamed}\n\n${manualNamed}\n\n## Subsystem: db`
  );
  fs.writeFileSync(docPath, editedMd, 'utf8');

  // validate --strict must still pass when only manual blocks were added in allow_manual_blocks section
  const valAfterManual = runDocCli([
    'validate',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
    '--strict',
  ]);
  assert.equal(valAfterManual.ok, true);

  // Modify callee pricing.js body -> syncRepository -> update pricing symbol & flow
  writeFiles(repoA, {
    'src/domain/pricing.js': `export function computeTotal(price, qty) {
  if (qty <= 0) throw new Error('Invalid quantity');
  return Math.round(price * qty);
}
`,
  });
  const preSyncIndex = readJsonFile(indexAPath);
  const synced = await syncRepository(repoA, preSyncIndex);
  const rePatched = applyPatch(synced.index, {
    mark_fresh: [
      'file:src/domain/pricing.js',
      'sym:src/domain/pricing.js#computeTotal:function',
      'sym:src/api/server.js#handleCreateOrder:function',
      'fact:flow:order-checkout',
    ],
  });
  assert.equal(rePatched.ok, true, JSON.stringify(rePatched.errors));
  writeJsonFile(indexAPath, rePatched.index);

  // Read-only status check detects drift in core-flows without modifying lockfile
  const statusRes = runDocCli([
    'status',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
  ]);
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.up_to_date, false);
  const flowStatus = statusRes.instances.find((i) => i.instance_id === 'core-flows::fact:flow:order-checkout');
  assert.equal(flowStatus.state, 'stale');
  assert.equal(flowStatus.reason, 'inputs_changed');

  // Re-run prepare: only core-flows is stale, all other synthesized sections reused!
  const prep2 = runDocCli([
    'prepare',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
  ]);
  assert.equal(prep2.ok, true);
  assert.equal(prep2.counts.synthesized_pending, 1);
  assert.equal(prep2.counts.synthesized_reused, prep1.counts.synthesized_pending - 1);
  assert.equal(prep2.pending_instances[0].instance_id, 'core-flows::fact:flow:order-checkout');
  assert.equal(prep2.pending_instances[0].stale_reason, 'inputs_changed');

  const todo2 = runDocCli([
    'todo',
    '--contract',
    archContract,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
  ]);
  assert.equal(todo2.count, 1);
  assert.ok(todo2.items[0].existing_content);

  runDocCli(
    [
      'patch',
      '--contract',
      archContract,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
      '--input',
      '-',
    ],
    { stdin: JSON.stringify(buildValidArchitecturePatch(todo2.items)) }
  );

  const asm2 = runDocCli([
    'assemble',
    '--contract',
    archContract,
    '--index',
    indexAPath,
  ]);
  assert.equal(asm2.ok, true);
  assert.equal(asm2.manual_blocks_preserved, 2);

  const finalMd = fs.readFileSync(docPath, 'utf8');
  assert.ok(finalMd.includes(manualUnnamed));
  assert.ok(finalMd.includes(manualNamed));
});

test('7. provenance styles (footnote & inline), stale index gate, taxonomy error, and on_empty=error', async (t) => {
  const tmp = makeTempDir('provenance-errors');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoA, indexAPath, indexA } = await createSampleLinkedRepos(tmp);

  for (const style of ['footnote', 'inline']) {
    const cPath = path.join(tmp, `${style}.contract.json`);
    const outRel = `ai-docs/generated/${style.toUpperCase()}.md`;
    writeJsonFile(cPath, {
      schema_version: '0.1',
      id: `prov-${style}`,
      title: `{{repo.name}} ${style}`,
      description: `Tests ${style} provenance.`,
      audience: 'engineers',
      fact_index_version: '0.3',
      output: { format: 'markdown', default_path: outRel, provenance: style },
      requires_taxonomy: {
        fact_categories: ['config'],
        optional_fact_categories: [],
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
          select: { facts: { categories: ['config'] } },
          format: { coverage: 'highlight', instructions: 'Summarize config.' },
        },
      ],
    });

    runDocCli(['prepare', '--contract', cPath, '--index', indexAPath]);
    runDocCli(
      ['patch', '--contract', cPath, '--index', indexAPath, '--input', '-'],
      { stdin: JSON.stringify({ sections: { overview: { content: 'Configures `PORT`.' } } }) }
    );
    runDocCli(['assemble', '--contract', cPath, '--index', indexAPath]);

    const md = fs.readFileSync(path.join(repoA, outRel), 'utf8');
    if (style === 'footnote') {
      assert.match(md, /## Overview \[\^overview\]/);
      assert.match(md, /\[\^overview\]: `fact:config:server-port`/);
    } else {
      assert.match(md, /_Sources: `fact:config:server-port`_/);
    }
    const val = runDocCli(['validate', '--contract', cPath, '--index', indexAPath, '--strict']);
    assert.equal(val.ok, true);
  }

  // Stale fact_index.json check under validate --strict vs --allow-stale
  const staleIndex = structuredClone(indexA);
  staleIndex.files[0].stale = true;
  const staleIndexPath = path.join(tmp, 'stale_index.json');
  writeJsonFile(staleIndexPath, staleIndex);

  const inlineContract = path.join(tmp, 'inline.contract.json');
  const valStaleFail = runDocCli(
    ['validate', '--contract', inlineContract, '--index', staleIndexPath, '--repo', repoA, '--strict'],
    { expectFailure: true }
  );
  assert.equal(valStaleFail.status, 1);
  assert.match(valStaleFail.output.errors.join('\n'), /stale item\(s\)/);

  const valStaleAllowed = runDocCli([
    'validate',
    '--contract',
    inlineContract,
    '--index',
    staleIndexPath,
    '--repo',
    repoA,
    '--strict',
    '--allow-stale',
  ]);
  assert.equal(valStaleAllowed.ok, true);

  // Taxonomy incompatibility & on_empty='error'
  const badTaxContract = path.join(tmp, 'bad-tax.contract.json');
  writeJsonFile(badTaxContract, {
    schema_version: '0.1',
    id: 'bad-tax',
    title: '{{repo.name}} Bad',
    description: 'Missing category.',
    audience: 'engineers',
    fact_index_version: '0.3',
    output: { format: 'markdown', default_path: 'docs/BAD.md', provenance: 'lockfile_only' },
    requires_taxonomy: {
      fact_categories: ['nonexistent-category'],
      optional_fact_categories: [],
      entity_tags: [],
      optional_entity_tags: [...DEFAULT_ENTITY_TAGS],
    },
    sections: [
      {
        id: 'empty-err',
        heading: 'Missing',
        level: 2,
        mode: 'synthesized',
        on_empty: 'error',
        select: { facts: { categories: ['nonexistent-category'] } },
        format: { coverage: 'exhaustive', instructions: 'Fail.' },
      },
    ],
  });

  const prepFail = runDocCli(
    ['prepare', '--contract', badTaxContract, '--index', indexAPath],
    { expectFailure: true }
  );
  assert.equal(prepFail.status, 1);
  assert.match(prepFail.output.errors.join('\n'), /missing required fact_categories/);
  assert.match(prepFail.output.errors.join('\n'), /on_empty='error'/);
});

test('8. parallel sharding (todo --shard <k>/<N> + patch --input-dir) and standalone drop-in isolation', async (t) => {
  const tmp = makeTempDir('shard-isolated');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoA, indexAPath, indexBPath } = await createSampleLinkedRepos(tmp);
  const archContract = path.join(PRESETS_DIR, 'architecture.contract.json');

  // Copy ONLY skills/doc-generate into an isolated target repo's .github/skills/doc-generate
  const isolatedSkillDir = path.join(repoA, '.github/skills/doc-generate');
  fs.cpSync(path.resolve('skills/doc-generate'), isolatedSkillDir, { recursive: true });
  const isolatedCli = path.join(isolatedSkillDir, 'scripts/doc-cli.mjs');

  const prep = runDocCli(
    [
      'prepare',
      '--contract',
      archContract,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
    ],
    { cliPath: isolatedCli }
  );
  assert.equal(prep.ok, true);

  const shard1 = runDocCli(
    [
      'todo',
      '--contract',
      archContract,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
      '--shard',
      '1/2',
      '--max-tokens',
      '100000',
    ],
    { cliPath: isolatedCli }
  );
  const shard2 = runDocCli(
    [
      'todo',
      '--contract',
      archContract,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
      '--shard',
      '2/2',
      '--max-tokens',
      '100000',
    ],
    { cliPath: isolatedCli }
  );

  const ids1 = shard1.items.map((i) => i.instance_id);
  const ids2 = shard2.items.map((i) => i.instance_id);
  assert.ok(ids1.length > 0 && ids2.length > 0);
  const overlap = ids1.filter((id) => ids2.includes(id));
  assert.deepEqual(overlap, []);
  assert.equal(ids1.length + ids2.length, prep.counts.synthesized_pending);

  const workDir = path.join(repoA, '.doc_work');
  writeJsonFile(path.join(workDir, 'patch-shard-1.json'), buildValidArchitecturePatch(shard1.items));
  writeJsonFile(path.join(workDir, 'patch-shard-2.json'), buildValidArchitecturePatch(shard2.items));

  const mergedPatch = runDocCli(
    [
      'patch',
      '--contract',
      archContract,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
      '--input-dir',
      workDir,
    ],
    { cliPath: isolatedCli }
  );
  assert.equal(mergedPatch.ok, true);
  assert.equal(mergedPatch.progress.complete, true);

  runDocCli(
    ['assemble', '--contract', archContract, '--index', indexAPath],
    { cliPath: isolatedCli }
  );
  const val = runDocCli(
    [
      'validate',
      '--contract',
      archContract,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
      '--strict',
    ],
    { cliPath: isolatedCli }
  );
  assert.equal(val.ok, true);
});

test('9. discover lists repo contracts with action_hint (generate_new, up_to_date, update_stale), ignores skill presets, and supports --contracts-dir', async (t) => {
  const tmp = makeTempDir('discover');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { repoA, indexAPath, indexBPath } = await createSampleLinkedRepos(tmp);

  // Decoy preset installed under .github/skills/ must be ignored by discover
  writeFiles(repoA, {
    '.github/skills/doc-contract/presets/api-reference.contract.json': fs.readFileSync(
      path.join(PRESETS_DIR, 'api-reference.contract.json'),
      'utf8'
    ),
  });

  // 1. Empty repo (no contracts yet, index exists)
  const emptyDisc = runDocCli(['discover', '--repo', repoA]);
  assert.equal(emptyDisc.ok, true);
  assert.equal(emptyDisc.index_exists, true);
  assert.equal(emptyDisc.count, 0);
  assert.deepEqual(emptyDisc.contracts, []);

  // 2. Add two contracts under ai-docs/contracts/ and test missing index detection
  const archDest = path.join(repoA, 'ai-docs/contracts/architecture.contract.json');
  const runbookDest = path.join(repoA, 'ai-docs/contracts/runbook.contract.json');
  const detDest = path.join(repoA, 'ai-docs/contracts/det-files.contract.json');
  fs.mkdirSync(path.dirname(archDest), { recursive: true });
  fs.copyFileSync(path.join(PRESETS_DIR, 'architecture.contract.json'), archDest);
  fs.copyFileSync(path.join(PRESETS_DIR, 'runbook.contract.json'), runbookDest);
  writeJsonFile(detDest, {
    schema_version: '0.1',
    id: 'det-files',
    title: '{{repo.name}} Files',
    description: 'Lists files.',
    audience: 'engineers',
    fact_index_version: '0.3',
    output: { format: 'markdown', default_path: 'ai-docs/generated/FILES.md', provenance: 'lockfile_only' },
    requires_taxonomy: {
      fact_categories: [],
      optional_fact_categories: [],
      entity_tags: [],
      optional_entity_tags: [...DEFAULT_ENTITY_TAGS],
    },
    sections: [
      {
        id: 'files-list',
        heading: 'Files',
        level: 2,
        mode: 'deterministic',
        on_empty: 'error',
        select: { files: { exclude_non_code: true } },
        render: { template: 'list', source: 'files', sort_by: 'path' },
      },
    ],
  });

  const missingIdxDisc = runDocCli([
    'discover',
    '--repo',
    repoA,
    '--index',
    path.join(tmp, 'does-not-exist.json'),
  ]);
  assert.equal(missingIdxDisc.ok, true);
  assert.equal(missingIdxDisc.index_exists, false);
  assert.equal(missingIdxDisc.count, 3);
  assert.ok(missingIdxDisc.contracts.every((c) => c.action_hint === 'generate_new'));

  // 3. Generate architecture + det-files, leave runbook ungenerated
  runDocCli([
    'prepare',
    '--contract',
    archDest,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
  ]);
  const todoArch = runDocCli([
    'todo',
    '--contract',
    archDest,
    '--index',
    indexAPath,
    '--sibling-index',
    indexBPath,
    '--limit',
    '20',
    '--max-tokens',
    '100000',
  ]);
  runDocCli(
    [
      'patch',
      '--contract',
      archDest,
      '--index',
      indexAPath,
      '--sibling-index',
      indexBPath,
      '--input',
      '-',
    ],
    { stdin: JSON.stringify(buildValidArchitecturePatch(todoArch.items)) }
  );
  runDocCli(['assemble', '--contract', archDest, '--index', indexAPath]);

  runDocCli(['prepare', '--contract', detDest, '--index', indexAPath]);
  runDocCli(['assemble', '--contract', detDest, '--index', indexAPath]);

  // 4. Modify pricing.js -> update det-files? No, add a new file so det-files becomes update_stale while architecture?
  //    Wait: adding a new file also affects architecture's files selector, so instead modify det-files output on disk to test drift,
  //    or check up_to_date first, then drift det-files on disk!
  const discBeforeDrift = runDocCli([
    'discover',
    '--repo',
    repoA,
    '--sibling-index',
    indexBPath,
  ]);
  assert.equal(discBeforeDrift.ok, true);
  assert.equal(discBeforeDrift.count, 3);
  const byIdBefore = Object.fromEntries(discBeforeDrift.contracts.map((c) => [c.id, c]));
  assert.equal(byIdBefore['architecture-overview'].action_hint, 'up_to_date');
  assert.equal(byIdBefore['det-files'].action_hint, 'up_to_date');
  assert.equal(byIdBefore['operational-runbook'].action_hint, 'generate_new');
  assert.equal(byIdBefore['operational-runbook'].output_path, 'ai-docs/generated/RUNBOOK.md');

  // Edit det-files generated output on disk -> discover reports update_stale for det-files only
  fs.writeFileSync(path.join(repoA, 'ai-docs/generated/FILES.md'), '# stale\n', 'utf8');
  const discAfterDrift = runDocCli([
    'discover',
    '--repo',
    repoA,
    '--sibling-index',
    indexBPath,
  ]);
  const byIdAfter = Object.fromEntries(discAfterDrift.contracts.map((c) => [c.id, c]));
  assert.equal(byIdAfter['architecture-overview'].action_hint, 'up_to_date');
  assert.equal(byIdAfter['det-files'].action_hint, 'update_stale');
  assert.equal(byIdAfter['operational-runbook'].action_hint, 'generate_new');

  // 5. Explicit --contracts-dir scans custom folder
  const customDir = path.join(tmp, 'custom-contracts');
  writeFiles(customDir, {
    'nested/only-here.contract.json': fs.readFileSync(runbookDest, 'utf8'),
  });
  const customDisc = runDocCli([
    'discover',
    '--repo',
    repoA,
    '--contracts-dir',
    customDir,
  ]);
  assert.equal(customDisc.ok, true);
  assert.equal(customDisc.count, 1);
  assert.equal(customDisc.contracts[0].id, 'operational-runbook');
  assert.equal(customDisc.contracts[0].action_hint, 'generate_new');
});
