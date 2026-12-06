import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hashSymbolSpan, makeSymbolBaseId, uniqueSorted } from './canonical.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let cachedParserPromise = null;

async function loadTreeSitterRuntime() {
  const vendorDir = path.resolve(__dirname, '../vendor');
  const vendoredJs = path.join(vendorDir, 'tree-sitter.js');
  const vendoredCoreWasm = path.join(vendorDir, 'tree-sitter.wasm');
  const vendoredJsWasm = path.join(vendorDir, 'tree-sitter-javascript.wasm');

  if (
    fs.existsSync(vendoredJs) &&
    fs.existsSync(vendoredCoreWasm) &&
    fs.existsSync(vendoredJsWasm)
  ) {
    const { Language, Parser } = await import(pathToFileURL(vendoredJs).href);
    return { Language, Parser, jsWasmPath: vendoredJsWasm };
  }

  // Fallback for local workspace development from `packages/fact-cli`
  const require = createRequire(import.meta.url);
  const { Language, Parser } = await import('web-tree-sitter');
  const jsWasmPath = require.resolve('tree-sitter-wasms/out/tree-sitter-javascript.wasm');
  return { Language, Parser, jsWasmPath };
}

export async function getJsParser() {
  if (!cachedParserPromise) {
    cachedParserPromise = (async () => {
      const { Language, Parser, jsWasmPath } = await loadTreeSitterRuntime();
      await Parser.init();
      const jsLang = await Language.load(jsWasmPath);
      const parser = new Parser();
      parser.setLanguage(jsLang);
      return parser;
    })();
  }
  return cachedParserPromise;
}

const FUNCTION_LIKE_NODES = new Set([
  'arrow_function',
  'function_expression',
  'function',
  'generator_function',
]);

const SCOPE_BOUNDARY_NODES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'arrow_function',
  'function_expression',
  'function',
  'generator_function',
  'method_definition',
  'class_declaration',
  'class',
]);

function stripQuotes(raw) {
  if (!raw || raw.length < 2) return raw;
  const first = raw[0];
  const last = raw[raw.length - 1];
  if ((first === "'" && last === "'") || (first === '"' && last === '"') || (first === '`' && last === '`')) {
    return raw.slice(1, -1);
  }
  return raw;
}

function extractPrimitiveValue(node) {
  if (!node) return null;
  if (node.type === 'number') {
    const num = Number(node.text.replace(/_/g, ''));
    return Number.isFinite(num) ? num : null;
  }
  if (node.type === 'unary_expression') {
    const op = node.childForFieldName('operator')?.text;
    const arg = node.childForFieldName('argument');
    if ((op === '-' || op === '+') && arg?.type === 'number') {
      const num = Number(`${op}${arg.text.replace(/_/g, '')}`);
      return Number.isFinite(num) ? num : null;
    }
  }
  if (node.type === 'true') return true;
  if (node.type === 'false') return false;
  if (node.type === 'string') return stripQuotes(node.text);
  if (node.type === 'template_string' && !node.text.includes('${')) {
    return stripQuotes(node.text);
  }
  return null;
}

function cleanSignature(headerText) {
  return headerText.replace(/\s+/g, ' ').trim();
}

