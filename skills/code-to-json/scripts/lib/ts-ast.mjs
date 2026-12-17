import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser } from 'web-tree-sitter';
import {
  hashSymbolSpan,
  makeFileId,
  makeSymbolBaseId,
  uniqueSorted,
} from './canonical.mjs';

const require = createRequire(import.meta.url);

let initPromise = null;
const parserCache = new Map(); // 'typescript' | 'tsx' -> Parser

const GRAMMAR_WASM_BY_DIALECT = {
  typescript: 'tree-sitter-wasms/out/tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-wasms/out/tree-sitter-tsx.wasm',
};

const DECLARATION_FILE_REGEX = /\.d\.[cm]?ts$/i;
const EXPORT_TYPE_STAR_HINT = /export\s+type\s*\*/;
const EXPORT_TYPE_STAR = /(^|[;{}]|\*\/)([ \t]*export\s+)type(?=\s*\*\s*(?:from|as)\b)/gm;
const VARIANCE_HINT = /[<,]\s*(?:const\s+)?(?:in|out)\s+[A-Za-z_$]/;
const VARIANCE_HEAD =
  /(?:^|[;{}]|\*\/)[ \t]*(?:(?:export|default|declare|abstract|async)\s+)*(?:interface|class|type|function\*?)\s+[A-Za-z_$][\w$]*\s*</gm;
const TYPE_PARAMETER_WORD = /[A-Za-z_$][\w$]*/y;
const MAX_TYPE_PARAMETERS_SPAN = 8000;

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

const REACT_COMPONENT_HOCS = new Set([
  'memo',
  'forwardRef',
  'React.memo',
  'React.forwardRef',
]);

export const TS_BUILTINS = new Set([
  // Primitive & TS utility types
  'string',
  'number',
  'boolean',
  'void',
  'null',
  'undefined',
  'never',
  'any',
  'unknown',
  'object',
  'symbol',
  'bigint',
  'true',
  'false',
  'this',
  'super',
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
  'ConstructorParameters',
  'InstanceType',
  'ThisParameterType',
  'OmitThisParameter',
  'ThisType',
  'Uppercase',
  'Lowercase',
  'Capitalize',
  'Uncapitalize',
  'NoInfer',
  'Awaited',
  'Promise',
  'PromiseLike',
  'Iterable',
  'IterableIterator',
  'AsyncIterable',
  'AsyncIterableIterator',
  'Generator',
  'AsyncGenerator',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'BigInt',
  'Function',
  'Math',
  'Date',
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'AggregateError',
  'Map',
  'ReadonlyMap',
  'Set',
  'ReadonlySet',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'FinalizationRegistry',
  'Proxy',
  'Reflect',
  'JSON',
  'Intl',
  'URL',
  'URLSearchParams',
  'TextEncoder',
  'TextDecoder',
  'AbortController',
  'AbortSignal',
  'Headers',
  'Request',
  'Response',
  'FormData',
  'Blob',
  'File',
  'Uint8Array',
  'Int8Array',
  'Uint16Array',
  'Int16Array',
  'Uint32Array',
  'Int32Array',
  'Float32Array',
  'Float64Array',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'queueMicrotask',
  'structuredClone',
  'fetch',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'encodeURI',
  'decodeURI',
  'encodeURIComponent',
  'decodeURIComponent',
  'require',
  'module',
  'exports',
  'arguments',
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
  'JSX',
  'ReactNode',
  'ReactElement',
  'FC',
  'PropsWithChildren',
  'HTMLElement',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
]);

export function getTsDialectForPath(posixRelPath) {
  const lower = posixRelPath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return 'typescript';
  }
  return null;
}

export async function getParserForDialect(dialect = 'typescript') {
  if (!initPromise) {
    initPromise = Parser.init();
  }
  await initPromise;

  if (!parserCache.has(dialect)) {
    const wasmSpec = GRAMMAR_WASM_BY_DIALECT[dialect];
    if (!wasmSpec) {
      throw new Error(`Unsupported TypeScript dialect '${dialect}'`);
    }
    const wasmPath = require.resolve(wasmSpec);
    const lang = await Language.load(wasmPath);
    const parser = new Parser();
    parser.setLanguage(lang);
    parserCache.set(dialect, parser);
  }
  return parserCache.get(dialect);
}

/**
 * Blank TypeScript 5.0 `export type * from '...'` / `export type * as ns from '...'`
 * to spaces (preserving byte/line offsets) so tree-sitter-typescript parses cleanly.
 */
export function blankExportTypeStar(source) {
  if (!EXPORT_TYPE_STAR_HINT.test(source)) return source;
  return source.replace(EXPORT_TYPE_STAR, '$1$2    ');
}

function varianceWordsOfParameter(source, at, end, blanks) {
  const words = [];
  let i = at;
  while (i < end) {
    TYPE_PARAMETER_WORD.lastIndex = i;
    const word = TYPE_PARAMETER_WORD.exec(source)?.[0];
    if (!word || (word === 'extends' && words.length > 0)) break;
    words.push([i, i + word.length, word]);
    i += word.length;
    let next = i;
    while (next < end && /\s/.test(source[next])) next += 1;
    if (next === i) break;
    i = next;
  }
  if (words.length === 0) return at;
  for (const [start, stop, word] of words.slice(0, -1)) {
    if (word === 'in' || word === 'out') blanks.push([start, stop]);
  }
  return words[words.length - 1][1];
}

function collectVarianceWords(source, from, blanks) {
  const end = Math.min(source.length, from + MAX_TYPE_PARAMETERS_SPAN);
  let angle = 1;
  let other = 0;
  let atParameter = true;
  let i = from;
  while (i < end && angle > 0) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const eol = source.indexOf('\n', i);
      i = eol < 0 ? end : eol + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      i = close < 0 ? end : close + 2;
      continue;
    }
    if (atParameter) {
      atParameter = false;
      i = varianceWordsOfParameter(source, i, end, blanks);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < end && source[j] !== ch) j += source[j] === '\\' ? 2 : 1;
      i = j + 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      other += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (other === 0) return;
      other -= 1;
    } else if (other === 0) {
      if (ch === ';') return;
      if (ch === '<') angle += 1;
      else if (ch === '>' && source[i - 1] !== '=') angle -= 1;
      else if (ch === ',' && angle === 1) atParameter = true;
    }
    i += 1;
  }
}

/**
 * Blank TypeScript 4.7 `in`/`out` variance modifiers on generic type parameters
 * (`interface Effect<out A, in E>`, `class Box<in out T>`) while preserving offsets.
 */
