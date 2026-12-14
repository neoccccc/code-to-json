import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser } from 'web-tree-sitter';
import { hashSymbolSpan, makeSymbolBaseId, uniqueSorted } from './canonical.mjs';

const require = createRequire(import.meta.url);

let initPromise = null;
const parserCache = new Map(); // 'javascript' | 'typescript' | 'tsx' -> Parser

const GRAMMAR_WASM_BY_DIALECT = {
  javascript: 'tree-sitter-wasms/out/tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-wasms/out/tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-wasms/out/tree-sitter-tsx.wasm',
};

export function getAstDialectForPath(posixRelPath) {
  const lower = posixRelPath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.mts') ||
    lower.endsWith('.cts')
  ) {
    return 'typescript';
  }
  const ext = path.posix.extname(lower);
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.jsx') {
    return 'javascript';
  }
  return null;
}

export async function getParserForDialect(dialect = 'javascript') {
  if (!initPromise) {
    initPromise = Parser.init();
  }
  await initPromise;

  if (!parserCache.has(dialect)) {
    const wasmSpec = GRAMMAR_WASM_BY_DIALECT[dialect];
    if (!wasmSpec) {
      throw new Error(`Unsupported AST dialect '${dialect}'`);
    }
    const wasmPath = require.resolve(wasmSpec);
    const lang = await Language.load(wasmPath);
    const parser = new Parser();
    parser.setLanguage(lang);
    parserCache.set(dialect, parser);
  }
  return parserCache.get(dialect);
}

const FUNCTION_LIKE_NODES = new Set([
  'arrow_function',
  'function_expression',
  'function',
  'generator_function',
]);

const CLASS_DECL_NODES = new Set([
  'class_declaration',
  'abstract_class_declaration',
]);

const CLASS_FIELD_NODES = new Set([
  'field_definition',
  'public_field_definition',
]);

