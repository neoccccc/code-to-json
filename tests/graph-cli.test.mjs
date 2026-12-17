import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  GRAPH_VERSION,
  readJsonFile,
  writeCanonicalGraph,
} from '../skills/code-to-json/scripts/lib/canonical.mjs';
import { scanRepository, syncRepository } from '../skills/code-to-json/scripts/lib/repo-scan.mjs';
import {
  buildStats,
  traverseGraph,
  validateGraph,
} from '../skills/code-to-json/scripts/lib/traverse-validate.mjs';
import {
  blankExportTypeStar,
  blankVarianceAnnotations,
} from '../skills/code-to-json/scripts/lib/ts-ast.mjs';

const GRAPH_CLI_PATH = path.resolve('skills/code-to-json/scripts/graph-cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `c2j-graph-${prefix}-`));
}

function writeFiles(root, fileMap) {
  for (const [relPath, content] of Object.entries(fileMap)) {
    const abs = path.join(root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runCli(args, cwd) {
  const stdout = execFileSync(process.execPath, [GRAPH_CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
  });
  return JSON.parse(stdout);
}

test('pre-parse blanking preserves offsets for TS 5.0 export type * and TS 4.7 variance', () => {
  const exportSrc = `export type * from './types';\nexport type * as ns from './other';\n`;
  const blankedExport = blankExportTypeStar(exportSrc);
  assert.equal(blankedExport.length, exportSrc.length);
  assert.ok(!blankedExport.includes('export type *'));
  assert.ok(blankedExport.includes('export      * from'));

  const varSrc = `export interface Effect<out A, in E> { run(e: E): A; }\nclass Box<in out T> {}\n`;
  const blankedVar = blankVarianceAnnotations(varSrc);
  assert.equal(blankedVar.length, varSrc.length);
  assert.ok(blankedVar.includes('Effect<    A,    E>'));
  assert.ok(blankedVar.includes('Box<       T>'));
});

test('scan extracts TS interfaces/types/enums with child members, heritage, decorators, HOF fields, TSX components, ext: imports, and compact unresolved[]', async () => {
  const repo = makeTempDir('full');
  writeFiles(repo, {
    'package.json': JSON.stringify({ name: '@acme/orders', version: '1.0.0' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['src/*'],
        },
      },
    }),
    'src/types.ts': `
export enum OrderStatus {
  PENDING = 'pending',
  PAID = 'paid',
}

export interface Tag {
  label: string;
}

export interface Order<out T = string> {
  readonly id: T;
  status: OrderStatus;
  onSave: (tag: Tag) => void;
  summarize(): string;
}

export interface BaseStore<T> {
  findById(id: string): T | null;
}

export type OrderStore = BaseStore<Order> & {
  insert(order: Order): void;
  defaultStatus: OrderStatus;
};

export namespace Validation {
  export function isPositive(n: number): boolean {
    return n > 0;
  }
}
`,
    'src/decorators.ts': `
export function Logged() {
  return function (_target: unknown) {};
}

export function throttle<T extends (...args: unknown[]) => void>(fn: T): T {
  return fn;
}
`,
    'src/base.ts': `
export abstract class BaseService {
  protected audit(msg: string): void {
    console.log(msg);
  }
}
`,
    'src/service.ts': `
import { z } from 'zod';
import fs from 'node:fs';
import { BaseService } from './base.js';
import { Logged, throttle } from '@/decorators';
import { Order, OrderStatus, OrderStore, Validation } from '@/types';
import { ghost } from './does-not-exist';

@Logged()
export class OrderService extends BaseService implements OrderStore {
  public defaultStatus: OrderStatus = OrderStatus.PENDING;

  onRefresh = throttle(() => {
    this.audit('refresh');
  });

  findById(id: string): Order | null {
    z.string().parse(id);
    fs.existsSync(id);
    return null;
  }

  insert(order: Order): void {
    if (Validation.isPositive(1)) {
      this.audit(order.id);
      missingHelper(order);
    }
    ghost();
  }
}

export function createService(): OrderService {
  return new OrderService();
}
`,
    'src/index.ts': `
export type * from './types';
export { OrderService, createService } from './service';
`,
    'src/ui/OrderCard.tsx': `
import React from 'react';
import { createService } from '@/index';

export function Badge({ text }: { text: string }) {
  return <span>{text}</span>;
}

export const OrderCard = React.memo(() => {
  const svc = createService();
  return <Badge text={svc.defaultStatus} />;
});
`,
    'src/ambient.d.ts': `
export declare function externalInit(name: string): void;
`,
    'src/service.test.ts': `
import { createService } from './service';
export function testRun() {
  createService();
}
`,
  });

  const graph = await scanRepository(repo);
  assert.equal(graph.version, GRAPH_VERSION);
  assert.equal(graph.repo.name, '@acme/orders');

  const validation = validateGraph(graph);
  assert.equal(validation.ok, true, `Validation errors: ${validation.errors.join('; ')}`);

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const hasEdge = (source, target, kind) =>
    graph.edges.some((e) => e.source === source && e.target === target && e.kind === kind);

  // Test file excluded by default
  assert.equal(nodeById.has('file:src/service.test.ts'), false);

  // Enum + enum_member child nodes + contains edges
  assert.ok(nodeById.has('sym:src/types.ts#OrderStatus:enum'));
  assert.ok(nodeById.has('sym:src/types.ts#OrderStatus.PENDING:enum_member'));
  assert.ok(nodeById.has('sym:src/types.ts#OrderStatus.PAID:enum_member'));
  assert.ok(
    hasEdge(
      'sym:src/types.ts#OrderStatus:enum',
      'sym:src/types.ts#OrderStatus.PENDING:enum_member',
      'contains'
    )
  );

  // Interface child properties & methods (including function-typed property -> method)
  assert.ok(nodeById.has('sym:src/types.ts#Order.id:property'));
  assert.deepEqual(nodeById.get('sym:src/types.ts#Order.id:property').modifiers, ['readonly']);
  assert.ok(nodeById.has('sym:src/types.ts#Order.status:property'));
  assert.ok(nodeById.has('sym:src/types.ts#Order.onSave:method'));
  assert.ok(nodeById.has('sym:src/types.ts#Order.summarize:method'));
  assert.ok(
    hasEdge('sym:src/types.ts#Order:interface', 'sym:src/types.ts#Order.status:property', 'contains')
  );
  // Member-level `type_of` edges from Order.status -> OrderStatus and Order.onSave -> Tag
  assert.ok(
    hasEdge('sym:src/types.ts#Order.status:property', 'sym:src/types.ts#OrderStatus:enum', 'type_of')
  );
  assert.ok(
    hasEdge('sym:src/types.ts#Order.onSave:method', 'sym:src/types.ts#Tag:interface', 'type_of')
  );

  // Type alias intersection object members + contains + references + type_of
  assert.ok(nodeById.has('sym:src/types.ts#OrderStore:type'));
  assert.ok(nodeById.has('sym:src/types.ts#OrderStore.insert:method'));
  assert.ok(nodeById.has('sym:src/types.ts#OrderStore.defaultStatus:property'));
  assert.ok(
    hasEdge('sym:src/types.ts#OrderStore:type', 'sym:src/types.ts#BaseStore:interface', 'references')
  );
  assert.ok(
    hasEdge('sym:src/types.ts#OrderStore.insert:method', 'sym:src/types.ts#Order:interface', 'type_of')
  );

  // `returns` and `overrides` edges on OrderService methods
  assert.ok(
    hasEdge('sym:src/service.ts#OrderService.findById:method', 'sym:src/types.ts#Order:interface', 'returns')
  );
  assert.ok(
    hasEdge('sym:src/service.ts#createService:function', 'sym:src/service.ts#OrderService:class', 'returns')
  );
  assert.ok(
    hasEdge('sym:src/service.ts#OrderService.insert:method', 'sym:src/types.ts#OrderStore.insert:method', 'overrides')
  );
  assert.ok(
    hasEdge('sym:src/service.ts#OrderService.findById:method', 'sym:src/types.ts#BaseStore.findById:method', 'overrides')
  );

  // Namespace + nested function
  assert.ok(nodeById.has('sym:src/types.ts#Validation:namespace'));
  assert.ok(nodeById.has('sym:src/types.ts#Validation.isPositive:function'));
  assert.ok(
    hasEdge(
      'sym:src/types.ts#Validation:namespace',
      'sym:src/types.ts#Validation.isPositive:function',
      'contains'
    )
  );

  // Class heritage (`extends` + `implements`), decorator (`decorates`), HOF field as `method`,
  // inherited `this.audit()` resolution, enum member reference, and `instantiates`
  const svcCls = 'sym:src/service.ts#OrderService:class';
  assert.ok(hasEdge(svcCls, 'sym:src/base.ts#BaseService:class', 'extends'));
  assert.ok(hasEdge(svcCls, 'sym:src/types.ts#OrderStore:type', 'implements'));
  assert.ok(hasEdge(svcCls, 'sym:src/decorators.ts#Logged:function', 'decorates'));

  const refreshId = 'sym:src/service.ts#OrderService.onRefresh:method';
  assert.ok(nodeById.has(refreshId), 'HOF-wrapped arrow class field must be a method');
  assert.ok(hasEdge(refreshId, 'sym:src/decorators.ts#throttle:function', 'calls'));
  assert.ok(hasEdge(refreshId, 'sym:src/base.ts#BaseService.audit:method', 'calls'));

  assert.ok(
    hasEdge(
      'sym:src/service.ts#OrderService.defaultStatus:property',
      'sym:src/types.ts#OrderStatus.PENDING:enum_member',
      'references'
    )
  );
  assert.ok(
    hasEdge(
      'sym:src/service.ts#OrderService.insert:method',
      'sym:src/types.ts#Validation.isPositive:function',
      'calls'
    )
  );
  assert.ok(hasEdge('sym:src/service.ts#createService:function', svcCls, 'instantiates'));

  // External imports captured as `ext:<pkg>` on `imports` edges, NOT spammed into `unresolved`
  assert.ok(hasEdge('file:src/service.ts', 'ext:zod', 'imports'));
  assert.ok(hasEdge('file:src/service.ts', 'ext:node:fs', 'imports'));
  assert.equal(
    graph.unresolved.some((u) => u.name.startsWith('z.') || u.name.startsWith('fs.')),
    false,
    'External package calls must not pollute unresolved[]'
  );

  // Genuine unresolved local import & call captured compactly
  assert.ok(
    graph.unresolved.some(
      (u) => u.source === 'file:src/service.ts' && u.kind === 'imports' && u.name === './does-not-exist'
    )
  );
  assert.ok(
    graph.unresolved.some(
      (u) =>
        u.source === 'sym:src/service.ts#OrderService.insert:method' &&
        u.kind === 'calls' &&
        u.name === 'missingHelper'
    )
  );

  // Barrel re-export (`export type * from './types'` + `export { createService } from './service'`)
  assert.ok(hasEdge('file:src/index.ts', 'file:src/types.ts', 'imports'));
  assert.ok(hasEdge('file:src/index.ts', 'file:src/types.ts', 'exports'));
  assert.ok(hasEdge('file:src/index.ts', 'sym:src/service.ts#createService:function', 'exports'));

  // TSX components + JSX call + cross-barrel call resolution
  assert.equal(nodeById.get('sym:src/ui/OrderCard.tsx#Badge:component')?.kind, 'component');
  assert.equal(nodeById.get('sym:src/ui/OrderCard.tsx#OrderCard:component')?.kind, 'component');
  assert.ok(
    hasEdge(
      'sym:src/ui/OrderCard.tsx#OrderCard:component',
      'sym:src/service.ts#createService:function',
      'calls'
    )
  );
  assert.ok(
    hasEdge(
      'sym:src/ui/OrderCard.tsx#OrderCard:component',
      'sym:src/ui/OrderCard.tsx#Badge:component',
      'calls'
    )
  );

  // Ambient `.d.ts` function signature
  const ambientNode = nodeById.get('sym:src/ambient.d.ts#externalInit:function');
  assert.ok(ambientNode);
  assert.ok(ambientNode.modifiers.includes('ambient'));

  // Traversal checks
  const hierarchy = traverseGraph(graph, { hierarchy: 'sym:src/base.ts#BaseService:class' });
  assert.equal(hierarchy.descendants.length, 1);
  assert.equal(hierarchy.descendants[0].node.id, svcCls);

  const pathRes = traverseGraph(graph, {
    from: 'sym:src/ui/OrderCard.tsx#OrderCard:component',
    to: svcCls,
  });
  assert.equal(pathRes.found, true);
  assert.equal(pathRes.length, 2);
  assert.deepEqual(
    pathRes.edges.map((e) => e.kind),
    ['calls', 'instantiates']
  );

  const impact = traverseGraph(graph, {
    impact: 'sym:src/types.ts#OrderStatus:enum',
    depth: 3,
  });
  assert.ok(impact.nodes.some((n) => n.node.id === 'sym:src/types.ts#Order.status:property'));
  assert.ok(impact.nodes.some((n) => n.node.id === 'sym:src/service.ts#OrderService.defaultStatus:property'));

  fs.rmSync(repo, { recursive: true, force: true });
});

test('sync reports shift-tolerant lines (unchanged id & hash), modifications, additions, and deletions', async () => {
  const repo = makeTempDir('sync');
  writeFiles(repo, {
    'src/math.ts': `export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n`,
  });

  const graphPath = path.join(repo, 'ai-docs', 'code_graph.json');
  const initial = await scanRepository(repo);
  writeCanonicalGraph(graphPath, initial);

  const addBefore = initial.nodes.find((n) => n.id === 'sym:src/math.ts#add:function');
  assert.ok(addBefore);

  // Shift `add` down with blank lines, remove `sub`, add `mul`
  writeFiles(repo, {
    'src/math.ts': `// header comment\n\n\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n`,
  });

  const { graph: updated, report } = await syncRepository(repo, readJsonFile(graphPath));
  const addAfter = updated.nodes.find((n) => n.id === 'sym:src/math.ts#add:function');

  assert.equal(addAfter.id, addBefore.id);
  assert.equal(addAfter.hash, addBefore.hash);
  assert.notEqual(addAfter.lines[0], addBefore.lines[0]);

  assert.ok(report.nodes_shifted.includes('sym:src/math.ts#add:function'));
  assert.ok(report.nodes_added.includes('sym:src/math.ts#mul:function'));
  assert.ok(report.nodes_deleted.includes('sym:src/math.ts#sub:function'));
  assert.equal(report.nodes_modified.includes('sym:src/math.ts#add:function'), false);

  fs.rmSync(repo, { recursive: true, force: true });
});

test('graph-cli end-to-end scan, validate, traverse, and sync', () => {
  const repo = makeTempDir('cli');
  writeFiles(repo, {
    'src/a.ts': `export function greet(name: string): string { return name; }\n`,
    'src/b.ts': `import { greet } from './a';\nexport function run(): string { return greet('hi'); }\n`,
  });

  const scanRes = runCli(['scan', '--repo', repo], repo);
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.stats.files_total, 2);

  const valRes = runCli(['validate', '--graph', scanRes.graph_path], repo);
  assert.equal(valRes.ok, true);
  assert.deepEqual(valRes.errors, []);

  const callersRes = runCli(
    [
      'traverse',
      '--graph',
      scanRes.graph_path,
      '--callers',
      'sym:src/a.ts#greet:function',
    ],
    repo
  );
  assert.equal(callersRes.count, 1);
  assert.equal(callersRes.nodes[0].node.id, 'sym:src/b.ts#run:function');

  const syncRes = runCli(['sync', '--repo', repo, '--graph', scanRes.graph_path], repo);
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.report.files_unchanged, 2);

  fs.rmSync(repo, { recursive: true, force: true });
});