export function blankVarianceAnnotations(source) {
  if (!VARIANCE_HINT.test(source)) return source;
  const blanks = [];
  VARIANCE_HEAD.lastIndex = 0;
  for (let head = VARIANCE_HEAD.exec(source); head; head = VARIANCE_HEAD.exec(source)) {
    collectVarianceWords(source, VARIANCE_HEAD.lastIndex, blanks);
  }
  if (blanks.length === 0) return source;
  blanks.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (const [start, end] of blanks) {
    if (start < at) continue;
    out += source.slice(at, start) + ' '.repeat(end - start);
    at = end;
  }
  return out + source.slice(at);
}

export function preParseTypeScript(source) {
  return blankVarianceAnnotations(blankExportTypeStar(source));
}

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

function cleanSignature(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function sliceOriginal(originalSource, node) {
  return originalSource.slice(node.startIndex, node.endIndex);
}

function buildDeclarationSignature(declNode, originalSource, prefix = '') {
  const body = declNode.childForFieldName('body');
  const fullText = sliceOriginal(originalSource, declNode);
  let raw = body
    ? fullText.slice(0, Math.max(0, body.startIndex - declNode.startIndex))
    : fullText;
  raw = cleanSignature(raw).replace(/\{$/, '').replace(/;$/, '').trim();
  const combined = prefix ? `${prefix} ${raw}`.trim() : raw;
  return combined.length > 220 ? `${combined.slice(0, 217)}...` : combined;
}

function countLines(text) {
  if (text.length === 0) return 1;
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return Math.max(1, trimmed.split('\n').length);
}

function hasExportDeclarationInBlock(block) {
  for (const stmt of block.namedChildren) {
    if (stmt.type === 'export_statement' && !stmt.childForFieldName('declaration')) {
      return true;
    }
  }
  return false;
}

function isAmbientExport(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'statement_block' && hasExportDeclarationInBlock(current)) {
      return false;
    }
    if (current.type !== 'ambient_declaration') continue;
    for (const child of current.children) {
      if (child.type === 'global') return true;
    }
    const declared = current.namedChild(0);
    if (declared?.type === 'module' && declared.childForFieldName('name')?.type === 'string') {
      return true;
    }
  }
  return false;
}

function isInAmbientContext(node, posixRelPath) {
  if (DECLARATION_FILE_REGEX.test(posixRelPath)) return true;
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'ambient_declaration') return true;
  }
  return false;
}

function isAmbientFunctionSignature(node, posixRelPath) {
  if (node.type !== 'function_signature') return false;
  return isInAmbientContext(node, posixRelPath);
}

function extractNodeModifiers(node, fnNode = null, posixRelPath = '') {
  const mods = new Set();
  const inspect = (target) => {
    if (!target) return;
    for (const child of target.children) {
      if (child.type === 'accessibility_modifier') {
        if (child.text === 'public' || child.text === 'private' || child.text === 'protected') {
          mods.add(child.text);
        }
      } else if (child.type === 'static' || (!child.isNamed && child.text === 'static')) {
        mods.add('static');
      } else if (child.type === 'readonly' || (!child.isNamed && child.text === 'readonly')) {
        mods.add('readonly');
      } else if (child.type === 'abstract' || (!child.isNamed && child.text === 'abstract')) {
        mods.add('abstract');
      } else if (child.type === 'async' || (!child.isNamed && child.text === 'async')) {
        mods.add('async');
      } else if (!child.isNamed && child.text === '*') {
        mods.add('generator');
      }
    }
    if (
      target.type === 'abstract_class_declaration' ||
      target.type === 'abstract_method_signature'
    ) {
      mods.add('abstract');
    }
    if (
      target.type === 'generator_function_declaration' ||
      target.type === 'generator_function'
    ) {
      mods.add('generator');
    }
  };

  inspect(node);
  if (fnNode && fnNode.id !== node.id) inspect(fnNode);

  if (isInAmbientContext(node, posixRelPath)) {
    mods.add('ambient');
  }
  return uniqueSorted([...mods]);
}

function isFunctionTypedPropertySignature(propSigNode) {
  const typeAnn = propSigNode.childForFieldName('type');
  if (!typeAnn) return false;
  return typeAnn.namedChildren.some((c) => c.type === 'function_type');
}

function unwrapHofFunction(node) {
  if (!node) return null;
  if (FUNCTION_LIKE_NODES.has(node.type)) return node;
  if (node.type === 'call_expression') {
    const args = node.childForFieldName('arguments');
    if (args) {
      for (const arg of args.namedChildren) {
        if (FUNCTION_LIKE_NODES.has(arg.type)) return arg;
      }
    }
  }
  return null;
}

function isReactHocCall(node) {
  if (!node || node.type !== 'call_expression') return false;
  const fn = node.childForFieldName('function');
  if (!fn) return false;
  return REACT_COMPONENT_HOCS.has(cleanSignature(fn.text));
}