function buildDeclarationSignature(declNode, prefix = '') {
  const body = declNode.childForFieldName('body');
  let raw = body ? declNode.text.slice(0, Math.max(0, body.startIndex - declNode.startIndex)) : declNode.text;
  raw = cleanSignature(raw).replace(/\{$/, '').trim();
  const full = prefix ? `${prefix} ${raw}`.trim() : raw;
  return full.length > 240 ? `${full.slice(0, 237)}...` : full;
}

function extractLeadingDocstring(targetNode) {
  // Walk up to outer statement (`export_statement`, `lexical_declaration`) if applicable
  let anchor = targetNode;
  if (
    anchor.parent &&
    (anchor.parent.type === 'lexical_declaration' || anchor.parent.type === 'variable_declaration')
  ) {
    anchor = anchor.parent;
  }
  if (anchor.parent && anchor.parent.type === 'export_statement') {
    anchor = anchor.parent;
  }

  const comments = [];
  let prev = anchor.previousSibling;
  let expectedMaxEndRow = anchor.startPosition.row;

  while (prev && prev.type === 'comment') {
    if (expectedMaxEndRow - prev.endPosition.row > 1) break;
    comments.unshift(prev.text);
    expectedMaxEndRow = prev.startPosition.row;
    prev = prev.previousSibling;
  }

  if (comments.length === 0) return null;
  const cleaned = comments
    .map((text) => {
      if (text.startsWith('/*')) {
        return text
          .replace(/^\/\*+\s*/, '')
          .replace(/\s*\*+\/$/, '')
          .split('\n')
          .map((line) => line.replace(/^\s*\*\s?/, '').trimEnd())
          .join('\n')
          .trim();
      }
      return text.replace(/^\/\/+\s?/, '').trim();
    })
    .filter(Boolean)
    .join('\n');

  return cleaned || null;
}

function isProcessEnvObject(node) {
  if (!node || node.type !== 'member_expression') return false;
  const obj = node.childForFieldName('object');
  const prop = node.childForFieldName('property');
  return obj?.type === 'identifier' && obj.text === 'process' && prop?.text === 'env';
}

function collectImportsExportsAndEnv(rootNode) {
  const importsMap = new Map(); // source -> Set<specifier>
  const localImportBindings = new Map(); // localIdentifier -> { source, importedName }
  const exportedNames = new Set();
  const envKeys = new Set();

  function addImport(source, specifiers = []) {
    if (!source) return;
    if (!importsMap.has(source)) {
      importsMap.set(source, new Set());
    }
    const set = importsMap.get(source);
    for (const s of specifiers) {
      if (s) set.add(s);
    }
  }

  function visit(node) {
    // 1. ESM import_statement
    if (node.type === 'import_statement') {
      const sourceNode = node.childForFieldName('source');
      const source = sourceNode ? stripQuotes(sourceNode.text) : null;
      const specs = [];

      const importClause = node.namedChildren.find((c) => c.type === 'import_clause');
      if (importClause) {
        for (const child of importClause.namedChildren) {
          if (child.type === 'identifier') {
            specs.push('default');
            localImportBindings.set(child.text, { source, importedName: 'default' });
          } else if (child.type === 'namespace_import') {
            const alias = child.namedChildren.find((c) => c.type === 'identifier')?.text;
            specs.push('*');
            if (alias) {
              localImportBindings.set(alias, { source, importedName: '*' });
            }
          } else if (child.type === 'named_imports') {
            for (const spec of child.namedChildren) {
              if (spec.type === 'import_specifier') {
                const nameNode = spec.childForFieldName('name');
                const aliasNode = spec.childForFieldName('alias');
                const imported = nameNode?.text;
                const local = aliasNode?.text || imported;
                if (imported) specs.push(imported);
                if (local && imported) {
                  localImportBindings.set(local, { source, importedName: imported });
                }
              }
            }
          }
        }
      }
      addImport(source, specs);
    }

    // 2. Dynamic import('...') and CommonJS require('...')
    if (node.type === 'call_expression') {
      const fnNode = node.childForFieldName('function');
      const argsNode = node.childForFieldName('arguments');
      const firstArg = argsNode?.namedChildren[0];

      if (
        (fnNode?.type === 'import' || (fnNode?.type === 'identifier' && fnNode.text === 'require')) &&
        firstArg &&
        (firstArg.type === 'string' || (firstArg.type === 'template_string' && !firstArg.text.includes('${')))
      ) {
        const source = stripQuotes(firstArg.text);
        const specs = [];
        if (fnNode.text === 'require' && node.parent?.type === 'variable_declarator') {
          const lhs = node.parent.childForFieldName('name');
          if (lhs?.type === 'identifier') {
            specs.push('default');
            localImportBindings.set(lhs.text, { source, importedName: '*' });
          } else if (lhs?.type === 'object_pattern') {
            for (const prop of lhs.namedChildren) {
              if (prop.type === 'shorthand_property_identifier_pattern') {
                specs.push(prop.text);
                localImportBindings.set(prop.text, { source, importedName: prop.text });
              } else if (prop.type === 'pair_pattern') {
                const key = prop.childForFieldName('key')?.text;
                const val = prop.childForFieldName('value')?.text;
                if (key) specs.push(key);
                if (key && val) {
                  localImportBindings.set(val, { source, importedName: key });
                }
              }
            }
          }
        }
        addImport(source, specs);
      }
    }

    // 3. Export statements (`export { a, b as c } [from './x']`)
    if (node.type === 'export_statement') {
      const sourceNode = node.childForFieldName('source');
      const reexportSource = sourceNode ? stripQuotes(sourceNode.text) : null;
      const reexportSpecs = [];

      if (node.text.trimStart().startsWith('export default')) {
        exportedNames.add('default');
      }

      for (const child of node.namedChildren) {
        if (child.type === 'export_clause') {
          for (const spec of child.namedChildren) {
            if (spec.type === 'export_specifier') {
              const orig = spec.childForFieldName('name')?.text;
              const alias = spec.childForFieldName('alias')?.text || orig;
              if (alias) exportedNames.add(alias);
              if (reexportSource && orig) reexportSpecs.push(orig);
            }
          }
        } else if (child.type === 'namespace_export') {
          const alias = child.namedChildren.find((c) => c.type === 'identifier')?.text || '*';
          exportedNames.add(alias);
          if (reexportSource) reexportSpecs.push('*');
        }
      }
      if (reexportSource) {
        addImport(reexportSource, reexportSpecs);
      }
    }

    // 4. CommonJS exports (`module.exports = ...`, `exports.foo = ...`)
    if (node.type === 'assignment_expression') {
      const left = node.childForFieldName('left');
      const right = node.childForFieldName('right');
      if (left?.type === 'member_expression') {
        const obj = left.childForFieldName('object');
        const prop = left.childForFieldName('property');
        if (obj?.text === 'module' && prop?.text === 'exports') {
          if (right?.type === 'object') {
            for (const member of right.namedChildren) {
              if (member.type === 'shorthand_property_identifier') {
                exportedNames.add(member.text);
              } else if (member.type === 'pair' || member.type === 'method_definition') {
                const k = (member.childForFieldName('key') || member.childForFieldName('name'))?.text;
                if (k) exportedNames.add(stripQuotes(k));
              }
            }
          } else if (right?.type === 'identifier') {
            exportedNames.add(right.text);
          } else {
            exportedNames.add('default');
          }
        } else if (obj?.text === 'exports' && prop?.text) {
          exportedNames.add(prop.text);
        } else if (
          obj?.type === 'member_expression' &&
          obj.childForFieldName('object')?.text === 'module' &&
          obj.childForFieldName('property')?.text === 'exports' &&
          prop?.text
        ) {
          exportedNames.add(prop.text);
        }
      }
    }

    // 5. Environment variable reads: `process.env.KEY`, `process.env['KEY']`, `const { KEY } = process.env`
    if (node.type === 'member_expression') {
      const obj = node.childForFieldName('object');
      const prop = node.childForFieldName('property');
      if (isProcessEnvObject(obj) && prop?.text) {
        envKeys.add(prop.text);
      }
    } else if (node.type === 'subscript_expression') {
      const obj = node.childForFieldName('object');
      const idx = node.childForFieldName('index');
      if (isProcessEnvObject(obj) && idx && (idx.type === 'string' || idx.type === 'template_string')) {
        if (!idx.text.includes('${')) {
          envKeys.add(stripQuotes(idx.text));
        }
      }
    } else if (node.type === 'variable_declarator') {
      const lhs = node.childForFieldName('name');
      const rhs = node.childForFieldName('value');
      if (lhs?.type === 'object_pattern' && isProcessEnvObject(rhs)) {
        for (const prop of lhs.namedChildren) {
          if (prop.type === 'shorthand_property_identifier_pattern') {
            envKeys.add(prop.text);
          } else if (prop.type === 'object_assignment_pattern') {
            const leftKey = prop.childForFieldName('left')?.text;
            if (leftKey) envKeys.add(leftKey);
          } else if (prop.type === 'pair_pattern') {
            const key = prop.childForFieldName('key')?.text;
            if (key) envKeys.add(stripQuotes(key));
          }
        }
      }
    }

    for (const child of node.namedChildren) {
      visit(child);
    }
  }

  visit(rootNode);

  return {
    importsMap,
    localImportBindings,
    exportedNames,
    envKeys: uniqueSorted([...envKeys]),
  };
}

function isSeparateSymbolBoundary(node) {
  if (
    node.type === 'function_declaration' ||
    node.type === 'generator_function_declaration' ||
    node.type === 'class_declaration' ||
    node.type === 'method_definition'
  ) {
    return true;
  }
  if (node.type === 'field_definition') {
    const valNode = node.childForFieldName('value');
    return Boolean(valNode && FUNCTION_LIKE_NODES.has(valNode.type));
  }
  if (FUNCTION_LIKE_NODES.has(node.type) || node.type === 'class') {
    const p = node.parent;
    if (p?.type === 'variable_declarator' && p.childForFieldName('name')?.type === 'identifier') {
      return true;
    }
    if (p?.type === 'field_definition') {
      return true;
    }
  }
  return false;
}

function collectPatternBindings(patternNode, targetSet) {
  if (!patternNode) return;
  if (patternNode.type === 'identifier' || patternNode.type === 'shorthand_property_identifier_pattern') {
    targetSet.add(patternNode.text);
    return;
  }
  if (patternNode.type === 'assignment_pattern' || patternNode.type === 'object_assignment_pattern') {
    collectPatternBindings(patternNode.childForFieldName('left'), targetSet);
    return;
  }
  if (patternNode.type === 'pair_pattern') {
    collectPatternBindings(patternNode.childForFieldName('value'), targetSet);
    return;
  }
  if (patternNode.type === 'rest_pattern') {
    for (const c of patternNode.namedChildren) collectPatternBindings(c, targetSet);
    return;
  }
  if (
    patternNode.type === 'object_pattern' ||
    patternNode.type === 'array_pattern' ||
    patternNode.type === 'formal_parameters'
  ) {
    for (const c of patternNode.namedChildren) collectPatternBindings(c, targetSet);
  }
}

function collectRawCallsInBody(bodyNode) {
  if (!bodyNode) return [];
  const rawCalls = [];

  function walk(node, isRoot) {
    if (!isRoot && isSeparateSymbolBoundary(node)) {
      return;
    }

    if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      if (fn) {
        if (fn.type === 'identifier' && fn.text !== 'require') {
          rawCalls.push({ type: 'ident', name: fn.text });
        } else if (fn.type === 'member_expression') {
          const obj = fn.childForFieldName('object');
          const prop = fn.childForFieldName('property');
          if (obj?.type === 'this' && prop?.text) {
            rawCalls.push({ type: 'this_member', name: prop.text });
          } else if (obj?.type === 'identifier' && prop?.text) {
            rawCalls.push({ type: 'member', object: obj.text, property: prop.text });
          } else if (prop?.text) {
            rawCalls.push({ type: 'external', text: cleanSignature(fn.text) });
          }
        }
      }
    } else if (node.type === 'new_expression') {
      const ctor = node.childForFieldName('constructor');
      if (ctor?.type === 'identifier') {
        rawCalls.push({ type: 'new_ident', name: ctor.text });
      } else if (ctor?.type === 'member_expression') {
        const obj = ctor.childForFieldName('object');
        const prop = ctor.childForFieldName('property');
        if (obj?.type === 'identifier' && prop?.text) {
          rawCalls.push({ type: 'new_member', object: obj.text, property: prop.text });
        } else {
          rawCalls.push({ type: 'external', text: `new ${cleanSignature(ctor.text)}` });
        }
      }
    }

    for (const child of node.namedChildren) {
      walk(child, false);
    }
  }

  walk(bodyNode, true);
  return rawCalls;
}