test('validateGraph rejects dangling targets and ext: on non-imports edges', () => {
  const badGraph = {
    version: GRAPH_VERSION,
    snapshot: { commit: null, dirty: false, generated_at: new Date().toISOString() },
    repo: { id: 'test/repo', name: 'repo' },
    nodes: [
      {
        id: 'file:src/a.ts',
        kind: 'file',
        name: 'a.ts',
        path: 'src/a.ts',
        language: 'typescript',
        lines: [1, 5],
        hash: 'a'.repeat(64),
      },
    ],
    edges: [
      { source: 'file:src/a.ts', target: 'sym:src/missing.ts#foo:function', kind: 'calls' },
      { source: 'file:src/a.ts', target: 'ext:zod', kind: 'calls' },
    ],
    unresolved: [],
  };

  const result = validateGraph(badGraph);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('does not exist')));
  assert.ok(result.errors.some((e) => e.includes("only allowed on 'imports'")));
  assert.equal(buildStats(badGraph).files_total, 1);

  const ctorStats = buildStats({
    ...badGraph,
    nodes: [
      ...badGraph.nodes,
      {
        id: 'sym:src/a.ts#A.constructor:constructor',
        kind: 'constructor',
        name: 'constructor',
        qualified_name: 'A.constructor',
        path: 'src/a.ts',
        lines: [2, 4],
        hash: 'b'.repeat(64),
        exported: true,
      },
    ],
  });
  assert.equal(ctorStats.nodes_by_kind.constructor, 1);
});