function containsJsxReturn(bodyNode) {
  if (!bodyNode) return false;
  let found = false;
  function walk(n, isRoot) {
    if (found) return;
    if (!isRoot && isSeparateSymbolBoundary(n)) return;
    if (
      n.type === 'jsx_element' ||
      n.type === 'jsx_self_closing_element' ||
      n.type === 'jsx_fragment'
    ) {
      found = true;
      return;
    }
    for (const c of n.namedChildren) walk(c, false);
  }
  walk(bodyNode, true);
  return found;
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
    node.type === 'module' ||
    CLASS_FIELD_NODES.has(node.type)
  ) {
    return true;
  }
  if (FUNCTION_LIKE_NODES.has(node.type) || node.type === 'class') {
    const p = node.parent;
    if (p?.type === 'variable_declarator' && p.childForFieldName('name')?.type === 'identifier') {
      return true;
    }
    if (CLASS_FIELD_NODES.has(p?.type)) return true;
    if (p?.type === 'pair') return true;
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

function extractSupertypeRef(node) {
  let target = node;
  if (target?.type === 'generic_type') {
    target = target.namedChildren.find((c) => c.type !== 'type_arguments') || target;
  }
  if (!target) return null;
  const line = target.startPosition.row + 1;
  if (target.type === 'identifier' || target.type === 'type_identifier') {
    return { type: 'ident', name: target.text, line };
  }
  if (target.type === 'member_expression' || target.type === 'nested_type_identifier') {
    const obj = target.childForFieldName('object') || target.namedChildren[0];
    const prop = target.childForFieldName('property') || target.namedChildren[1];
    if (
      (obj?.type === 'identifier' || obj?.type === 'type_identifier') &&
      prop?.text
    ) {
      return { type: 'member', object: obj.text, property: prop.text, line };
    }
  }
  const text = cleanSignature(target.text).replace(/<.*$/, '').trim();
  if (!text) return null;
  return { type: 'ident', name: text, line };
}

function collectHeritageRefs(declNode) {
  const out = [];
  for (const child of declNode.namedChildren) {
    if (child.type === 'class_heritage') {
      for (const clause of child.namedChildren) {
        if (clause.type === 'extends_clause') {
          for (const item of clause.namedChildren) {
            if (item.type === 'type_arguments') continue;
            const ref = extractSupertypeRef(item);
            if (ref) out.push({ kind: 'extends', ...ref });
          }
        } else if (clause.type === 'implements_clause') {
          for (const item of clause.namedChildren) {
            const ref = extractSupertypeRef(item);
            if (ref) out.push({ kind: 'implements', ...ref });
          }
        }
      }
    } else if (child.type === 'extends_type_clause' || child.type === 'extends_clause') {
      for (const item of child.namedChildren) {
        if (item.type === 'type_arguments') continue;
        const ref = extractSupertypeRef(item);
        if (ref) out.push({ kind: 'extends', ...ref });
      }
    }
  }
  return out;
}

function extractDecoratorRef(decNode) {
  if (!decNode || decNode.type !== 'decorator') return null;
  let target = null;
  for (const child of decNode.namedChildren) {
    if (child.type === 'call_expression') {
      target = child.childForFieldName('function') || child.namedChildren[0];
      break;
    }
    if (child.type === 'identifier' || child.type === 'member_expression') {
      target = child;
      break;
    }
  }
  if (!target) return null;
  const line = decNode.startPosition.row + 1;
  if (target.type === 'identifier') {
    return { kind: 'decorates', type: 'ident', name: target.text, line };
  }
  if (target.type === 'member_expression') {
    const obj = target.childForFieldName('object');
    const prop = target.childForFieldName('property');
    if (obj?.type === 'identifier' && prop?.text) {
      return {
        kind: 'decorates',
        type: 'member',
        object: obj.text,
        property: prop.text,
        line,
      };
    }
  }
  return null;
}

function collectDecoratorsForNode(declNode) {
  const out = [];
  const seen = new Set();
  const pushDec = (dec) => {
    if (!dec || dec.type !== 'decorator' || seen.has(dec.id)) return;
    seen.add(dec.id);
    const ref = extractDecoratorRef(dec);
    if (ref) out.push(ref);
  };

  for (const child of declNode.namedChildren) {
    if (child.type === 'decorator') pushDec(child);
  }

  // Decorators on exported classes live on the parent export_statement or preceding siblings
  const anchors = [declNode];
  if (declNode.parent?.type === 'export_statement') {
    for (const child of declNode.parent.namedChildren) {
      if (child.type === 'decorator') pushDec(child);
    }
    anchors.push(declNode.parent);
  }

  for (const anchor of anchors) {
    let prev = anchor.previousNamedSibling;
    while (prev && prev.type === 'decorator') {
      pushDec(prev);
      prev = prev.previousNamedSibling;
    }
  }

  return out;
}

function collectImportsAndExports(rootNode) {
  const rawImports = []; // { source, line, isReExport }
  const localImportBindings = new Map(); // localName -> { source, importedName }
  const localExportedNames = new Map(); // localName -> { exportedName, line }
  const reExports = []; // { source, line, kind: 'named' | 'star' | 'namespace', specifiers: [{ imported, exported }] }

  function visit(node) {
    if (node.type === 'import_statement') {
      const sourceNode = node.childForFieldName('source');
      const source = sourceNode ? stripQuotes(sourceNode.text) : null;
      const line = node.startPosition.row + 1;
      if (source) {
        rawImports.push({ source, line, isReExport: false });
      }
      const importClause = node.namedChildren.find((c) => c.type === 'import_clause');
      if (importClause && source) {
        for (const child of importClause.namedChildren) {
          if (child.type === 'identifier') {
            localImportBindings.set(child.text, { source, importedName: 'default' });
          } else if (child.type === 'namespace_import') {
            const alias = child.namedChildren.find((c) => c.type === 'identifier')?.text;
            if (alias) {
              localImportBindings.set(alias, { source, importedName: '*' });
            }
          } else if (child.type === 'named_imports') {
            for (const spec of child.namedChildren) {
              if (spec.type === 'import_specifier') {
                const imported = spec.childForFieldName('name')?.text;
                const local = spec.childForFieldName('alias')?.text || imported;
                if (local && imported) {
                  localImportBindings.set(local, { source, importedName: imported });
                }
              }
            }
          }
        }
      }
    } else if (node.type === 'call_expression') {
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
        const line = node.startPosition.row + 1;
        if (source) {
          rawImports.push({ source, line, isReExport: false });
          if (fnNode.text === 'require' && node.parent?.type === 'variable_declarator') {
            const lhs = node.parent.childForFieldName('name');
            if (lhs?.type === 'identifier') {
              localImportBindings.set(lhs.text, { source, importedName: '*' });
            } else if (lhs?.type === 'object_pattern') {
              for (const prop of lhs.namedChildren) {
                if (prop.type === 'shorthand_property_identifier_pattern') {
                  localImportBindings.set(prop.text, { source, importedName: prop.text });
                } else if (prop.type === 'pair_pattern') {
                  const key = prop.childForFieldName('key')?.text;
                  const val = prop.childForFieldName('value')?.text;
                  if (key && val) {
                    localImportBindings.set(val, { source, importedName: key });
                  }
                }
              }
            }
          }
        }
      }
    } else if (node.type === 'export_statement') {
      const sourceNode = node.childForFieldName('source');
      const reexportSource = sourceNode ? stripQuotes(sourceNode.text) : null;
      const line = node.startPosition.row + 1;

      if (reexportSource) {
        rawImports.push({ source: reexportSource, line, isReExport: true });
        const exportClause = node.namedChildren.find((c) => c.type === 'export_clause');
        const nsExport = node.namedChildren.find((c) => c.type === 'namespace_export');

        if (exportClause) {
          const specifiers = [];
          for (const spec of exportClause.namedChildren) {
            if (spec.type === 'export_specifier') {
              const orig = spec.childForFieldName('name')?.text;
              const alias = spec.childForFieldName('alias')?.text || orig;
              if (orig && alias) specifiers.push({ imported: orig, exported: alias });
            }
          }
          reExports.push({ source: reexportSource, line, kind: 'named', specifiers });
        } else if (nsExport) {
          const alias = nsExport.namedChildren.find((c) => c.type === 'identifier')?.text || '*';
          reExports.push({
            source: reexportSource,
            line,
            kind: 'namespace',
            specifiers: [{ imported: '*', exported: alias }],
          });
        } else {
          reExports.push({
            source: reexportSource,
            line,
            kind: 'star',
            specifiers: [{ imported: '*', exported: '*' }],
          });
        }
      } else {
        // Local `export { a, b as c }` or `export default Foo`
        const exportClause = node.namedChildren.find((c) => c.type === 'export_clause');
        if (exportClause) {
          for (const spec of exportClause.namedChildren) {
            if (spec.type === 'export_specifier') {
              const local = spec.childForFieldName('name')?.text;
              const exported = spec.childForFieldName('alias')?.text || local;
              if (local && exported) {
                localExportedNames.set(local, { exportedName: exported, line });
              }
            }
          }
        } else if (node.text.trimStart().startsWith('export default')) {
          const val = node.childForFieldName('value') || node.childForFieldName('declaration');
          if (val?.type === 'identifier') {
            localExportedNames.set(val.text, { exportedName: 'default', line });
          }
        }
      }
    }

    for (const child of node.namedChildren) {
      visit(child);
    }
  }

  visit(rootNode);
  return { rawImports, localImportBindings, localExportedNames, reExports };
}