const JS_GLOBAL_BUILTINS = new Set([
  'undefined',
  'NaN',
  'Infinity',
  'globalThis',
  'process',
  'console',
  'Buffer',
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'BigInt',
  'Math',
  'Date',
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Promise',
  'JSON',
  'URL',
  'URLSearchParams',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'fetch',
  'require',
  'module',
  'exports',
  'arguments',
]);

/**
 * Extracts AST symbol references (constants, variables, functions passed as values,
 * base classes in `extends`, default parameter expressions) while respecting local variable shadowing.
 */
function collectRawRefsInSymbol(spanNode, bodyNode) {
  const rawRefs = [];

  // For classes, scan only `class_heritage` (`extends BaseClass`) so methods own their own refs
  if (spanNode.type === 'class_declaration' || spanNode.type === 'class') {
    const heritage = spanNode.namedChildren.find((c) => c.type === 'class_heritage');
    if (heritage) {
      walkExpr(heritage, new Set(), true);
    }
    return rawRefs;
  }

  function extendLocalsForScope(scopeNode, parentLocals) {
    const locals = new Set(parentLocals);
    if (scopeNode.type === 'variable_declarator') {
      collectPatternBindings(scopeNode.childForFieldName('name'), locals);
      const val = scopeNode.childForFieldName('value');
      if (val && FUNCTION_LIKE_NODES.has(val.type)) {
        collectPatternBindings(val.childForFieldName('parameters'), locals);
        collectPatternBindings(val.childForFieldName('parameter'), locals);
      }
    } else {
      collectPatternBindings(scopeNode.childForFieldName('parameters'), locals);
      collectPatternBindings(scopeNode.childForFieldName('parameter'), locals);
    }

    // Collect block-level declarations directly inside body without descending into separate symbols
    function scanBlockDecls(n, isRoot) {
      if (!isRoot && isSeparateSymbolBoundary(n)) return;
      if (n.type === 'variable_declarator') {
        collectPatternBindings(n.childForFieldName('name'), locals);
      } else if (n.type === 'catch_clause') {
        collectPatternBindings(n.childForFieldName('parameter'), locals);
      }
      for (const c of n.namedChildren) {
        if (FUNCTION_LIKE_NODES.has(c.type) && !isSeparateSymbolBoundary(c)) continue;
        scanBlockDecls(c, false);
      }
    }
    scanBlockDecls(scopeNode, true);
    return locals;
  }

  function walkDefaultParamValues(paramsNode, locals) {
    if (!paramsNode) return;
    for (const child of paramsNode.namedChildren) {
      if (child.type === 'assignment_pattern' || child.type === 'object_assignment_pattern') {
        walkExpr(child.childForFieldName('right'), locals, false);
      } else {
        walkDefaultParamValues(child, locals);
      }
    }
  }

  function walkExpr(node, locals, isRoot) {
    if (!node) return;
    if (!isRoot && isSeparateSymbolBoundary(node)) {
      // Still capture the declared child symbol name if declared inside this scope? No, child is its own symbol.
      return;
    }

    // Inline callback (e.g. `.map(x => x * FACTOR)`): extend locals with callback params!
    if (!isRoot && FUNCTION_LIKE_NODES.has(node.type)) {
      const innerLocals = extendLocalsForScope(node, locals);
      walkDefaultParamValues(node.childForFieldName('parameters'), locals);
      walkExpr(node.childForFieldName('body'), innerLocals, false);
      return;
    }

    if (node.type === 'variable_declarator') {
      // Only walk RHS value, skip LHS binding pattern (except default values inside destructuring!)
      walkDefaultParamValues(node.childForFieldName('name'), locals);
      walkExpr(node.childForFieldName('value'), locals, false);
      return;
    }

    if (node.type === 'member_expression') {
      const obj = node.childForFieldName('object');
      const prop = node.childForFieldName('property');
      if (obj?.type === 'this' && prop?.text) {
        rawRefs.push({ type: 'this_member', name: prop.text });
        return;
      }
      if (obj?.type === 'identifier' && prop?.text && !locals.has(obj.text) && !JS_GLOBAL_BUILTINS.has(obj.text)) {
        rawRefs.push({ type: 'member', object: obj.text, property: prop.text });
        rawRefs.push({ type: 'ident', name: obj.text });
        return;
      }
      walkExpr(obj, locals, false);
      return;
    }

    if (node.type === 'pair') {
      const keyNode = node.childForFieldName('key');
      if (keyNode?.type === 'computed_property_name') {
        walkExpr(keyNode, locals, false);
      }
      walkExpr(node.childForFieldName('value'), locals, false);
      return;
    }

    if (node.type === 'shorthand_property_identifier') {
      const name = node.text;
      if (!locals.has(name) && !JS_GLOBAL_BUILTINS.has(name)) {
        rawRefs.push({ type: 'ident', name });
      }
      return;
    }

    if (node.type === 'identifier') {
      const name = node.text;
      if (!locals.has(name) && !JS_GLOBAL_BUILTINS.has(name)) {
        rawRefs.push({ type: 'ident', name });
      }
      return;
    }

    for (const child of node.namedChildren) {
      walkExpr(child, locals, false);
    }
  }

  const rootLocals = extendLocalsForScope(spanNode, new Set());
  // Walk default parameter initializers (`function f(x = DEFAULT_X)`)
  const paramsNode =
    spanNode.childForFieldName('parameters') ||
    spanNode.childForFieldName('value')?.childForFieldName?.('parameters');
  walkDefaultParamValues(paramsNode, rootLocals);

  if (bodyNode) {
    walkExpr(bodyNode, rootLocals, true);
  }
  return rawRefs;
}