test('code-to-json runs cleanly when dropped into an isolated target repo .github/skills/', (t) => {
  const targetRepo = makeTempDir('isolated-skill');
  t.after(() => fs.rmSync(targetRepo, { recursive: true, force: true }));

  const destSkill = path.join(targetRepo, '.github/skills/code-to-json');
  fs.mkdirSync(path.dirname(destSkill), { recursive: true });
  fs.cpSync(path.resolve('skills/code-to-json'), destSkill, { recursive: true });
  fs.symlinkSync(path.resolve('node_modules'), path.join(destSkill, 'node_modules'));

  writeFiles(targetRepo, {
    'src/main.ts': `export interface Config { port: number; }\nexport function start(cfg: Config) { return cfg.port; }\n`,
  });

  const copiedCli = path.join(destSkill, 'scripts/graph-cli.mjs');
  const out = JSON.parse(
    execFileSync(process.execPath, [copiedCli, 'scan', '--repo', targetRepo], { encoding: 'utf8' })
  );
  assert.equal(out.ok, true);
  assert.equal(out.stats.files_total, 1);

  const val = JSON.parse(
    execFileSync(process.execPath, [copiedCli, 'validate', '--graph', out.graph_path], {
      encoding: 'utf8',
    })
  );
  assert.equal(val.ok, true);
});