function collectTypeParamNames(node, set) {
  const tp = node?.childForFieldName?.('type_parameters');
  if (!tp) return;
  for (const param of tp.namedChildren) {
    const nm = param.childForFieldName('name')?.text;
    if (nm) set.add(nm);
  }
}

function collectRawRelationships(spanNode, bodyNode, fnNode = null, extraExcludeNodes = null) {
  const rawRels = [];
  const excludedIds = extraExcludeNodes || new Set();

  function extendLocalsForScope(scopeNode, parentLocals, ownFnNodeHint = null) {
    const locals = new Set(parentLocals);
    collectTypeParamNames(scopeNode, locals);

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
      scopeNode.type === 'pair'
    ) {
      if (scopeNode.type === 'variable_declarator') {
        collectPatternBindings(scopeNode.childForFieldName('name'), locals);
      }
      if (ownFnNode) {
        collectTypeParamNames(ownFnNode, locals);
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
        if (FUNCTION_LIKE_NODES.has(c.type) && c.id !== ownFnId && !isSeparateSymbolBoundary(c)) {
          continue;
        }
        scanBlockDecls(c, false);
      }
    }
    scanBlockDecls(scopeNode, true);
    return locals;
  }

  function walkSignatureTypesAndDefaults(sigNode, locals) {
    if (!sigNode) return;
    const tp = sigNode.childForFieldName?.('type_parameters');
    if (tp) {
      for (const param of tp.namedChildren) {
        const constraint = param.childForFieldName?.('constraint');
        const defaultType = param.childForFieldName?.('value');
        if (constraint) walkNode(constraint, locals, false);
        if (defaultType) walkNode(defaultType, locals, false);
      }
    }
    const params = sigNode.childForFieldName?.('parameters');
    if (params) {
      for (const param of params.namedChildren) {
        const typeAnn = param.childForFieldName('type');
        if (typeAnn) walkNode(typeAnn, locals, false);
        if (param.type === 'required_parameter' || param.type === 'optional_parameter') {
          const val = param.childForFieldName('value');
          if (val) walkNode(val, locals, false);
        } else if (
          param.type === 'assignment_pattern' ||
          param.type === 'object_assignment_pattern'
        ) {
          walkNode(param.childForFieldName('right'), locals, false);
        }
      }
    }
    const retType = sigNode.childForFieldName?.('return_type');
    if (retType) walkNode(retType, locals, false);
  }

  function walkNode(node, locals, isRoot) {
    if (!node) return;
    if (excludedIds.has(node.id)) return;
    if (!isRoot && isSeparateSymbolBoundary(node)) return;

    const line = node.startPosition.row + 1;

    // 1. Nested inline anonymous arrow/function inside body
    if (!isRoot && FUNCTION_LIKE_NODES.has(node.type)) {
      const innerLocals = extendLocalsForScope(node, locals);
      walkSignatureTypesAndDefaults(node, locals);
      walkNode(node.childForFieldName('body'), innerLocals, false);
      return;
    }

    // 2. Call expressions (`foo()`, `this.bar()`, `obj.baz()`)
    if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      if (fn) {
        if (fn.type === 'identifier') {
          if (fn.text !== 'require' && !locals.has(fn.text) && !TS_BUILTINS.has(fn.text)) {
            rawRels.push({ kind: 'calls', type: 'ident', name: fn.text, line });
          }
        } else if (fn.type === 'member_expression') {
          const obj = fn.childForFieldName('object');
          const prop = fn.childForFieldName('property');
          if (obj?.type === 'this' && prop?.text) {
            rawRels.push({ kind: 'calls', type: 'this_member', name: prop.text, line });
          } else if (obj?.type === 'super' && prop?.text) {
            rawRels.push({ kind: 'calls', type: 'super_member', name: prop.text, line });
          } else if (obj?.type === 'identifier' && prop?.text) {
            if (!TS_BUILTINS.has(obj.text)) {
              rawRels.push({
                kind: 'calls',
                type: 'member',
                object: obj.text,
                property: prop.text,
                isLocalObject: locals.has(obj.text),
                line,
              });
            }
          } else if (obj) {
            walkNode(obj, locals, false);
          }
        } else if (fn.type === 'super') {
          rawRels.push({ kind: 'calls', type: 'super_ctor', name: 'constructor', line });
        } else if (fn.type !== 'import') {
          walkNode(fn, locals, false);
        }
      }
      const typeArgs = node.childForFieldName('type_arguments');
      if (typeArgs) walkNode(typeArgs, locals, false);
      const args = node.childForFieldName('arguments');
      if (args) walkNode(args, locals, false);
      return;
    }

    // 3. Instantiation (`new Foo<T>()`, `new ns.Foo()`)
    if (node.type === 'new_expression') {
      const ctor = node.childForFieldName('constructor');
      if (ctor) {
        if (ctor.type === 'identifier') {
          if (!locals.has(ctor.text) && !TS_BUILTINS.has(ctor.text)) {
            rawRels.push({ kind: 'instantiates', type: 'ident', name: ctor.text, line });
          }
        } else if (ctor.type === 'member_expression') {
          const obj = ctor.childForFieldName('object');
          const prop = ctor.childForFieldName('property');
          if (obj?.type === 'identifier' && prop?.text && !TS_BUILTINS.has(obj.text)) {
            rawRels.push({
              kind: 'instantiates',
              type: 'member',
              object: obj.text,
              property: prop.text,
              isLocalObject: locals.has(obj.text),
              line,
            });
          } else if (obj) {
            walkNode(obj, locals, false);
          }
        } else {
          walkNode(ctor, locals, false);
        }
      }
      const typeArgs = node.childForFieldName('type_arguments');
      if (typeArgs) walkNode(typeArgs, locals, false);
      const args = node.childForFieldName('arguments');
      if (args) walkNode(args, locals, false);
      return;
    }

    // 4. JSX Component instantiation/usage (`<Button />`, `<UI.Button />`)
    if (node.type === 'jsx_opening_element' || node.type === 'jsx_self_closing_element') {
      const nameNode = node.childForFieldName('name');
      if (nameNode) {
        if (nameNode.type === 'identifier' && /^[A-Z]/.test(nameNode.text)) {
          if (!locals.has(nameNode.text) && !TS_BUILTINS.has(nameNode.text)) {
            rawRels.push({ kind: 'calls', type: 'ident', name: nameNode.text, line });
          }
        } else if (nameNode.type === 'member_expression') {
          const obj = nameNode.childForFieldName('object');
          const prop = nameNode.childForFieldName('property');
          if (obj?.type === 'identifier' && prop?.text && !TS_BUILTINS.has(obj.text)) {
            rawRels.push({
              kind: 'calls',
              type: 'member',
              object: obj.text,
              property: prop.text,
              isLocalObject: locals.has(obj.text),
              line,
            });
          }
        }
      }
      for (const child of node.namedChildren) {
        if (child.id !== nameNode?.id) walkNode(child, locals, false);
      }
      return;
    }

    // 5. Variable declarator inside body (walk type & initializer, skip binding LHS)
    if (node.type === 'variable_declarator') {
      const typeAnn = node.childForFieldName('type');
      if (typeAnn) walkNode(typeAnn, locals, false);
      const val = node.childForFieldName('value');
      if (val) walkNode(val, locals, false);
      return;
    }

    // 6. Member expression / nested type identifier (`OrderStatus.PENDING`, `ns.Type`, `this.store`)
    if (node.type === 'member_expression' || node.type === 'nested_type_identifier') {
      const obj = node.childForFieldName('object') || node.namedChildren[0];
      const prop = node.childForFieldName('property') || node.namedChildren[1];
      if (obj?.type === 'this' && prop?.text) {
        rawRels.push({ kind: 'references', type: 'this_member', name: prop.text, line });
        return;
      }
      if (
        (obj?.type === 'identifier' || obj?.type === 'type_identifier') &&
        prop?.text &&
        !locals.has(obj.text) &&
        !TS_BUILTINS.has(obj.text)
      ) {
        rawRels.push({
          kind: 'references',
          type: 'member',
          object: obj.text,
          property: prop.text,
          line,
        });
        return;
      }
      walkNode(obj, locals, false);
      return;
    }

    // 7. Object pair / property signature / method signature (skip static property name key)
    if (node.type === 'pair' || node.type === 'property_signature') {
      const keyNode = node.childForFieldName('key') || node.childForFieldName('name');
      if (keyNode?.type === 'computed_property_name') {
        walkNode(keyNode, locals, false);
      }
      const valOrType = node.childForFieldName('value') || node.childForFieldName('type');
      if (valOrType) walkNode(valOrType, locals, false);
      return;
    }

    // 8. Identifiers & Type Identifiers
    if (
      node.type === 'identifier' ||
      node.type === 'type_identifier' ||
      node.type === 'shorthand_property_identifier'
    ) {
      const name = node.text;
      if (!locals.has(name) && !TS_BUILTINS.has(name)) {
        rawRels.push({ kind: 'references', type: 'ident', name, line });
      }
      return;
    }

    for (const child of node.namedChildren) {
      walkNode(child, locals, false);
    }
  }

  const rootLocals = extendLocalsForScope(spanNode, new Set(), fnNode);
  const ownName = spanNode.childForFieldName?.('name')?.text;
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
    walkNode(bodyNode, rootLocals, true);
  }

  return rawRels;
}