export async function parseJavaScriptFile(posixRelPath, sourceText) {
  const parser = await getJsParser();
  const tree = parser.parse(sourceText);
  const root = tree.rootNode;

  const { importsMap, localImportBindings, exportedNames, envKeys } = collectImportsExportsAndEnv(root);

  const rawSymbols = [];
  const idCollisionCounts = new Map();

  function registerSymbol({
    name,
    scopeChain,
    kind,
    exported,
    spanNode,
    signature,
    value = null,
    docNode,
    bodyNode,
    enclosingClass = null,
  }) {
    const qualifiedName = scopeChain.length > 0 ? `${scopeChain.join('.')}.${name}` : name;
    const baseId = makeSymbolBaseId(posixRelPath, qualifiedName, kind);
    const count = (idCollisionCounts.get(baseId) || 0) + 1;
    idCollisionCounts.set(baseId, count);
    const id = count === 1 ? baseId : `${baseId}@${count}`;

    if (exported && scopeChain.length === 0) {
      exportedNames.add(name);
    }

    rawSymbols.push({
      id,
      file: `file:${posixRelPath}`,
      name,
      qualified_name: qualifiedName,
      kind,
      exported: Boolean(exported),
      lines: [spanNode.startPosition.row + 1, spanNode.endPosition.row + 1],
      hash: hashSymbolSpan(spanNode.text),
      signature,
      value,
      docstring: extractLeadingDocstring(docNode || spanNode),
      rawCalls: collectRawCallsInBody(bodyNode),
      rawRefs: collectRawRefsInSymbol(spanNode, bodyNode),
      enclosingClass,
    });
  }

  function walkScope(node, scopeChain, parentExported = false) {
    // 1. `export_statement`
    if (node.type === 'export_statement') {
      const isDefault = node.text.trimStart().startsWith('export default');
      const decl = node.childForFieldName('declaration') || node.childForFieldName('value');
      if (decl) {
        if (
          isDefault &&
          (decl.type === 'arrow_function' || decl.type === 'function_expression' || decl.type === 'function')
        ) {
          registerSymbol({
            name: 'default',
            scopeChain,
            kind: 'function',
            exported: true,
            spanNode: node,
            signature: buildDeclarationSignature(decl, 'export default'),
            docNode: node,
            bodyNode: decl.childForFieldName('body') || decl,
          });
          const body = decl.childForFieldName('body');
          if (body) walkScope(body, [...scopeChain, 'default'], false);
          return;
        }
        if (isDefault && decl.type === 'class') {
          registerSymbol({
            name: 'default',
            scopeChain,
            kind: 'class',
            exported: true,
            spanNode: node,
            signature: 'export default class',
            docNode: node,
            bodyNode: null,
          });
          const body = decl.childForFieldName('body');
          if (body) walkClassBody(body, [...scopeChain, 'default'], 'default');
          return;
        }
        walkScope(decl, scopeChain, true);
        return;
      }
    }

    // 2. Function declarations
    if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
      const name = node.childForFieldName('name')?.text || 'default';
      const isExported =
        parentExported || (scopeChain.length === 0 && exportedNames.has(name));
      registerSymbol({
        name,
        scopeChain,
        kind: 'function',
        exported: isExported,
        spanNode: node,
        signature: buildDeclarationSignature(node, isExported && parentExported ? 'export' : ''),
        docNode: node,
        bodyNode: node.childForFieldName('body'),
      });
      const body = node.childForFieldName('body');
      if (body) {
        for (const child of body.namedChildren) {
          walkScope(child, [...scopeChain, name], false);
        }
      }
      return;
    }

    // 3. Class declarations
    if (node.type === 'class_declaration') {
      const name = node.childForFieldName('name')?.text || 'default';
      const isExported =
        parentExported || (scopeChain.length === 0 && exportedNames.has(name));
      registerSymbol({
        name,
        scopeChain,
        kind: 'class',
        exported: isExported,
        spanNode: node,
        signature: buildDeclarationSignature(node, isExported && parentExported ? 'export' : ''),
        docNode: node,
        bodyNode: null,
      });
      const classBody = node.childForFieldName('body');
      if (classBody) {
        walkClassBody(classBody, [...scopeChain, name], name);
      }
      return;
    }

    // 4. Variable / Lexical declarations (`const`, `let`, `var`)
    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
      const declKeyword = node.children[0]?.text || 'const';
      for (const declarator of node.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const nameNode = declarator.childForFieldName('name');
        const valNode = declarator.childForFieldName('value');
        if (!nameNode || nameNode.type !== 'identifier') continue;

        // Skip `const x = require(...)` bindings — those are imports, not local symbols
        if (
          valNode?.type === 'call_expression' &&
          valNode.childForFieldName('function')?.text === 'require'
        ) {
          continue;
        }

        const name = nameNode.text;
        const isExported =
          parentExported || (scopeChain.length === 0 && exportedNames.has(name));

        if (valNode && FUNCTION_LIKE_NODES.has(valNode.type)) {
          const rhsSig = buildDeclarationSignature(valNode);
          const sigPrefix = `${isExported && parentExported ? 'export ' : ''}${declKeyword} ${name} =`;
          registerSymbol({
            name,
            scopeChain,
            kind: 'function',
            exported: isExported,
            spanNode: declarator,
            signature: cleanSignature(`${sigPrefix} ${rhsSig}`),
            docNode: node,
            bodyNode: valNode.childForFieldName('body') || valNode,
          });
          const fnBody = valNode.childForFieldName('body');
          if (fnBody) {
            for (const child of fnBody.namedChildren) {
              walkScope(child, [...scopeChain, name], false);
            }
          }
        } else if (valNode && valNode.type === 'class') {
          registerSymbol({
            name,
            scopeChain,
            kind: 'class',
            exported: isExported,
            spanNode: declarator,
            signature: cleanSignature(
              `${isExported && parentExported ? 'export ' : ''}${declKeyword} ${name} = class`
            ),
            docNode: node,
            bodyNode: null,
          });
          const classBody = valNode.childForFieldName('body');
          if (classBody) {
            walkClassBody(classBody, [...scopeChain, name], name);
          }
        } else if (scopeChain.length === 0) {
          // Top-level constants & module state variables (skip local loop/temp vars inside functions!)
          const kind = declKeyword === 'const' ? 'constant' : 'variable';
          const primVal = extractPrimitiveValue(valNode);
          const preview = valNode ? cleanSignature(valNode.text).slice(0, 80) : 'undefined';
          registerSymbol({
            name,
            scopeChain,
            kind,
            exported: isExported,
            spanNode: declarator,
            signature: cleanSignature(
              `${isExported && parentExported ? 'export ' : ''}${declKeyword} ${name} = ${preview}`
            ),
            value: primVal,
            docNode: node,
            bodyNode: valNode,
          });
        }
      }
      return;
    }

    // 5. CommonJS direct function/object export assignments (`exports.handler = ...`, `module.exports = ...`)
    if (node.type === 'assignment_expression' && scopeChain.length === 0) {
      const left = node.childForFieldName('left');
      const right = node.childForFieldName('right');
      if (left?.type === 'member_expression' && right) {
        const obj = left.childForFieldName('object');
        const prop = left.childForFieldName('property');
        let cjsName = null;
        if (obj?.text === 'exports' && prop?.text) {
          cjsName = prop.text;
        } else if (obj?.text === 'module' && prop?.text === 'exports') {
          cjsName = 'default';
        } else if (
          obj?.type === 'member_expression' &&
          obj.childForFieldName('object')?.text === 'module' &&
          obj.childForFieldName('property')?.text === 'exports' &&
          prop?.text
        ) {
          cjsName = prop.text;
        }

        if (cjsName && FUNCTION_LIKE_NODES.has(right.type)) {
          registerSymbol({
            name: cjsName,
            scopeChain: [],
            kind: 'function',
            exported: true,
            spanNode: node,
            signature: cleanSignature(`${left.text} = ${buildDeclarationSignature(right)}`),
            docNode: node.parent || node,
            bodyNode: right.childForFieldName('body') || right,
          });
          return;
        }
      }
    }

    for (const child of node.namedChildren) {
      walkScope(child, scopeChain, false);
    }
  }

  function walkClassBody(classBodyNode, classScopeChain, className) {
    for (const member of classBodyNode.namedChildren) {
      if (member.type === 'method_definition') {
        const nameNode = member.childForFieldName('name');
        const name = nameNode ? nameNode.text : 'anonymous';
        const kind = name === 'constructor' ? 'constructor' : 'method';
        registerSymbol({
          name,
          scopeChain: classScopeChain,
          kind,
          exported: exportedNames.has(className),
          spanNode: member,
          signature: buildDeclarationSignature(member),
          docNode: member,
          bodyNode: member.childForFieldName('body'),
          enclosingClass: classScopeChain.join('.'),
        });
        const methodBody = member.childForFieldName('body');
        if (methodBody) {
          for (const child of methodBody.namedChildren) {
            walkScope(child, [...classScopeChain, name], false);
          }
        }
      } else if (member.type === 'field_definition') {
        const propNode = member.childForFieldName('property');
        const valNode = member.childForFieldName('value');
        if (propNode && valNode && FUNCTION_LIKE_NODES.has(valNode.type)) {
          const name = propNode.text;
          registerSymbol({
            name,
            scopeChain: classScopeChain,
            kind: 'method',
            exported: exportedNames.has(className),
            spanNode: member,
            signature: cleanSignature(`${name} = ${buildDeclarationSignature(valNode)}`),
            docNode: member,
            bodyNode: valNode.childForFieldName('body') || valNode,
            enclosingClass: classScopeChain.join('.'),
          });
        }
      }
    }
  }

  walkScope(root, [], false);

  const imports = [...importsMap.entries()].map(([source, specSet]) => ({
    source,
    specifiers: uniqueSorted([...specSet]),
  }));

  return {
    imports,
    exports: uniqueSorted([...exportedNames]),
    env_keys: envKeys,
    rawSymbols,
    localImportBindings,
  };
}