const JS_TS_GLOBAL_BUILTINS = new Set([
  'undefined',
  'NaN',
  'Infinity',
  'globalThis',
  'process',
  'console',
  'Buffer',
  'Object',
  'Array',
  'ReadonlyArray',
  'Record',
  'Partial',
  'Required',
  'Readonly',
  'Pick',
  'Omit',
  'Exclude',
  'Extract',
  'NonNullable',
  'ReturnType',
  'Parameters',
  'InstanceType',
  'Awaited',
  'Promise',
  'PromiseLike',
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
  'ReadonlyMap',
  'Set',
  'ReadonlySet',
  'WeakMap',
  'WeakSet',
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

function stripQuotes(raw) {
  if (!raw || raw.length < 2) return raw;
  const first = raw[0];
  const last = raw[raw.length - 1];
  if (
    (first === "'" && last === "'") ||
    (first === '"' && last === '"') ||
    (first === '`' && last === '`')
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function extractPrimitiveValue(node) {
  if (!node) return null;
  // Unwrap TS `as const` / `satisfies` expressions (`3000 as const`)
  if (node.type === 'as_expression' || node.type === 'satisfies_expression') {
    return extractPrimitiveValue(node.namedChildren[0]);
  }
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
  let raw = body
    ? declNode.text.slice(0, Math.max(0, body.startIndex - declNode.startIndex))
    : declNode.text;
  raw = cleanSignature(raw).replace(/\{$/, '').replace(/;$/, '').trim();
  const full = prefix ? `${prefix} ${raw}`.trim() : raw;
  return full.length > 260 ? `${full.slice(0, 257)}...` : full;
}

function extractLeadingDocstring(targetNode) {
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

  // Walk past decorators (`@Injectable()`) to find JSDoc above decorated classes/methods
  while (prev && (prev.type === 'comment' || prev.type === 'decorator')) {
    if (prev.type === 'decorator') {
      expectedMaxEndRow = prev.startPosition.row;
      prev = prev.previousSibling;
      continue;
    }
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

function collectEnvKeysFromNode(node, envKeys) {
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
    let rhs = node.childForFieldName('value');
    if (rhs?.type === 'non_null_expression' || rhs?.type === 'as_expression') {
      rhs = rhs.namedChildren[0];
    }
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
    // 1. ESM / TS import_statement (including `import type { X } from '...'`)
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
        (firstArg.type === 'string' ||
          (firstArg.type === 'template_string' && !firstArg.text.includes('${')))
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

    // 3. Export statements (`export { a, b as c } [from './x']`, `export * from './x'`)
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
        addImport(reexportSource, reexportSpecs.length > 0 ? reexportSpecs : ['*']);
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
    collectEnvKeysFromNode(node, envKeys);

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
    CLASS_DECL_NODES.has(node.type) ||
    node.type === 'method_definition' ||
    node.type === 'abstract_method_signature' ||
    node.type === 'interface_declaration' ||
    node.type === 'type_alias_declaration' ||
    node.type === 'enum_declaration' ||
    node.type === 'internal_module' ||
    node.type === 'module'
  ) {
    return true;
  }
  if (CLASS_FIELD_NODES.has(node.type)) {
    return true;
  }
  if (FUNCTION_LIKE_NODES.has(node.type) || node.type === 'class') {
    const p = node.parent;
    if (p?.type === 'variable_declarator' && p.childForFieldName('name')?.type === 'identifier') {
      return true;
    }
    if (CLASS_FIELD_NODES.has(p?.type)) {
      return true;
    }
    if (p?.type === 'pair') {
      return true;
    }
  }
  return false;
}

function collectPatternBindings(patternNode, targetSet) {
  if (!patternNode) return;
  if (
    patternNode.type === 'identifier' ||
    patternNode.type === 'shorthand_property_identifier_pattern'
  ) {
    targetSet.add(patternNode.text);
    return;
  }
  if (
    patternNode.type === 'required_parameter' ||
    patternNode.type === 'optional_parameter'
  ) {
    collectPatternBindings(patternNode.childForFieldName('pattern'), targetSet);
    return;
  }
  if (
    patternNode.type === 'assignment_pattern' ||
    patternNode.type === 'object_assignment_pattern'
  ) {
    collectPatternBindings(patternNode.childForFieldName('left'), targetSet);
    return;
  }
  if (patternNode.type === 'pair_pattern') {
    collectPatternBindings(patternNode.childForFieldName('value'), targetSet);
    return;
  }
  if (
    patternNode.type === 'rest_pattern' ||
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

const BRANCH_NODE_TYPES = new Set([
  'if_statement',
  'switch_case',
  'conditional_expression',
  'ternary_expression',
  'catch_clause',
]);

function cleanTypeAnnotation(typeNode) {
  if (!typeNode) return null;
  const cleaned = cleanSignature(typeNode.text).replace(/^:\s*/, '').trim();
  return cleaned || null;
}

function pushExtractedParam(out, seenNames, param) {
  if (!param.name || seenNames.has(param.name)) return;
  seenNames.add(param.name);
  out.push({
    name: param.name,
    type: param.type ?? null,
    default: param.default ?? null,
    optional: Boolean(param.optional),
    rest: Boolean(param.rest),
  });
}

function extractParamsFromPattern(node, inherited, out, seenNames, fallbackIdx) {
  if (!node || node.type === 'comment') return;

  if (node.type === 'required_parameter' || node.type === 'optional_parameter') {
    const pattern = node.childForFieldName('pattern');
    const type = cleanTypeAnnotation(node.childForFieldName('type'));
    const defaultNode = node.childForFieldName('value');
    const defaultStr = defaultNode ? cleanSignature(defaultNode.text) : null;
    const optional = node.type === 'optional_parameter' || defaultStr !== null;
    const rest = pattern?.type === 'rest_pattern';
    extractParamsFromPattern(
      pattern,
      { type, default: defaultStr, optional, rest },
      out,
      seenNames,
      fallbackIdx
    );
    return;
  }

  if (node.type === 'assignment_pattern' || node.type === 'object_assignment_pattern') {
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    const defaultStr = right ? cleanSignature(right.text) : inherited.default;
    extractParamsFromPattern(
      left,
      { ...inherited, default: defaultStr, optional: true },
      out,
      seenNames,
      fallbackIdx
    );
    return;
  }

  if (node.type === 'rest_pattern') {
    const inner = node.namedChildren.find((c) => c.type !== 'comment');
    if (inner) {
      extractParamsFromPattern(
        inner,
        { ...inherited, rest: true },
        out,
        seenNames,
        fallbackIdx
      );
    } else {
      pushExtractedParam(out, seenNames, {
        name: `param_${fallbackIdx}`,
        ...inherited,
        rest: true,
      });
    }
    return;
  }

  if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') {
    pushExtractedParam(out, seenNames, {
      name: node.text,
      ...inherited,
    });
    return;
  }

  if (node.type === 'object_pattern') {
    const beforeCount = out.length;
    for (const child of node.namedChildren) {
      if (child.type === 'comment') continue;
      if (child.type === 'pair_pattern') {
        const keyNode = child.childForFieldName('key');
        const valNode = child.childForFieldName('value');
        const isSimpleKey =
          keyNode &&
          (keyNode.type === 'property_identifier' ||
            keyNode.type === 'string' ||
            keyNode.type === 'number');
        const keyName = isSimpleKey ? stripQuotes(keyNode.text) : null;

        let innerVal = valNode;
        let pairDefault = null;
        let pairOptional = inherited.optional;
        if (valNode?.type === 'assignment_pattern') {
          innerVal = valNode.childForFieldName('left');
          const rightNode = valNode.childForFieldName('right');
          if (rightNode) {
            pairDefault = cleanSignature(rightNode.text);
            pairOptional = true;
          }
        }

        if (innerVal && (innerVal.type === 'object_pattern' || innerVal.type === 'array_pattern')) {
          const beforePair = out.length;
          extractParamsFromPattern(
            innerVal,
            { type: null, default: pairDefault, optional: pairOptional, rest: false },
            out,
            seenNames,
            fallbackIdx
          );
          if (out.length === beforePair && keyName) {
            pushExtractedParam(out, seenNames, {
              name: keyName,
              type: null,
              default: pairDefault,
              optional: pairOptional,
              rest: false,
            });
          }
        } else if (keyName) {
          pushExtractedParam(out, seenNames, {
            name: keyName,
            type: null,
            default: pairDefault,
            optional: pairOptional,
            rest: false,
          });
        } else if (valNode) {
          extractParamsFromPattern(
            valNode,
            { type: null, default: null, optional: inherited.optional, rest: false },
            out,
            seenNames,
            fallbackIdx
          );
        }
      } else {
        extractParamsFromPattern(
          child,
          { type: null, default: null, optional: inherited.optional, rest: false },
          out,
          seenNames,
          fallbackIdx
        );
      }
    }
    if (out.length === beforeCount) {
      pushExtractedParam(out, seenNames, {
        name: `param_${fallbackIdx}`,
        ...inherited,
      });
    }
    return;
  }

  if (node.type === 'array_pattern') {
    const beforeCount = out.length;
    for (const child of node.namedChildren) {
      if (child.type === 'comment') continue;
      extractParamsFromPattern(
        child,
        { type: null, default: null, optional: inherited.optional, rest: false },
        out,
        seenNames,
        fallbackIdx
      );
    }
    if (out.length === beforeCount) {
      pushExtractedParam(out, seenNames, {
        name: `param_${fallbackIdx}`,
        ...inherited,
      });
    }
  }
}

function extractParamsFromFnNode(fnNode) {
  if (!fnNode) return [];
  const paramsNode = fnNode.childForFieldName?.('parameters');
  const singleParam = fnNode.childForFieldName?.('parameter');
  const rawParams = paramsNode
    ? paramsNode.namedChildren.filter((c) => c.type !== 'comment')
    : singleParam
      ? [singleParam]
      : [];
  if (rawParams.length === 0) return [];

  const out = [];
  const seenNames = new Set();
  rawParams.forEach((paramNode, idx) => {
    extractParamsFromPattern(
      paramNode,
      { type: null, default: null, optional: false, rest: false },
      out,
      seenNames,
      idx
    );
  });
  return out;
}

function extractReturnType(fnNode) {
  return cleanTypeAnnotation(fnNode?.childForFieldName?.('return_type'));
}

function isAsyncFnNode(fnNode) {
  return Boolean(fnNode?.children?.some((c) => !c.isNamed && c.text === 'async'));
}

function isGeneratorFnNode(fnNode) {
  if (!fnNode) return false;
  return (
    fnNode.type === 'generator_function_declaration' ||
    fnNode.type === 'generator_function' ||
    Boolean(fnNode.children?.some((c) => !c.isNamed && c.text === '*'))
  );
}

function collectBodyMetrics(bodyNode) {
  if (!bodyNode) {
    return { throws: [], env_keys: [], branches: 0 };
  }
  const throwsSet = new Set();
  const envKeysSet = new Set();
  let branches = 0;

  function walk(node, isRoot) {
    if (!isRoot && isSeparateSymbolBoundary(node)) {
      return;
    }

    if (node.type === 'throw_statement') {
      const expr = node.namedChildren[0];
      const cleaned = cleanSignature(expr?.text || 'throw').slice(0, 120);
      if (cleaned) throwsSet.add(cleaned);
    }

    collectEnvKeysFromNode(node, envKeysSet);

    if (BRANCH_NODE_TYPES.has(node.type)) {
      branches += 1;
    }

    for (const child of node.namedChildren) {
      walk(child, false);
    }
  }

  walk(bodyNode, true);
  return {
    throws: uniqueSorted([...throwsSet]),
    env_keys: uniqueSorted([...envKeysSet]),
    branches,
  };
}

/**
 * Extracts AST symbol & type references (constants, variables, functions passed as values,
 * TypeScript `type_identifier` annotations, `extends`/`implements` clauses, default parameter values)
 * while respecting local variable and generic type-parameter shadowing.
 */
function collectRawRefsInSymbol(spanNode, bodyNode, fnNode = null) {
  const rawRefs = [];

  function collectTypeParams(node, set) {
    const tp = node?.childForFieldName?.('type_parameters');
    if (!tp) return;
    for (const param of tp.namedChildren) {
      const nm = param.childForFieldName('name')?.text;
      if (nm) set.add(nm);
    }
  }

  // For classes, scan `class_heritage` (`extends BaseStack implements IRunnable`) + decorators
  if (CLASS_DECL_NODES.has(spanNode.type) || spanNode.type === 'class') {
    const typeParams = new Set();
    collectTypeParams(spanNode, typeParams);
    for (const child of spanNode.namedChildren) {
      if (child.type === 'class_heritage' || child.type === 'decorator') {
        walkExpr(child, typeParams, true);
      }
    }
    return rawRefs;
  }

  function extendLocalsForScope(scopeNode, parentLocals, ownFnNodeHint = null) {
    const locals = new Set(parentLocals);
    collectTypeParams(scopeNode, locals);

    const unwrappedVal =
      ownFnNodeHint && ownFnNodeHint.id !== scopeNode.id
        ? ownFnNodeHint
        : scopeNode.childForFieldName?.('value') ||
          scopeNode.childForFieldName?.('right') ||
          scopeNode.childForFieldName?.('declaration');
    const ownFnNode =
      unwrappedVal && FUNCTION_LIKE_NODES.has(unwrappedVal.type)
        ? unwrappedVal
        : FUNCTION_LIKE_NODES.has(scopeNode.type)
          ? scopeNode
          : null;
    const ownFnId = ownFnNode?.id ?? null;

    if (
      scopeNode.type === 'variable_declarator' ||
      CLASS_FIELD_NODES.has(scopeNode.type) ||
      scopeNode.type === 'pair' ||
      scopeNode.type === 'assignment_expression' ||
      scopeNode.type === 'export_statement'
    ) {
      if (scopeNode.type === 'variable_declarator') {
        collectPatternBindings(scopeNode.childForFieldName('name'), locals);
      }
      if (ownFnNode) {
        collectTypeParams(ownFnNode, locals);
        collectPatternBindings(ownFnNode.childForFieldName('parameters'), locals);
        collectPatternBindings(ownFnNode.childForFieldName('parameter'), locals);
      }
    } else {
      collectPatternBindings(scopeNode.childForFieldName('parameters'), locals);
      collectPatternBindings(scopeNode.childForFieldName('parameter'), locals);
    }

    function scanBlockDecls(n, isRoot) {
      if (!isRoot && n.id !== ownFnId && isSeparateSymbolBoundary(n)) return;
      if (n.type === 'variable_declarator') {
        collectPatternBindings(n.childForFieldName('name'), locals);
      } else if (n.type === 'catch_clause') {
        collectPatternBindings(n.childForFieldName('parameter'), locals);
      }
      for (const c of n.namedChildren) {
        if (FUNCTION_LIKE_NODES.has(c.type) && c.id !== ownFnId && !isSeparateSymbolBoundary(c)) continue;
        scanBlockDecls(c, false);
      }
    }
    scanBlockDecls(scopeNode, true);
    return locals;
  }

  function walkSignatureTypesAndDefaults(sigNode, locals) {
    if (!sigNode) return;
    const params = sigNode.childForFieldName('parameters');
    if (params) {
      for (const param of params.namedChildren) {
        // Type annotation on parameter (`e: OrderInput`)
        const typeAnn = param.childForFieldName('type');
        if (typeAnn) walkExpr(typeAnn, locals, false);
        // Default value on parameter (`max = DEFAULT_MAX`)
        if (param.type === 'required_parameter' || param.type === 'optional_parameter') {
          const val = param.childForFieldName('value');
          if (val) walkExpr(val, locals, false);
        } else if (param.type === 'assignment_pattern' || param.type === 'object_assignment_pattern') {
          walkExpr(param.childForFieldName('right'), locals, false);
        }
      }
    }
    const retType = sigNode.childForFieldName('return_type');
    if (retType) walkExpr(retType, locals, false);
  }

  function walkExpr(node, locals, isRoot) {
    if (!node) return;
    if (!isRoot && isSeparateSymbolBoundary(node)) {
      return;
    }

    if (!isRoot && FUNCTION_LIKE_NODES.has(node.type)) {
      const innerLocals = extendLocalsForScope(node, locals);
      walkSignatureTypesAndDefaults(node, locals);
      walkExpr(node.childForFieldName('body'), innerLocals, false);
      return;
    }

    if (node.type === 'variable_declarator') {
      const typeAnn = node.childForFieldName('type');
      if (typeAnn) walkExpr(typeAnn, locals, false);
      walkExpr(node.childForFieldName('value'), locals, false);
      return;
    }

    if (node.type === 'member_expression' || node.type === 'nested_type_identifier') {
      const obj = node.childForFieldName('object') || node.namedChildren[0];
      const prop = node.childForFieldName('property') || node.namedChildren[1];
      if (obj?.type === 'this' && prop?.text) {
        rawRefs.push({ type: 'this_member', name: prop.text });
        return;
      }
      if (
        (obj?.type === 'identifier' || obj?.type === 'type_identifier') &&
        prop?.text &&
        !locals.has(obj.text) &&
        !JS_TS_GLOBAL_BUILTINS.has(obj.text)
      ) {
        rawRefs.push({ type: 'member', object: obj.text, property: prop.text });
        rawRefs.push({ type: 'ident', name: obj.text });
        return;
      }
      walkExpr(obj, locals, false);
      return;
    }

    if (node.type === 'pair' || node.type === 'property_signature') {
      const keyNode = node.childForFieldName('key') || node.childForFieldName('name');
      if (keyNode?.type === 'computed_property_name') {
        walkExpr(keyNode, locals, false);
      }
      walkExpr(node.childForFieldName('value') || node.childForFieldName('type'), locals, false);
      return;
    }

    if (
      node.type === 'identifier' ||
      node.type === 'type_identifier' ||
      node.type === 'shorthand_property_identifier'
    ) {
      const name = node.text;
      if (!locals.has(name) && !JS_TS_GLOBAL_BUILTINS.has(name)) {
        rawRefs.push({ type: 'ident', name });
      }
      return;
    }

    for (const child of node.namedChildren) {
      walkExpr(child, locals, false);
    }
  }

  const rootLocals = extendLocalsForScope(spanNode, new Set(), fnNode);
  // Capture self name for interfaces/type aliases so recursive types don't self-ref
  const ownName = spanNode.childForFieldName('name')?.text;
  if (ownName) rootLocals.add(ownName);

  const innerFnCandidate =
    fnNode ||
    spanNode.childForFieldName?.('value') ||
    spanNode.childForFieldName?.('right') ||
    spanNode.childForFieldName?.('declaration');
  const fnSigNode =
    innerFnCandidate && FUNCTION_LIKE_NODES.has(innerFnCandidate.type)
      ? innerFnCandidate
      : spanNode;
  walkSignatureTypesAndDefaults(fnSigNode, rootLocals);

  if (bodyNode) {
    walkExpr(bodyNode, rootLocals, true);
  }
  return rawRefs;
}

export async function parseCodeFile(posixRelPath, sourceText) {
  const dialect = getAstDialectForPath(posixRelPath);
  if (!dialect) return null;

  const parser = await getParserForDialect(dialect);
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
    fnNode = null,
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

    const isCallable =
      Boolean(fnNode) || kind === 'function' || kind === 'method' || kind === 'constructor';
    const isValueBearing = kind === 'constant' || kind === 'variable' || kind === 'property';
    const bodyMetrics =
      isCallable || isValueBearing
        ? collectBodyMetrics(bodyNode)
        : { throws: [], env_keys: [], branches: 0 };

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
      params: isCallable ? extractParamsFromFnNode(fnNode) : [],
      return_type: isCallable ? extractReturnType(fnNode) : null,
      async: isCallable ? isAsyncFnNode(fnNode) : false,
      generator: isCallable ? isGeneratorFnNode(fnNode) : false,
      value,
      docstring: extractLeadingDocstring(docNode || spanNode),
      rawCalls: collectRawCallsInBody(bodyNode),
      rawRefs: collectRawRefsInSymbol(spanNode, bodyNode, fnNode),
      throws: isCallable ? bodyMetrics.throws : [],
      env_keys: bodyMetrics.env_keys,
      branches: isCallable ? bodyMetrics.branches : 0,
      enclosingClass,
    });
  }

  function walkObjectLiteralMembers(objNode, objScopeChain, isParentExported) {
    for (const member of objNode.namedChildren) {
      if (member.type === 'method_definition') {
        const mName = member.childForFieldName('name')?.text;
        if (!mName) continue;
        registerSymbol({
          name: mName,
          scopeChain: objScopeChain,
          kind: 'method',
          exported: isParentExported,
          spanNode: member,
          signature: buildDeclarationSignature(member),
          docNode: member,
          bodyNode: member.childForFieldName('body'),
          fnNode: member,
        });
        const mBody = member.childForFieldName('body');
        if (mBody) {
          for (const child of mBody.namedChildren) {
            walkScope(child, [...objScopeChain, mName], false);
          }
        }
      } else if (member.type === 'pair') {
        const keyNode = member.childForFieldName('key');
        const valNode = member.childForFieldName('value');
        const propName = keyNode ? stripQuotes(keyNode.text) : null;
        if (!propName || !valNode) continue;
        if (FUNCTION_LIKE_NODES.has(valNode.type)) {
          registerSymbol({
            name: propName,
            scopeChain: objScopeChain,
            kind: 'method',
            exported: isParentExported,
            spanNode: member,
            signature: cleanSignature(`${propName}: ${buildDeclarationSignature(valNode)}`),
            docNode: member,
            bodyNode: valNode.childForFieldName('body') || valNode,
            fnNode: valNode,
          });
          const fnBody = valNode.childForFieldName('body');
          if (fnBody) {
            for (const child of fnBody.namedChildren) {
              walkScope(child, [...objScopeChain, propName], false);
            }
          }
        }
      }
    }
  }

  function walkClassBody(classBodyNode, classScopeChain, isClassExported) {
    const classQualName = classScopeChain.join('.');
    for (const member of classBodyNode.namedChildren) {
      if (member.type === 'method_definition' || member.type === 'abstract_method_signature') {
        const nameNode = member.childForFieldName('name');
        const name = nameNode ? nameNode.text : 'anonymous';
        const hasPrivateMod = member.children.some(
          (c) => c.type === 'accessibility_modifier' && c.text === 'private'
        );
        const isPrivate = hasPrivateMod || name.startsWith('#');
        const kind = name === 'constructor' ? 'constructor' : 'method';
        registerSymbol({
          name,
          scopeChain: classScopeChain,
          kind,
          exported: isClassExported && !isPrivate,
          spanNode: member,
          signature: buildDeclarationSignature(member),
          docNode: member,
          bodyNode: member.childForFieldName('body'),
          fnNode: member,
          enclosingClass: classQualName,
        });
        const methodBody = member.childForFieldName('body');
        if (methodBody) {
          for (const child of methodBody.namedChildren) {
            walkScope(child, [...classScopeChain, name], false);
          }
        }
      } else if (CLASS_FIELD_NODES.has(member.type)) {
        const propNode = member.childForFieldName('name') || member.childForFieldName('property');
        const valNode = member.childForFieldName('value');
        if (!propNode) continue;
        const name = propNode.text;
        const hasPrivateMod = member.children.some(
          (c) => c.type === 'accessibility_modifier' && c.text === 'private'
        );
        const isPrivate = hasPrivateMod || name.startsWith('#');

        if (valNode && FUNCTION_LIKE_NODES.has(valNode.type)) {
          registerSymbol({
            name,
            scopeChain: classScopeChain,
            kind: 'method',
            exported: isClassExported && !isPrivate,
            spanNode: member,
            signature: cleanSignature(`${name} = ${buildDeclarationSignature(valNode)}`),
            docNode: member,
            bodyNode: valNode.childForFieldName('body') || valNode,
            fnNode: valNode,
            enclosingClass: classQualName,
          });
          const fnBody = valNode.childForFieldName('body');
          if (fnBody) {
            for (const child of fnBody.namedChildren) {
              walkScope(child, [...classScopeChain, name], false);
            }
          }
        } else {
          registerSymbol({
            name,
            scopeChain: classScopeChain,
            kind: 'property',
            exported: isClassExported && !isPrivate,
            spanNode: member,
            signature: cleanSignature(member.text.replace(/;$/, '')).slice(0, 240),
            value: extractPrimitiveValue(valNode),
            docNode: member,
            bodyNode: valNode || member.childForFieldName('type'),
            enclosingClass: classQualName,
          });
        }
      }
    }
  }

  function walkScope(node, scopeChain, parentExported = false) {
    // 1. `export_statement`
    if (node.type === 'export_statement') {
      const isDefault = node.text.trimStart().startsWith('export default');
      const decl = node.childForFieldName('declaration') || node.childForFieldName('value');
      if (decl) {
        if (isDefault && FUNCTION_LIKE_NODES.has(decl.type)) {
          registerSymbol({
            name: 'default',
            scopeChain,
            kind: 'function',
            exported: true,
            spanNode: node,
            signature: buildDeclarationSignature(decl, 'export default'),
            docNode: node,
            bodyNode: decl.childForFieldName('body') || decl,
            fnNode: decl,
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
          if (body) walkClassBody(body, [...scopeChain, 'default'], true);
          return;
        }
        if (isDefault && decl.type === 'object') {
          registerSymbol({
            name: 'default',
            scopeChain,
            kind: 'constant',
            exported: true,
            spanNode: node,
            signature: 'export default { ... }',
            docNode: node,
            bodyNode: decl,
          });
          walkObjectLiteralMembers(decl, [...scopeChain, 'default'], true);
          return;
        }
        walkScope(decl, scopeChain, true);
        return;
      }
    }

    // 2. TypeScript Interfaces, Type Aliases, Enums, Namespaces
    if (node.type === 'interface_declaration') {
      const name = node.childForFieldName('name')?.text;
      if (name) {
        const isExported = parentExported || (scopeChain.length === 0 && exportedNames.has(name));
        registerSymbol({
          name,
          scopeChain,
          kind: 'interface',
          exported: isExported,
          spanNode: node,
          signature: buildDeclarationSignature(node, isExported && parentExported ? 'export' : ''),
          docNode: node,
          bodyNode: node,
        });
      }
      return;
    }

    if (node.type === 'type_alias_declaration') {
      const name = node.childForFieldName('name')?.text;
      if (name) {
        const isExported = parentExported || (scopeChain.length === 0 && exportedNames.has(name));
        registerSymbol({
          name,
          scopeChain,
          kind: 'type',
          exported: isExported,
          spanNode: node,
          signature: cleanSignature(
            `${isExported && parentExported ? 'export ' : ''}${node.text.replace(/;$/, '')}`
          ).slice(0, 260),
          docNode: node,
          bodyNode: node.childForFieldName('value') || node,
        });
      }
      return;
    }

    if (node.type === 'enum_declaration') {
      const name = node.childForFieldName('name')?.text;
      if (name) {
        const isExported = parentExported || (scopeChain.length === 0 && exportedNames.has(name));
        registerSymbol({
          name,
          scopeChain,
          kind: 'enum',
          exported: isExported,
          spanNode: node,
          signature: buildDeclarationSignature(node, isExported && parentExported ? 'export' : ''),
          docNode: node,
          bodyNode: node.childForFieldName('body'),
        });
      }
      return;
    }

    if (node.type === 'internal_module' || node.type === 'module') {
      const name = node.childForFieldName('name')?.text;
      if (name) {
        const isExported = parentExported || (scopeChain.length === 0 && exportedNames.has(name));
        registerSymbol({
          name,
          scopeChain,
          kind: 'namespace',
          exported: isExported,
          spanNode: node,
          signature: buildDeclarationSignature(node, isExported && parentExported ? 'export' : ''),
          docNode: node,
          bodyNode: null,
        });
        const nsBody = node.childForFieldName('body');
        if (nsBody) {
          for (const child of nsBody.namedChildren) {
            walkScope(child, [...scopeChain, name], false);
          }
        }
      }
      return;
    }

    // 3. Function declarations (including ambient `.d.ts` `function_signature`)
    if (
      node.type === 'function_declaration' ||
      node.type === 'generator_function_declaration' ||
      (node.type === 'function_signature' && posixRelPath.endsWith('.d.ts'))
    ) {
      const name = node.childForFieldName('name')?.text || 'default';
      const isExported = parentExported || (scopeChain.length === 0 && exportedNames.has(name));
      registerSymbol({
        name,
        scopeChain,
        kind: 'function',
        exported: isExported,
        spanNode: node,
        signature: buildDeclarationSignature(node, isExported && parentExported ? 'export' : ''),
        docNode: node,
        bodyNode: node.childForFieldName('body'),
        fnNode: node,
      });
      const body = node.childForFieldName('body');
      if (body) {
        for (const child of body.namedChildren) {
          walkScope(child, [...scopeChain, name], false);
        }
      }
      return;
    }

    // 4. Class & Abstract Class declarations
    if (CLASS_DECL_NODES.has(node.type)) {
      const name = node.childForFieldName('name')?.text || 'default';
      const isExported = parentExported || (scopeChain.length === 0 && exportedNames.has(name));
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
        walkClassBody(classBody, [...scopeChain, name], isExported);
      }
      return;
    }

    // 5. Variable / Lexical declarations (`const`, `let`, `var` — including nested helper arrow functions & object helper maps!)
    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
      const declKeyword = node.children.find((c) => !c.isNamed)?.text || 'const';
      for (const declarator of node.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const nameNode = declarator.childForFieldName('name');
        let valNode = declarator.childForFieldName('value');
        if (!nameNode || nameNode.type !== 'identifier') continue;

        if (
          valNode &&
          (valNode.type === 'as_expression' || valNode.type === 'satisfies_expression')
        ) {
          valNode = valNode.namedChildren[0] || valNode;
        }

        if (
          valNode?.type === 'call_expression' &&
          valNode.childForFieldName('function')?.text === 'require'
        ) {
          continue;
        }

        const name = nameNode.text;
        const isExported = parentExported || (scopeChain.length === 0 && exportedNames.has(name));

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
            fnNode: valNode,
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
            walkClassBody(classBody, [...scopeChain, name], isExported);
          }
        } else if (valNode && valNode.type === 'object') {
          if (scopeChain.length === 0) {
            const kind = declKeyword === 'const' ? 'constant' : 'variable';
            registerSymbol({
              name,
              scopeChain,
              kind,
              exported: isExported,
              spanNode: declarator,
              signature: cleanSignature(
                `${isExported && parentExported ? 'export ' : ''}${declKeyword} ${name} = { ... }`
              ),
              docNode: node,
              bodyNode: valNode,
            });
          }
          walkObjectLiteralMembers(valNode, [...scopeChain, name], isExported);
        } else if (scopeChain.length === 0) {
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

    // 6. CommonJS direct function, class, object, and constant/variable export assignments (`exports.handler = ...`, `module.exports = ...`)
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
            fnNode: right,
          });
          const fnBody = right.childForFieldName('body');
          if (fnBody) {
            for (const child of fnBody.namedChildren) {
              walkScope(child, [cjsName], false);
            }
          }
          return;
        }
        if (cjsName && (right.type === 'class' || CLASS_DECL_NODES.has(right.type))) {
          registerSymbol({
            name: cjsName,
            scopeChain: [],
            kind: 'class',
            exported: true,
            spanNode: node,
            signature: cleanSignature(`${left.text} = ${buildDeclarationSignature(right)}`),
            docNode: node.parent || node,
            bodyNode: null,
          });
          const classBody = right.childForFieldName('body');
          if (classBody) {
            walkClassBody(classBody, [cjsName], true);
          }
          return;
        }
        if (cjsName === 'default' && right.type === 'object') {
          walkObjectLiteralMembers(right, [], true);
          return;
        }
        if (cjsName && right.type === 'object') {
          registerSymbol({
            name: cjsName,
            scopeChain: [],
            kind: 'constant',
            exported: true,
            spanNode: node,
            signature: cleanSignature(`${left.text} = { ... }`),
            docNode: node.parent || node,
            bodyNode: right,
          });
          walkObjectLiteralMembers(right, [cjsName], true);
          return;
        }
        if (cjsName) {
          const isDirectModuleExportIdent = cjsName === 'default' && right.type === 'identifier';
          const isSameNameAlias = right.type === 'identifier' && right.text === cjsName;
          if (!isDirectModuleExportIdent && !isSameNameAlias) {
            const primVal = extractPrimitiveValue(right);
            const kind =
              primVal !== null || /^[A-Z][A-Z0-9_]*$/.test(cjsName) ? 'constant' : 'variable';
            const preview = cleanSignature(right.text).slice(0, 80);
            registerSymbol({
              name: cjsName,
              scopeChain: [],
              kind,
              exported: true,
              spanNode: node,
              signature: cleanSignature(`${left.text} = ${preview}`),
              value: primVal,
              docNode: node.parent || node,
              bodyNode: right,
            });
          }
          return;
        }
      }
    }

    for (const child of node.namedChildren) {
      walkScope(child, scopeChain, false);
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

export const parseJavaScriptFile = parseCodeFile;