export async function parseTypeScriptFile(posixRelPath, originalSource, fileHash) {
  const dialect = getTsDialectForPath(posixRelPath);
  if (!dialect) return null;

  const preParsed = preParseTypeScript(originalSource);
  const parser = await getParserForDialect(dialect);
  const tree = parser.parse(preParsed);
  const root = tree.rootNode;

  const fileId = makeFileId(posixRelPath);
  const totalLines = countLines(originalSource);
  const fileNode = {
    id: fileId,
    kind: 'file',
    name: path.posix.basename(posixRelPath),
    path: posixRelPath,
    language: dialect,
    lines: [1, totalLines],
    hash: fileHash,
  };

  const { rawImports, localImportBindings, localExportedNames, reExports } =
    collectImportsAndExports(root);

  const symbols = [];
  const containsEdges = []; // { source, target }
  const idCollisionCounts = new Map();

  function registerSymbol({
    name,
    scopeChain,
    parentId,
    kind,
    exported,
    spanNode,
    signature = null,
    modifiers = [],
    bodyNode = null,
    fnNode = null,
    enclosingClass = null,
    extraRels = [],
    excludeNodes = null,
    skipBodyRelWalk = false,
  }) {
    const qualifiedName = scopeChain.length > 0 ? `${scopeChain.join('.')}.${name}` : name;
    const baseId = makeSymbolBaseId(posixRelPath, qualifiedName, kind);
    const count = (idCollisionCounts.get(baseId) || 0) + 1;
    idCollisionCounts.set(baseId, count);
    const id = count === 1 ? baseId : `${baseId}@${count}`;

    const rawRels = [
      ...extraRels,
      ...(skipBodyRelWalk
        ? []
        : collectRawRelationships(spanNode, bodyNode, fnNode, excludeNodes)),
    ];

    const sym = {
      id,
      kind,
      name,
      qualified_name: qualifiedName,
      path: posixRelPath,
      lines: [spanNode.startPosition.row + 1, spanNode.endPosition.row + 1],
      hash: hashSymbolSpan(sliceOriginal(originalSource, spanNode)),
      exported: Boolean(exported),
      ...(signature ? { signature } : {}),
      ...(modifiers.length > 0 ? { modifiers } : {}),
      // Internal metadata for resolver (stripped before canonicalization)
      _enclosingClass: enclosingClass,
      _rawRels: rawRels,
    };

    symbols.push(sym);
    if (parentId) {
      containsEdges.push({ source: parentId, target: id });
    }
    return sym;
  }

  function isSymbolExported(node, name, scopeChain, parentExported) {
    if (parentExported) return true;
    if (scopeChain.length === 0 && localExportedNames.has(name)) return true;
    if (isAmbientExport(node)) return true;
    return false;
  }

  function walkObjectLiteralMembers(objNode, objScopeChain, parentId, isParentExported) {
    for (const member of objNode.namedChildren) {
      if (member.type === 'method_definition') {
        const mName = member.childForFieldName('name')?.text;
        if (!mName) continue;
        const sym = registerSymbol({
          name: mName,
          scopeChain: objScopeChain,
          parentId,
          kind: 'method',
          exported: isParentExported,
          spanNode: member,
          signature: buildDeclarationSignature(member, originalSource),
          modifiers: extractNodeModifiers(member, member, posixRelPath),
          bodyNode: member.childForFieldName('body'),
          fnNode: member,
        });
        const mBody = member.childForFieldName('body');
        if (mBody) {
          for (const child of mBody.namedChildren) {
            walkScope(child, [...objScopeChain, mName], sym.id, false);
          }
        }
      } else if (member.type === 'pair') {
        const keyNode = member.childForFieldName('key');
        const valNode = member.childForFieldName('value');
        const propName = keyNode ? stripQuotes(keyNode.text) : null;
        if (!propName || !valNode) continue;
        const innerFn = unwrapHofFunction(valNode);
        if (innerFn) {
          const sym = registerSymbol({
            name: propName,
            scopeChain: objScopeChain,
            parentId,
            kind: 'method',
            exported: isParentExported,
            spanNode: member,
            signature: cleanSignature(
              `${propName}: ${buildDeclarationSignature(innerFn, originalSource)}`
            ),
            modifiers: extractNodeModifiers(member, innerFn, posixRelPath),
            bodyNode: innerFn.childForFieldName('body') || innerFn,
            fnNode: innerFn,
          });
          const fnBody = innerFn.childForFieldName('body');
          if (fnBody) {
            for (const child of fnBody.namedChildren) {
              walkScope(child, [...objScopeChain, propName], sym.id, false);
            }
          }
        }
      }
    }
  }

  function walkObjectTypeMembers(objectTypeNode, typeScopeChain, parentId, isParentExported) {
    for (const child of objectTypeNode.namedChildren) {
      if (child.type !== 'property_signature' && child.type !== 'method_signature') continue;
      const nameNode = child.childForFieldName('name');
      const memberName = nameNode ? stripQuotes(nameNode.text) : null;
      if (!memberName) continue;

      const memberKind =
        child.type === 'method_signature' || isFunctionTypedPropertySignature(child)
          ? 'method'
          : 'property';

      const mods = extractNodeModifiers(child, child, posixRelPath);
      const rawSig = cleanSignature(sliceOriginal(originalSource, child).replace(/;$/, ''));
      const sig = rawSig.length > 220 ? `${rawSig.slice(0, 217)}...` : rawSig;

      registerSymbol({
        name: memberName,
        scopeChain: typeScopeChain,
        parentId,
        kind: memberKind,
        exported: isParentExported,
        spanNode: child,
        signature: sig,
        modifiers: mods,
        bodyNode: child.type === 'property_signature' ? child.childForFieldName('type') : null,
        fnNode: child.type === 'method_signature' ? child : null,
      });
    }
  }

  function walkClassBody(classBodyNode, classScopeChain, classNode, isClassExported) {
    const classQualName = classScopeChain.join('.');
    for (const member of classBodyNode.namedChildren) {
      if (member.type === 'method_definition' || member.type === 'abstract_method_signature') {
        const nameNode = member.childForFieldName('name');
        const name = nameNode ? stripQuotes(nameNode.text) : 'anonymous';
        const mods = extractNodeModifiers(member, member, posixRelPath);
        const isPrivate = mods.includes('private') || name.startsWith('#');
        const kind = name === 'constructor' ? 'constructor' : 'method';
        const sym = registerSymbol({
          name,
          scopeChain: classScopeChain,
          parentId: classNode.id,
          kind,
          exported: isClassExported && !isPrivate,
          spanNode: member,
          signature: buildDeclarationSignature(member, originalSource),
          modifiers: mods,
          bodyNode: member.childForFieldName('body'),
          fnNode: member,
          enclosingClass: classNode.id,
          extraRels: collectDecoratorsForNode(member),
        });
        const methodBody = member.childForFieldName('body');
        if (methodBody) {
          for (const child of methodBody.namedChildren) {
            walkScope(child, [...classScopeChain, name], sym.id, false);
          }
        }
      } else if (CLASS_FIELD_NODES.has(member.type)) {
        const propNode = member.childForFieldName('name') || member.childForFieldName('property');
        const valNode = member.childForFieldName('value');
        if (!propNode) continue;
        const name = stripQuotes(propNode.text);
        const innerFn = unwrapHofFunction(valNode);
        const mods = extractNodeModifiers(member, innerFn, posixRelPath);
        const isPrivate = mods.includes('private') || name.startsWith('#');
        const decRels = collectDecoratorsForNode(member);

        if (innerFn) {
          const sym = registerSymbol({
            name,
            scopeChain: classScopeChain,
            parentId: classNode.id,
            kind: 'method',
            exported: isClassExported && !isPrivate,
            spanNode: member,
            signature: cleanSignature(
              `${name} = ${buildDeclarationSignature(innerFn, originalSource)}`
            ),
            modifiers: mods,
            bodyNode: valNode,
            fnNode: innerFn,
            enclosingClass: classNode.id,
            extraRels: decRels,
          });
          const fnBody = innerFn.childForFieldName('body');
          if (fnBody) {
            for (const child of fnBody.namedChildren) {
              walkScope(child, [...classScopeChain, name], sym.id, false);
            }
          }
        } else {
          const rawSig = cleanSignature(sliceOriginal(originalSource, member).replace(/;$/, ''));
          const sig = rawSig.length > 220 ? `${rawSig.slice(0, 217)}...` : rawSig;
          registerSymbol({
            name,
            scopeChain: classScopeChain,
            parentId: classNode.id,
            kind: 'property',
            exported: isClassExported && !isPrivate,
            spanNode: member,
            signature: sig,
            modifiers: mods,
            bodyNode: member,
            enclosingClass: classNode.id,
            extraRels: decRels,
          });
        }
      }
    }
    return classQualName;
  }

  function walkScope(node, scopeChain, parentId, parentExported = false) {
    // 1. Export statements
    if (node.type === 'export_statement') {
      const isDefault = node.text.trimStart().startsWith('export default');
      const decl = node.childForFieldName('declaration') || node.childForFieldName('value');
      if (decl) {
        if (isDefault && FUNCTION_LIKE_NODES.has(decl.type)) {
          const isComp = dialect === 'tsx' && containsJsxReturn(decl.childForFieldName('body'));
          const sym = registerSymbol({
            name: 'default',
            scopeChain,
            parentId,
            kind: isComp ? 'component' : 'function',
            exported: true,
            spanNode: node,
            signature: buildDeclarationSignature(decl, originalSource, 'export default'),
            modifiers: extractNodeModifiers(node, decl, posixRelPath),
            bodyNode: decl.childForFieldName('body') || decl,
            fnNode: decl,
          });
          const body = decl.childForFieldName('body');
          if (body) walkScope(body, [...scopeChain, 'default'], sym.id, false);
          return;
        }
        if (isDefault && decl.type === 'class') {
          const className = decl.childForFieldName('name')?.text || 'default';
          const cls = registerSymbol({
            name: className,
            scopeChain,
            parentId,
            kind: 'class',
            exported: true,
            spanNode: node,
            signature: buildDeclarationSignature(decl, originalSource, 'export default'),
            modifiers: extractNodeModifiers(decl, null, posixRelPath),
            extraRels: [...collectHeritageRefs(decl), ...collectDecoratorsForNode(decl)],
            skipBodyRelWalk: true,
          });
          const body = decl.childForFieldName('body');
          if (body) walkClassBody(body, [...scopeChain, className], cls, true);
          return;
        }
        if (isDefault && decl.type === 'object') {
          const sym = registerSymbol({
            name: 'default',
            scopeChain,
            parentId,
            kind: 'constant',
            exported: true,
            spanNode: node,
            signature: 'export default { ... }',
            bodyNode: decl,
          });
          walkObjectLiteralMembers(decl, [...scopeChain, 'default'], sym.id, true);
          return;
        }
        walkScope(decl, scopeChain, parentId, true);
        return;
      }
      return;
    }

    // 2. Ambient declarations (`declare function ...`, `declare class ...`, `declare module 'x' { ... }`, `declare global { ... }`)
    if (node.type === 'ambient_declaration') {
      for (const child of node.namedChildren) {
        if (child.type === 'statement_block') {
          for (const stmt of child.namedChildren) {
            walkScope(stmt, scopeChain, parentId, false);
          }
        } else {
          walkScope(child, scopeChain, parentId, parentExported);
        }
      }
      return;
    }

    // 3. Interfaces (with child property/method nodes!)
    if (node.type === 'interface_declaration') {
      const name = node.childForFieldName('name')?.text;
      if (name) {
        const exported = isSymbolExported(node, name, scopeChain, parentExported);
        const body = node.childForFieldName('body');
        const ifaceNode = registerSymbol({
          name,
          scopeChain,
          parentId,
          kind: 'interface',
          exported,
          spanNode: node,
          signature: buildDeclarationSignature(node, originalSource),
          modifiers: extractNodeModifiers(node, null, posixRelPath),
          extraRels: collectHeritageRefs(node),
          excludeNodes: body ? new Set([body.id]) : null,
          bodyNode: null,
        });
        if (body) {
          walkObjectTypeMembers(body, [...scopeChain, name], ifaceNode.id, exported);
        }
      }
      return;
    }

    // 4. Type aliases (with child property/method nodes for object/intersection object types!)
    if (node.type === 'type_alias_declaration') {
      const name = node.childForFieldName('name')?.text;
      if (name) {
        const exported = isSymbolExported(node, name, scopeChain, parentExported);
        const valueNode = node.childForFieldName('value');
        const objectTypes = [];
        if (valueNode?.type === 'object_type') {
          objectTypes.push(valueNode);
        } else if (valueNode?.type === 'intersection_type') {
          for (const op of valueNode.namedChildren) {
            if (op.type === 'object_type') objectTypes.push(op);
          }
        }
        const excludeObjectIds = new Set(objectTypes.map((o) => o.id));
        const rawSig = cleanSignature(sliceOriginal(originalSource, node).replace(/;$/, ''));
        const sig = rawSig.length > 220 ? `${rawSig.slice(0, 217)}...` : rawSig;

        const typeNode = registerSymbol({
          name,
          scopeChain,
          parentId,
          kind: 'type',
          exported,
          spanNode: node,
          signature: sig,
          modifiers: extractNodeModifiers(node, null, posixRelPath),
          bodyNode: valueNode,
          excludeNodes: excludeObjectIds,
        });

        for (const objType of objectTypes) {
          walkObjectTypeMembers(objType, [...scopeChain, name], typeNode.id, exported);
        }
      }
      return;
    }

    // 5. Enums (with child enum_member nodes!)
    if (node.type === 'enum_declaration') {
      const name = node.childForFieldName('name')?.text;
      if (name) {
        const exported = isSymbolExported(node, name, scopeChain, parentExported);
        const enumNode = registerSymbol({
          name,
          scopeChain,
          parentId,
          kind: 'enum',
          exported,
          spanNode: node,
          signature: buildDeclarationSignature(node, originalSource),
          modifiers: extractNodeModifiers(node, null, posixRelPath),
          skipBodyRelWalk: true,
        });
        const body = node.childForFieldName('body');
        if (body) {
          for (const member of body.namedChildren) {
            if (member.type === 'enum_assignment') {
              const memberNameNode = member.childForFieldName('name') || member.namedChildren[0];
              const memberValNode = member.childForFieldName('value') || member.namedChildren[1];
              const memberName = memberNameNode ? stripQuotes(memberNameNode.text) : null;
              if (!memberName) continue;
              registerSymbol({
                name: memberName,
                scopeChain: [...scopeChain, name],
                parentId: enumNode.id,
                kind: 'enum_member',
                exported,
                spanNode: member,
                signature: cleanSignature(sliceOriginal(originalSource, member)),
                bodyNode: memberValNode || null,
              });
            } else if (member.type === 'property_identifier' || member.type === 'string') {
              const memberName = stripQuotes(member.text);
              if (!memberName) continue;
              registerSymbol({
                name: memberName,
                scopeChain: [...scopeChain, name],
                parentId: enumNode.id,
                kind: 'enum_member',
                exported,
                spanNode: member,
                skipBodyRelWalk: true,
              });
            }
          }
        }
      }
      return;
    }

    // 6. Namespaces (`namespace Foo { ... }`, `declare module 'x' { ... }`)
    if (node.type === 'internal_module' || node.type === 'module') {
      const nameNode = node.childForFieldName('name');
      const name = nameNode ? stripQuotes(nameNode.text) : null;
      if (name) {
        const exported = isSymbolExported(node, name, scopeChain, parentExported);
        const nsNode = registerSymbol({
          name,
          scopeChain,
          parentId,
          kind: 'namespace',
          exported,
          spanNode: node,
          signature: buildDeclarationSignature(node, originalSource),
          modifiers: extractNodeModifiers(node, null, posixRelPath),
          skipBodyRelWalk: true,
        });
        const nsBody = node.childForFieldName('body');
        if (nsBody) {
          for (const child of nsBody.namedChildren) {
            walkScope(child, [...scopeChain, name], nsNode.id, false);
          }
        }
      }
      return;
    }

    // 7. Function declarations & ambient function signatures
    if (
      node.type === 'function_declaration' ||
      node.type === 'generator_function_declaration' ||
      isAmbientFunctionSignature(node, posixRelPath)
    ) {
      const name = node.childForFieldName('name')?.text || 'default';
      const exported = isSymbolExported(node, name, scopeChain, parentExported);
      const body = node.childForFieldName('body');
      const isComp = dialect === 'tsx' && /^[A-Z]/.test(name) && containsJsxReturn(body);
      const sym = registerSymbol({
        name,
        scopeChain,
        parentId,
        kind: isComp ? 'component' : 'function',
        exported,
        spanNode: node,
        signature: buildDeclarationSignature(node, originalSource),
        modifiers: extractNodeModifiers(node, node, posixRelPath),
        bodyNode: body,
        fnNode: node,
      });
      if (body) {
        for (const child of body.namedChildren) {
          walkScope(child, [...scopeChain, name], sym.id, false);
        }
      }
      return;
    }

    // 8. Class & Abstract Class declarations (and named class expressions)
    if (
      CLASS_DECL_NODES.has(node.type) ||
      (node.type === 'class' && node.childForFieldName('name'))
    ) {
      const name = node.childForFieldName('name')?.text || 'default';
      const isExpr = node.type === 'class';
      const exported = isExpr ? false : isSymbolExported(node, name, scopeChain, parentExported);
      const clsNode = registerSymbol({
        name,
        scopeChain,
        parentId,
        kind: 'class',
        exported,
        spanNode: node,
        signature: buildDeclarationSignature(node, originalSource),
        modifiers: extractNodeModifiers(node, null, posixRelPath),
        extraRels: [...collectHeritageRefs(node), ...collectDecoratorsForNode(node)],
        skipBodyRelWalk: true,
      });
      const classBody = node.childForFieldName('body');
      if (classBody) {
        walkClassBody(classBody, [...scopeChain, name], clsNode, exported);
      }
      return;
    }

    // 9. Lexical / Variable declarations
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
        const exported = isSymbolExported(node, name, scopeChain, parentExported);

        if (valNode && FUNCTION_LIKE_NODES.has(valNode.type)) {
          const body = valNode.childForFieldName('body') || valNode;
          const isComp = dialect === 'tsx' && /^[A-Z]/.test(name) && containsJsxReturn(body);
          const sym = registerSymbol({
            name,
            scopeChain,
            parentId,
            kind: isComp ? 'component' : 'function',
            exported,
            spanNode: declarator,
            signature: cleanSignature(
              `${declKeyword} ${name} = ${buildDeclarationSignature(valNode, originalSource)}`
            ),
            modifiers: extractNodeModifiers(node, valNode, posixRelPath),
            bodyNode: body,
            fnNode: valNode,
          });
          const fnBody = valNode.childForFieldName('body');
          if (fnBody) {
            for (const child of fnBody.namedChildren) {
              walkScope(child, [...scopeChain, name], sym.id, false);
            }
          }
        } else if (valNode && isReactHocCall(valNode) && /^[A-Z]/.test(name)) {
          const innerFn = unwrapHofFunction(valNode);
          const sym = registerSymbol({
            name,
            scopeChain,
            parentId,
            kind: 'component',
            exported,
            spanNode: declarator,
            signature: cleanSignature(
              `${declKeyword} ${name} = ${buildDeclarationSignature(valNode, originalSource)}`
            ),
            modifiers: extractNodeModifiers(node, innerFn, posixRelPath),
            bodyNode: valNode,
            fnNode: innerFn,
          });
          const fnBody = innerFn?.childForFieldName('body');
          if (fnBody) {
            for (const child of fnBody.namedChildren) {
              walkScope(child, [...scopeChain, name], sym.id, false);
            }
          }
        } else if (valNode && valNode.type === 'class') {
          const cls = registerSymbol({
            name,
            scopeChain,
            parentId,
            kind: 'class',
            exported,
            spanNode: declarator,
            signature: cleanSignature(
              `${declKeyword} ${name} = ${buildDeclarationSignature(valNode, originalSource)}`
            ),
            modifiers: extractNodeModifiers(valNode, null, posixRelPath),
            extraRels: [...collectHeritageRefs(valNode), ...collectDecoratorsForNode(valNode)],
            skipBodyRelWalk: true,
          });
          const classBody = valNode.childForFieldName('body');
          if (classBody) {
            walkClassBody(classBody, [...scopeChain, name], cls, exported);
          }
        } else if (valNode && valNode.type === 'object') {
          let ownerId = parentId;
          if (scopeChain.length === 0) {
            const sym = registerSymbol({
              name,
              scopeChain,
              parentId,
              kind: declKeyword === 'const' ? 'constant' : 'variable',
              exported,
              spanNode: declarator,
              signature: `${declKeyword} ${name} = { ... }`,
              modifiers: extractNodeModifiers(node, null, posixRelPath),
              bodyNode: valNode,
            });
            ownerId = sym.id;
          }
          walkObjectLiteralMembers(valNode, [...scopeChain, name], ownerId, exported);
        } else if (scopeChain.length === 0) {
          const rawSig = cleanSignature(
            `${declKeyword} ${sliceOriginal(originalSource, declarator).replace(/;$/, '')}`
          );
          const sig = rawSig.length > 160 ? `${rawSig.slice(0, 157)}...` : rawSig;
          registerSymbol({
            name,
            scopeChain,
            parentId,
            kind: declKeyword === 'const' ? 'constant' : 'variable',
            exported,
            spanNode: declarator,
            signature: sig,
            modifiers: extractNodeModifiers(node, null, posixRelPath),
            bodyNode: declarator,
          });
        }
      }
      return;
    }

    for (const child of node.namedChildren) {
      walkScope(child, scopeChain, parentId, false);
    }
  }

  walkScope(root, [], fileId, false);

  // Collect top-level file-scope expressions (e.g. `bootstrap()`, `new Server()`)
  const fileRawRels = [];
  for (const child of root.namedChildren) {
    if (
      child.type === 'import_statement' ||
      child.type === 'export_statement' ||
      isSeparateSymbolBoundary(child) ||
      child.type === 'lexical_declaration' ||
      child.type === 'variable_declaration' ||
      child.type === 'ambient_declaration'
    ) {
      continue;
    }
    fileRawRels.push(...collectRawRelationships(child, child, null));
  }

  return {
    fileNode,
    symbols,
    containsEdges,
    rawImports,
    localImportBindings,
    localExportedNames,
    reExports,
    fileRawRels,
  };
}