test('sweet-spot bundle: metadata, constructor param properties, typed receivers, destructured exports, workspaces, and file diagnostics', async (t) => {
  const repo = makeTempDir('sweet-spot');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeFiles(repo, {
    'package.json': JSON.stringify({
      name: 'monorepo-root',
      private: true,
      workspaces: ['packages/*'],
    }),
    'packages/core/package.json': JSON.stringify({
      name: '@acme/core',
      version: '1.0.0',
      main: './dist/index.js',
      exports: {
        '.': './dist/index.js',
        './types': './src/types.ts',
      },
    }),
    'packages/core/src/types.ts': `
/** Core repository contract. */
export interface Repo<T extends { id: string }> {
  /** Save an entity. */
  save(item: T): Promise<boolean>;
}
`,
    'packages/core/src/index.ts': `
export * from './types';
export interface User {
  id: string;
}
`,
    'packages/api/package.json': JSON.stringify({
      name: '@acme/api',
      version: '1.0.0',
    }),
    'packages/api/src/user-service.ts': `
/**
 * User service module.
 */

import { Injectable } from '@nestjs/common';
import { Repo, User } from '@acme/core';

/** Concrete user store. */
export class UserRepo implements Repo<User> {
  async save(item: User): Promise<boolean> {
    return Boolean(item.id);
  }
}

/** Handles user workflows. */
@Injectable()
export class UserService<T extends User = User> {
  constructor(private readonly repo: UserRepo) {}

  /** Persist a user via injected repo. */
  async register(user: T, fallback?: Repo<User>): Promise<boolean> {
    await this.repo.save(user);
    if (fallback) {
      await fallback.save(user);
    }
    return true;
  }
}

export function buildService(): UserService {
  const repo = new UserRepo();
  return new UserService(repo);
}

export async function runAll(u: User): Promise<boolean> {
  const svc = buildService();
  await svc.register(u);
  return new UserRepo().save(u);
}

const hooks = { useUser: () => null, useUsers: () => [] };
export const { useUser, useUsers } = hooks;
`,
    'packages/api/src/schema.generated.ts': `// @generated DO NOT EDIT\nexport const VERSION = 1;\n`,
    'packages/api/src/broken.ts': `export function broken( { return 1; }\n`,
  });

  const graph = await scanRepository(repo);
  const validation = validateGraph(graph);
  assert.equal(validation.ok, true, `Validation errors: ${validation.errors.join('; ')}`);

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const hasEdge = (source, target, kind) =>
    graph.edges.some((e) => e.source === source && e.target === target && e.kind === kind);

  // 1. Monorepo workspace package resolution (`@acme/core` -> file:, NOT ext:)
  assert.ok(
    hasEdge('file:packages/api/src/user-service.ts', 'file:packages/core/src/index.ts', 'imports')
  );
  assert.equal(
    hasEdge('file:packages/api/src/user-service.ts', 'ext:@acme/core', 'imports'),
    false
  );
  assert.ok(
    hasEdge('file:packages/api/src/user-service.ts', 'ext:@nestjs/common', 'imports')
  );

  // 2. Metadata: docstring, type_parameters, params, return_type, decorators (including external @Injectable)
  const svcClass = nodeById.get('sym:packages/api/src/user-service.ts#UserService:class');
  assert.equal(svcClass.docstring, 'Handles user workflows.');
  assert.deepEqual(svcClass.type_parameters, ['T extends User = User']);
  assert.deepEqual(svcClass.decorators, ['Injectable()']);

  const registerMethod = nodeById.get(
    'sym:packages/api/src/user-service.ts#UserService.register:method'
  );
  assert.equal(registerMethod.docstring, 'Persist a user via injected repo.');
  assert.equal(registerMethod.return_type, 'Promise<boolean>');
  assert.deepEqual(registerMethod.params, [
    { name: 'user', type: 'T' },
    { name: 'fallback', type: 'Repo<User>', optional: true },
  ]);

  // File-level docstring + diagnostics (`generated`, `has_parse_error`)
  assert.equal(
    nodeById.get('file:packages/api/src/user-service.ts').docstring,
    'User service module.'
  );
  assert.equal(nodeById.get('file:packages/api/src/schema.generated.ts').generated, true);
  assert.equal(nodeById.get('file:packages/api/src/broken.ts').has_parse_error, true);

  // 3. Constructor parameter property emitted as `property` node with `type` + `type_of` edge
  const repoProp = nodeById.get('sym:packages/api/src/user-service.ts#UserService.repo:property');
  assert.ok(repoProp);
  assert.equal(repoProp.type, 'UserRepo');
  assert.deepEqual(repoProp.modifiers, ['private', 'readonly']);
  assert.ok(
    hasEdge(
      'sym:packages/api/src/user-service.ts#UserService.repo:property',
      'sym:packages/api/src/user-service.ts#UserRepo:class',
      'type_of'
    )
  );

  // 4. Typed receiver resolution:
  //    - `this.repo.save(user)` -> UserRepo.save
  //    - `fallback.save(user)` -> Repo.save (interface param receiver)
  //    - `svc.register(u)` -> UserService.register (inferred via `buildService()` return_type)
  //    - `new UserRepo().save(u)` -> UserRepo.save (chained `new`)
  assert.ok(
    hasEdge(
      'sym:packages/api/src/user-service.ts#UserService.register:method',
      'sym:packages/api/src/user-service.ts#UserRepo.save:method',
      'calls'
    )
  );
  assert.ok(
    hasEdge(
      'sym:packages/api/src/user-service.ts#UserService.register:method',
      'sym:packages/core/src/types.ts#Repo.save:method',
      'calls'
    )
  );
  assert.ok(
    hasEdge(
      'sym:packages/api/src/user-service.ts#runAll:function',
      'sym:packages/api/src/user-service.ts#UserService.register:method',
      'calls'
    )
  );
  assert.ok(
    hasEdge(
      'sym:packages/api/src/user-service.ts#runAll:function',
      'sym:packages/api/src/user-service.ts#UserRepo.save:method',
      'calls'
    )
  );

  // 5. `overrides` edge across workspace boundary (UserRepo.save -> @acme/core Repo.save)
  assert.ok(
    hasEdge(
      'sym:packages/api/src/user-service.ts#UserRepo.save:method',
      'sym:packages/core/src/types.ts#Repo.save:method',
      'overrides'
    )
  );
  const hier = traverseGraph(graph, { hierarchy: 'sym:packages/core/src/types.ts#Repo.save:method' });
  assert.ok(
    hier.descendants.some(
      (d) => d.node.id === 'sym:packages/api/src/user-service.ts#UserRepo.save:method'
    )
  );

  // 6. Destructured exported bindings
  assert.ok(nodeById.has('sym:packages/api/src/user-service.ts#useUser:constant'));
  assert.ok(nodeById.has('sym:packages/api/src/user-service.ts#useUsers:constant'));
  assert.equal(nodeById.get('sym:packages/api/src/user-service.ts#useUser:constant').exported, true);
});
