// Inventory of everything backend/src consumes from the data handle (`Db`).
//
//   node tools/db-surface-inventory.mjs           rewrite the committed artifact
//   node tools/db-surface-inventory.mjs --check   fail when it is stale
//
// A second `Db` driver has to reproduce exactly what the code uses of
// PostgREST, no more and no less, so this lists it: builder methods, options,
// tables, embedded selects, filter strings, RPCs, response fields and the
// error codes branched on. src/__tests__/dbSurfaceInventory.test.ts runs
// --check.
//
// How it works: every production file is parsed and a small flow-insensitive
// interpretation runs to a fixpoint over the whole program. Each expression
// evaluates to a set of tokens: "a query builder", "its response", "the
// response's error", a constant string, or the AST node of a function, object
// or array. Builders are therefore followed through variables, callbacks,
// helper functions and imports, and table names through constants and call
// arguments. What the scan cannot resolve is listed under `unresolved`.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND = resolve(HERE, "..");
const SRC = join(BACKEND, "src");
/** Implements the handle, so what it calls `eq` or `from` is not a use of it. */
const DRIVER = join(SRC, "lib", "db", "postgres");
const JSON_FILE = join(HERE, "db-surface-inventory.json");
const MARKDOWN_FILE = join(HERE, "db-surface-inventory.md");

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

/** The `Db` handle, a builder, a response, its error, that error's message and code. */
const DB = "@db";
const QUERY = "@query";
const RESPONSE = "@response";
const ERROR = "@error";
const MESSAGE = "@message";
const CODE = "@code";
/** A value the scan knows nothing about. */
const UNKNOWN = "?";
/** Constant strings: "=text", or "~text" when a `${hole}` stayed dynamic. */
const isText = (token) => typeof token === "string" && (token[0] === "=" || token[0] === "~");
const isNode = (token) => typeof token === "object";
const MAX_TEXTS = 80;
/** A string rebuilt from itself in a loop would otherwise grow forever. */
const runaway = (value) =>
  value.length > (value[0] === "~" ? 400 : 4000) || (value.length < 160 && /(\S.*?)\1{3}/s.test(value));

const QUERY_VERBS = ["select", "insert", "update", "upsert", "delete"];
const FILTERS = [
  "eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "likeAllOf", "likeAnyOf",
  "ilikeAllOf", "ilikeAnyOf", "regexMatch", "regexIMatch", "is", "isDistinct", "in", "notIn",
  "contains", "containedBy", "rangeGt", "rangeGte", "rangeLt", "rangeLte", "rangeAdjacent",
  "overlaps", "textSearch", "match", "not", "or", "filter",
];
/** Builder methods no other API in this codebase shares: an unattributed call is reported. */
const DISTINCTIVE = new Set(["maybeSingle", "upsert", "eq", "neq", "ilike", "throwOnError", "abortSignal", "single"]);
/** `X.from(...)` that is not a query. */
const NOT_A_HANDLE = new Set(["Array", "Buffer", "Readable", "Uint8Array", "Float32Array", "Set", "Map", "Duplex"]);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const CASTS = new Set(["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSTypeAssertion", "ParenthesizedExpression", "TSInstantiationExpression"]);
const SQLSTATE = /^(?:PGRST[0-9A-Z]{3}|(?:0[0-9A-Z]|2[0-9A-Z]|3[0-9A-Z]|4[0-9A-Z]|5[0-9A-Z]|P0|XX)[0-9A-Z]{3})$/;

// ---------------------------------------------------------------------------
// Program: files, scopes and bindings
// ---------------------------------------------------------------------------

const files = new Map();
let changed = false;
let recording = false;
let cache = new Map();

function add(set, tokens) {
  for (const item of tokens) {
    if (set.has(item)) continue;
    const token = isText(item) && [...set].filter(isText).length >= MAX_TEXTS ? UNKNOWN : item;
    if (!set.has(token)) { set.add(token); changed = true; }
  }
}

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "__tests__" || path === DRIVER ? [] : sourceFiles(path);
      return /\.ts$/.test(entry.name) && !/\.(test|d)\.ts$/.test(entry.name) ? [path] : [];
    });
}

function resolveModule(from, specifier) {
  const base = specifier.startsWith(".") ? resolve(dirname(from), specifier)
    : specifier.startsWith("@/") ? join(SRC, specifier.slice(2)) : null;
  if (!base) return null;
  return [`${base}.ts`, join(base, "index.ts"), base.replace(/\.js$/, ".ts")].find((path) => files.has(path)) ?? null;
}

class Scope {
  constructor(parent) { this.parent = parent; this.names = new Map(); }
  declare(name, extra = {}) {
    let binding = this.names.get(name);
    if (!binding) this.names.set(name, (binding = { name, values: new Set() }));
    return Object.assign(binding, extra);
  }
  find(name) { return this.names.get(name) ?? this.parent?.find(name); }
}

function patternNames(pattern, visit) {
  if (!pattern) return;
  if (pattern.type === "Identifier") visit(pattern);
  else if (pattern.type === "ObjectPattern") pattern.properties.forEach((p) => patternNames(p.type === "RestElement" ? p.argument : p.value, visit));
  else if (pattern.type === "ArrayPattern") pattern.elements.forEach((e) => patternNames(e, visit));
  else if (pattern.type === "AssignmentPattern") patternNames(pattern.left, visit);
  else if (pattern.type === "RestElement") patternNames(pattern.argument, visit);
  else if (pattern.type === "TSParameterProperty") patternNames(pattern.parameter, visit);
}

const children = (node) => Object.entries(node).flatMap(([key, value]) => {
  if (key[0] === "$" || ["loc", "comments", "leadingComments", "trailingComments", "innerComments", "tokens", "extra", "errors"].includes(key)) return [];
  if (Array.isArray(value)) return value.filter((item) => item && typeof item.type === "string");
  return value && typeof value.type === "string" ? [value] : [];
});

/** Declare what a statement introduces into its own scope (hoisted). */
function declareStatement(statement, scope, file) {
  const node = /^Export(Named|Default)Declaration$/.test(statement.type) && statement.declaration ? statement.declaration : statement;
  const exported = node !== statement;
  const publish = (name, binding) => {
    if (exported) file.exports.set(statement.type === "ExportDefaultDeclaration" ? "default" : name, binding);
  };
  if (node.type === "VariableDeclaration") {
    for (const declarator of node.declarations)
      patternNames(declarator.id, (id) => publish(id.name, scope.declare(id.name)));
  } else if (node.type === "FunctionDeclaration" && node.id) {
    const binding = scope.declare(node.id.name);
    binding.values.add(node);
    publish(node.id.name, binding);
  } else if (node.type === "ClassDeclaration" && node.id) {
    publish(node.id.name, scope.declare(node.id.name));
  } else if (node.type === "TSTypeAliasDeclaration") {
    file.types.set(node.id.name, node.typeAnnotation);
  } else if (node.type === "ImportDeclaration") {
    for (const specifier of node.specifiers) {
      const name = specifier.type === "ImportSpecifier" ? (specifier.imported.name ?? specifier.imported.value)
        : specifier.type === "ImportDefaultSpecifier" ? "default" : "*";
      scope.declare(specifier.local.name, { imported: { from: node.source.value, name, file } });
      file.imports.set(specifier.local.name, { from: node.source.value, name });
    }
  }
}

/** Attach a scope to every node that opens one and a binding to every identifier. */
function link(node, scope, file) {
  node.$file = file;
  let inner = scope;
  if (FUNCTIONS.has(node.type)) {
    inner = new Scope(scope);
    node.$returns = new Set();
    node.params.forEach((param) => patternNames(param, (id) => inner.declare(id.name)));
    if (node.id && node.type === "FunctionExpression") inner.declare(node.id.name).values.add(node);
  } else if (["BlockStatement", "Program", "SwitchStatement", "StaticBlock"].includes(node.type)) {
    inner = node.type === "Program" ? scope : new Scope(scope);
    const body = node.type === "SwitchStatement" ? node.cases.flatMap((c) => c.consequent) : node.body;
    body.forEach((statement) => declareStatement(statement, inner, file));
  } else if (/^For(In|Of)?Statement$/.test(node.type)) {
    inner = new Scope(scope);
    const head = node.init ?? node.left;
    if (head?.type === "VariableDeclaration") declareStatement(head, inner, file);
  } else if (node.type === "CatchClause") {
    inner = new Scope(scope);
    patternNames(node.param, (id) => inner.declare(id.name).values.add(UNKNOWN));
  }
  if (node.type === "Identifier") node.$binding = inner.find(node.name);
  node.$children = children(node);
  for (const child of node.$children) { child.$parent = node; link(child, inner, file); }
}

function exportedBinding(path, name, seen = new Set()) {
  const file = files.get(path);
  if (!file || seen.has(`${path}#${name}`)) return null;
  seen.add(`${path}#${name}`);
  if (file.exports.has(name)) return file.exports.get(name);
  for (const statement of file.ast.program.body) {
    if (statement.type === "ExportNamedDeclaration") {
      const match = statement.specifiers.find((s) => (s.exported.name ?? s.exported.value) === name);
      if (!match) continue;
      const local = match.local.name ?? match.local.value;
      if (!statement.source) {
        const binding = file.scope.find(local);
        if (!binding?.imported) return binding ?? null;
        const target = resolveModule(path, binding.imported.from);
        return target ? exportedBinding(target, binding.imported.name, seen) : null;
      }
      const target = resolveModule(path, statement.source.value);
      return target ? exportedBinding(target, local, seen) : null;
    }
    if (statement.type === "ExportAllDeclaration") {
      const target = resolveModule(path, statement.source.value);
      const found = target && exportedBinding(target, name, seen);
      if (found) return found;
    }
  }
  return null;
}

/** String-literal unions an annotation spells out, through local and imported aliases. */
function literalTypes(type, file, depth = 0) {
  if (!type || depth > 6) return null;
  if (type.type === "TSTypeAnnotation") return literalTypes(type.typeAnnotation, file, depth);
  if (type.type === "TSLiteralType") return type.literal.type === "StringLiteral" ? [type.literal.value] : null;
  if (type.type === "TSUnionType") {
    const parts = type.types.filter((t) => !["TSUndefinedKeyword", "TSNullKeyword"].includes(t.type)).map((t) => literalTypes(t, file, depth + 1));
    return parts.every(Boolean) ? parts.flat() : null;
  }
  const name = type.type === "TSTypeReference" ? type.typeName.name : null;
  if (!name) return null;
  if (file.types.has(name)) return literalTypes(file.types.get(name), file, depth + 1);
  const source = file.imports.get(name);
  const target = source && resolveModule(file.path, source.from);
  return target ? literalTypes(files.get(target).types.get(source.name), files.get(target), depth + 1) : null;
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

const found = {
  handle: new Map(), methods: new Map(), options: new Map(), tables: new Map(), selects: new Map(), selected: new Map(), embeds: new Map(),
  filterTargets: new Map(), filterStrings: new Map(), conflicts: new Map(), rpcs: new Map(),
  response: new Map(), errorFields: new Map(), codes: new Map(), messages: new Map(), unresolved: new Map(),
};

/** Select calls to match with their tables once the walk is over; doing it on the way changes what the walk resolves. */
const selectCalls = [];

const place = (node) => `${node.$file.name}:${node.loc.start.line}`;
const text = (node) => node.$file.source.slice(node.start, node.end).replace(/\s+/g, " ");
const short = (value) => (value.length > 110 ? `${value.slice(0, 107)}...` : value);

function tally(map, key, node) {
  if (!recording) return;
  const entry = map.get(key) ?? { count: 0, files: new Set() };
  entry.count += 1;
  entry.files.add(node.$file.name);
  map.set(key, entry);
}

function unresolved(kind, node, detail = text(node)) {
  if (recording) found.unresolved.set(`${kind}|${place(node)}|${detail}`, { kind, at: place(node), detail: short(detail) });
}

/** Constant strings in a token set; `complete` when nothing else can reach it. */
function texts(tokens) {
  const values = [...tokens].filter(isText);
  return {
    values: values.map((token) => token.slice(1)),
    complete: values.length > 0 && !tokens.has(UNKNOWN) && values.every((token) => token[0] === "="),
  };
}

/** PostgREST ignores whitespace outside quotes; so does the inventory. */
const compact = (value) => value.replace(/\$\{[^}]*\}|\s+/g, (m) => (m[0] === "$" ? m : ""));

/** The table(s) at the root of a call chain, for resolving an embed's foreign key. */
function rootTables(call) {
  let node = call;
  while (node) {
    if (CASTS.has(node.type)) node = node.expression;
    else if (/MemberExpression$/.test(node.type)) node = node.object;
    else if (/CallExpression$/.test(node.type)) {
      if (node.callee.property?.name === "from") return texts(ev(node.arguments[0])).values;
      node = node.callee;
    } else return ["(untraced)"];
  }
  return ["(untraced)"];
}

function recordCall(method, call) {
  tally(found.methods, method, call);
  const [first, second, third, ...rest] = callArguments(call);
  const payload = ["insert", "update", "upsert", "match"].includes(method) ? first : null;
  for (const argument of [first, second, third, ...rest]) {
    if (!argument || argument === payload) continue;
    for (const token of argument.tokens) {
      if (!isNode(token) || token.type !== "ObjectExpression") continue;
      for (const [key, value] of token.$fields) {
        const resolved = texts(value.tokens);
        for (const item of resolved.values.length ? resolved.values : [value.source]) {
          if (key === "onConflict") tally(found.conflicts, item, call);
          else tally(found.options, `${method}.${key}=${item}`, call);
        }
      }
    }
  }
  const { values, complete } = texts(first?.tokens ?? new Set());
  if (method === "select") {
    if (!first) return tally(found.selects, "", call);
    if (!complete) unresolved("select columns", first.node);
    for (const value of values) {
      tally(found.selects, compact(value), call);
      if (value.includes("(")) for (const table of rootTables(call)) tally(found.embeds, `${table}: ${compact(value)}`, call);
      if (recording) selectCalls.push([call, compact(value)]);
    }
  } else if (method === "or") {
    // The shape is what matters: `${holes}` carry values, not structure.
    if (!values.length) unresolved("or() filter", first.node);
    for (const value of values) tally(found.filterStrings, `or(${compact(value)})`, call);
  } else if (FILTERS.includes(method) || method === "order") {
    if (!complete) unresolved(`${method}() column`, first?.node ?? call);
    for (const value of values) {
      if (/[^A-Za-z0-9_]/.test(value)) tally(found.filterTargets, `${method}(${value})`, call);
      if (method !== "not" && method !== "filter") continue;
      const operator = texts(second.tokens);
      if (!operator.complete) unresolved(`${method}() operator`, second.node);
      const operand = texts(third.tokens);
      const shown = operand.complete ? operand.values : [third.node.type === "SpreadElement" ? "${value}" : text(third.node)];
      for (const op of operator.values)
        for (const item of shown) tally(found.filterStrings, `${method}(${value}, ${op}, ${item})`, call);
    }
  }
}

function recordRpc(call) {
  tally(found.handle, "rpc", call);
  const names = texts(ev(call.arguments[0]));
  if (!names.complete) unresolved("rpc name", call.arguments[0]);
  const keys = new Set();
  let known = !call.arguments[1];
  for (const token of call.arguments[1] ? ev(call.arguments[1]) : [])
    if (isNode(token) && token.type === "ObjectExpression") {
      known = !token.$open;
      for (const key of token.$fields.keys()) keys.add(key);
    }
  if (!known) unresolved("rpc arguments", call.arguments[1]);
  if (!recording) return;
  for (const name of names.values) {
    const entry = found.rpcs.get(name) ?? { count: 0, args: new Set(), files: new Set() };
    entry.count += 1;
    keys.forEach((key) => entry.args.add(key));
    entry.files.add(call.$file.name);
    found.rpcs.set(name, entry);
  }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** One entry per positional argument; a spread tuple counts as its items. */
function callArguments(call) {
  return call.arguments.flatMap((node) => {
    if (node.type !== "SpreadElement") return [{ node, tokens: ev(node) }];
    const spread = [...ev(node.argument)];
    const width = spread[0]?.$items?.length;
    if (!width || spread.some((token) => token.$items?.length !== width))
      return [{ node, tokens: new Set(spread.flatMap((t) => (isNode(t) && t.$elements ? [...t.$elements] : [UNKNOWN]))) }];
    return Array.from({ length: width }, (_, index) => ({ node, tokens: new Set(spread.flatMap((token) => [...token.$items[index]])) }));
  });
}

const settle = (tokens) => new Set([...tokens].map((token) => (token === QUERY ? RESPONSE : token)));

function elements(token, index) {
  if (typeof index === "number" && token.$items?.[index]) return token.$items[index];
  return token.$elements ?? new Set([UNKNOWN]);
}

/** Tokens of `tokens[name]`, recording reads of responses and errors. */
function property(tokens, name, node) {
  const result = new Set();
  for (const token of tokens) {
    if (token === RESPONSE) {
      if (name === "then" || name === "catch" || name === "finally") continue;
      tally(found.response, name, node);
      result.add(name === "error" ? ERROR : UNKNOWN);
    } else if (token === ERROR) {
      tally(found.errorFields, name, node);
      result.add(name === "message" ? MESSAGE : name === "code" ? CODE : UNKNOWN);
    } else if (token === DB) {
      if (name !== "from" && name !== "rpc") tally(found.handle, name, node);
      result.add(UNKNOWN);
    } else if (isNode(token) && token.$fields) {
      const field = token.$fields.get(name);
      if (field) field.tokens.forEach((t) => result.add(t));
      if (!field && token.$open) result.add(UNKNOWN);
    } else if (isNode(token) && token.$module) {
      const binding = exportedBinding(token.$module, name);
      if (binding) bindingValues(binding).forEach((t) => result.add(t));
      else result.add(UNKNOWN);
    } else if (isNode(token) && token.$elements) {
      if (/^\d+$/.test(name)) elements(token, Number(name)).forEach((t) => result.add(t));
      else result.add(UNKNOWN);
    } else result.add(UNKNOWN);
  }
  return result;
}

function bindingValues(binding) {
  if (binding?.imported) {
    const { from, name, file } = binding.imported;
    const target = resolveModule(file.path, from);
    if (!target) return new Set([UNKNOWN]);
    if (name === "*") return new Set([(binding.$namespace ??= { $module: target })]);
    const exported = exportedBinding(target, name);
    return exported ? bindingValues(exported) : new Set([UNKNOWN]);
  }
  return binding ? binding.values : new Set([UNKNOWN]);
}

const isHandle = (annotation) =>
  annotation?.typeAnnotation?.type === "TSTypeReference" && annotation.typeAnnotation.typeName.name === "Db";

function annotated(pattern) {
  const annotation = pattern.typeAnnotation;
  if (!annotation) return null;
  if (isHandle(annotation)) return new Set([DB]);
  const literals = literalTypes(annotation, pattern.$file);
  return literals && new Set(literals.map((value) => `=${value}`));
}

function bind(pattern, tokens) {
  if (!pattern) return;
  if (pattern.type === "Identifier") {
    if (pattern.$binding) add(pattern.$binding.values, annotated(pattern) ?? tokens);
  } else if (pattern.type === "AssignmentPattern") {
    bind(pattern.left, new Set([...tokens, ...ev(pattern.right)]));
  } else if (pattern.type === "ObjectPattern") {
    for (const item of pattern.properties) {
      if (item.type === "RestElement") bind(item.argument, tokens);
      else bind(item.value, item.computed ? new Set([UNKNOWN]) : property(tokens, item.key.name ?? String(item.key.value), item));
    }
  } else if (pattern.type === "ArrayPattern") {
    pattern.elements.forEach((element, index) => {
      const values = new Set();
      for (const token of tokens) (isNode(token) && token.$elements ? elements(token, index) : [UNKNOWN]).forEach((t) => values.add(t));
      bind(element, values);
    });
  } else if (pattern.type === "RestElement") {
    bind(pattern.argument, new Set([UNKNOWN]));
  } else if (pattern.type === "TSParameterProperty") {
    bind(pattern.parameter, tokens);
  } else if (/MemberExpression$/.test(pattern.type) && !pattern.computed) {
    for (const token of ev(pattern.object))
      if (isNode(token) && token.$fields) addField(token, pattern.property.name, tokens, pattern);
  }
}

function addField(object, name, tokens, node) {
  const field = object.$fields.get(name) ?? { tokens: new Set(), source: short(text(node)) };
  object.$fields.set(name, field);
  add(field.tokens, tokens);
}

/** Call every function among `tokens` with `args`; returns what they return. */
function invoke(tokens, args, node) {
  const result = new Set();
  let known = false;
  for (const token of tokens) {
    if (!isNode(token) || !FUNCTIONS.has(token.type)) continue;
    known = true;
    token.params.forEach((param, index) => {
      if (param.type === "RestElement") return bind(param, new Set([UNKNOWN]));
      const given = args[index];
      const missing = param.type === "AssignmentPattern" ? new Set() : new Set([UNKNOWN]);
      bind(param, given ?? missing);
    });
    // A function declared to return a `Db` does, whichever driver it picks.
    const returned = isHandle(token.returnType) ? new Set([DB]) : token.$returns;
    for (const value of token.async ? settle(returned) : returned) result.add(value);
  }
  if (!known) { args.forEach((arg) => escape(arg)); result.add(UNKNOWN); }
  else if (tokens.has(UNKNOWN) && node) result.add(UNKNOWN);
  return result;
}

/** A callback handed to code the scan cannot see is called with unknown arguments. */
function escape(tokens) {
  for (const token of tokens)
    if (isNode(token) && FUNCTIONS.has(token.type)) token.params.forEach((param) => bind(param, new Set([UNKNOWN])));
}

function list(node, items) {
  node.$elements ??= new Set();
  items.forEach((item) => add(node.$elements, item));
  return new Set([node]);
}

/** Every concatenation of the two sides' strings; a dynamic side becomes a `${hole}`. */
function concatenate(left, right) {
  if (![...left.tokens, ...right.tokens].some((token) => isText(token) || token === MESSAGE)) return new Set([UNKNOWN]);
  const result = new Set();
  const side = (tokens, source) => {
    const values = [...tokens].filter(isText);
    if (values.length && !tokens.has(UNKNOWN)) return values;
    return [...values, `~\${${short(text(source))}}`];
  };
  for (const a of side(left.tokens, left.node))
    for (const b of side(right.tokens, right.node)) {
      const joined = `${a[0] === "~" || b[0] === "~" ? "~" : "="}${a.slice(1)}${b.slice(1)}`;
      if (result.size >= MAX_TEXTS || runaway(joined)) return new Set([UNKNOWN]);
      result.add(joined);
    }
  if (left.tokens.has(MESSAGE) || right.tokens.has(MESSAGE)) result.add(MESSAGE);
  return result;
}

function callMember(node, callee) {
  const name = callee.computed ? null : callee.property.name;
  const receiver = ev(callee.object);
  const args = callArguments(node).map((argument) => argument.tokens);
  const result = new Set();

  if (name === "from" || name === "rpc") {
    const root = callee.object;
    const outside = (root.type === "Identifier" && NOT_A_HANDLE.has(root.name)) || root.property?.name === "storage";
    const own = [...receiver].some((token) => isNode(token) && token.$fields?.has(name));
    if (!outside && !own) {
      if (name === "rpc") recordRpc(node);
      else {
        tally(found.handle, "from", node);
        const tables = texts(args[0] ?? new Set());
        if (!tables.complete) unresolved("table", node.arguments[0] ?? node);
        tables.values.forEach((table) => tally(found.tables, table, node));
      }
      return new Set([QUERY]);
    }
  }

  if (name === "then") {
    const values = settle(receiver);
    if (args[0]) invoke(args[0], [values], node).forEach((t) => result.add(t));
    if (args[1]) invoke(args[1], [new Set([UNKNOWN])], node);
    return settle(result);
  }
  if (name === "catch" || name === "finally") {
    if (args[0]) invoke(args[0], [new Set([UNKNOWN])], node).forEach((t) => result.add(t));
    settle(receiver).forEach((t) => result.add(t));
    return result;
  }
  if (receiver.has(QUERY)) {
    if (name) recordCall(name, node);
    else unresolved("computed builder method", node);
    result.add(QUERY);
    if (receiver.size === 1) return result;
  } else if (DISTINCTIVE.has(name) && !receiver.has(DB)) {
    unresolved("builder method on an untraced receiver", node, `.${name}() on ${text(callee.object)}`);
  }

  if (receiver.has(MESSAGE) && ["toLowerCase", "trim", "toUpperCase"].includes(name)) return new Set([MESSAGE]);
  if (receiver.has(MESSAGE) && ["includes", "startsWith", "endsWith", "match"].includes(name)) recordMessage(node.arguments[0], node);
  if (name === "test" && args[0]?.has(MESSAGE)) recordMessage(callee.object, node);
  if (name === "test" && args[0]?.has(CODE) && callee.object.type === "RegExpLiteral") tally(found.codes, text(callee.object), node);

  if (callee.object.type === "Identifier" && !callee.object.$binding) {
    if (callee.object.name === "Promise" && ["all", "allSettled", "race", "any", "resolve"].includes(name)) {
      if (name === "resolve") return settle(args[0] ?? new Set([UNKNOWN]));
      const items = [];
      for (const token of args[0] ?? []) {
        if (!isNode(token) || !token.$elements) { result.add(UNKNOWN); continue; }
        items.push(settle(token.$elements));
        if (token.$items && args[0].size === 1) node.$items = token.$items.map(settle);
      }
      if (name === "race" || name === "any") return new Set(items.flatMap((item) => [...item]).concat(UNKNOWN));
      return new Set([...list(node, items), ...result]);
    }
    if (callee.object.name === "Object" && ["assign", "freeze", "create"].includes(name)) {
      args.forEach((arg) => arg.forEach((t) => result.add(t)));
      return result;
    }
    if (callee.object.name === "Object" && ["values", "entries", "keys"].includes(name)) {
      for (const token of args[0] ?? []) {
        if (!isNode(token) || !token.$fields) { result.add(UNKNOWN); continue; }
        const values = new Set([...token.$fields.values()].flatMap((field) => [...field.tokens]));
        const keys = new Set([...token.$fields.keys()].map((key) => `=${key}`));
        if (name === "entries") {
          node.$pair ??= { type: "Pair", $elements: new Set(), $items: [new Set(), new Set()] };
          add(node.$pair.$items[0], keys); add(node.$pair.$items[1], values);
          list(node, [new Set([node.$pair])]).forEach((t) => result.add(t));
        } else list(node, [name === "keys" ? keys : values]).forEach((t) => result.add(t));
      }
      return result;
    }
  }

  let handled = false;
  for (const token of receiver) {
    if (isNode(token) && token.$elements) {
      handled = true;
      const items = token.$elements;
      if (["map", "flatMap"].includes(name)) {
        const mapped = invoke(args[0] ?? new Set(), [items], node);
        const flat = new Set([...mapped].flatMap((t) => (name === "flatMap" && isNode(t) && t.$elements ? [...t.$elements] : [t])));
        list(node, [flat]).forEach((t) => result.add(t));
      } else if (["filter", "sort", "forEach", "some", "every", "find", "findLast"].includes(name)) {
        invoke(args[0] ?? new Set(), [items, items], node);
        if (name === "find" || name === "findLast") items.forEach((t) => result.add(t));
        else if (name === "filter" || name === "sort") result.add(token);
      } else if (name === "push" || name === "unshift" || name === "concat") {
        args.forEach((arg) => add(items, name === "concat" ? [...arg].flatMap((t) => (isNode(t) && t.$elements ? [...t.$elements] : [t])) : arg));
        result.add(token);
      } else if (["slice", "reverse", "toSorted", "flat"].includes(name)) {
        const flat = name === "flat" ? new Set([...items].flatMap((t) => (isNode(t) && t.$elements ? [...t.$elements] : [t]))) : null;
        (flat ? list(node, [flat]) : [token]).forEach((t) => result.add(t));
      } else if (name === "join") {
        const joined = joinItems(token, node.arguments[0]?.value ?? ",");
        result.add(joined);
      } else handled = false;
    }
  }
  if (handled) return result;

  const target = name === null ? new Set([UNKNOWN]) : property(new Set([...receiver].filter((t) => t !== QUERY)), name, node);
  invoke(target, args, node).forEach((t) => result.add(t));
  return result;
}

function joinItems(token, separator) {
  if (!token.$items) return UNKNOWN;
  const parts = token.$items.map((item) => [...item]);
  return parts.every((item) => item.length === 1 && isText(item[0]) && item[0][0] === "=")
    ? `=${parts.map((item) => item[0].slice(1)).join(separator)}` : UNKNOWN;
}

function recordMessage(argument, node) {
  if (!argument) return;
  const values = texts(ev(argument));
  for (const value of values.values.length ? values.values : [text(argument)]) tally(found.messages, value, node);
}

function ev(node) {
  if (!node) return new Set();
  const known = cache.get(node);
  if (known) return known;
  cache.set(node, new Set()); // a cycle contributes nothing this pass
  const value = compute(node);
  cache.set(node, value);
  return value;
}

function compute(node) {
  if (CASTS.has(node.type)) return ev(node.expression);
  switch (node.type) {
    case "StringLiteral": return new Set([`=${node.value}`]);
    case "TemplateLiteral": {
      let tokens = new Set([`=${node.quasis[0].value.cooked}`]);
      node.expressions.forEach((expression, index) => {
        tokens = concatenate({ tokens, node }, { tokens: ev(expression), node: expression });
        const tail = node.quasis[index + 1].value.cooked;
        tokens = new Set([...tokens].map((token) => (isText(token) ? token + tail : token)));
      });
      return tokens;
    }
    case "BinaryExpression": {
      if (node.operator !== "+") { ev(node.left); ev(node.right); return new Set([UNKNOWN]); }
      return concatenate({ tokens: ev(node.left), node: node.left }, { tokens: ev(node.right), node: node.right });
    }
    case "Identifier":
      return node.name === "undefined" ? new Set() : bindingValues(node.$binding);
    case "NullLiteral": return new Set();
    case "ObjectExpression": {
      node.$fields ??= new Map();
      for (const item of node.properties) {
        if (item.type === "SpreadElement") {
          const spread = [...ev(item.argument)];
          for (const token of spread) {
            if (isNode(token) && token.$fields) {
              for (const [key, field] of token.$fields) addField(node, key, field.tokens, item);
              if (token.$open) node.$open = true;
            } else if (token === RESPONSE || token === ERROR) {
              // `{ ...result }` keeps the fields; reads after it are not followed.
              node.$open = true;
            } else node.$open = true;
          }
        } else if (item.computed) node.$open = true;
        else {
          const key = item.key.name ?? String(item.key.value);
          addField(node, key, item.type === "ObjectMethod" ? new Set([item]) : ev(item.value), item.value ?? item);
        }
      }
      return new Set([node]);
    }
    case "ArrayExpression": {
      const items = node.elements.map((element) => {
        if (!element) return new Set();
        if (element.type !== "SpreadElement") return ev(element);
        return new Set([...ev(element.argument)].flatMap((t) => (isNode(t) && t.$elements ? [...t.$elements] : [UNKNOWN])));
      });
      if (!node.elements.some((element) => element?.type === "SpreadElement")) node.$items = items;
      return list(node, items);
    }
    case "FunctionExpression": case "ArrowFunctionExpression": return new Set([node]);
    case "ConditionalExpression": ev(node.test); return new Set([...ev(node.consequent), ...ev(node.alternate)]);
    case "LogicalExpression":
      return node.operator === "&&" ? (ev(node.left), ev(node.right)) : new Set([...ev(node.left), ...ev(node.right)]);
    case "SequenceExpression": return node.expressions.map(ev).at(-1);
    case "AwaitExpression": return settle(ev(node.argument));
    case "AssignmentExpression": {
      const value = node.operator === "+=" ? concatenate({ tokens: ev(node.left), node: node.left }, { tokens: ev(node.right), node: node.right }) : ev(node.right);
      if (/MemberExpression$/.test(node.left.type) && ev(node.left.object).has(QUERY)) unresolved("builder method replaced", node);
      else if (/Pattern$|^Identifier$|MemberExpression$/.test(node.left.type)) bind(node.left, value);
      return value;
    }
    case "MemberExpression": case "OptionalMemberExpression": {
      const object = ev(node.object);
      const called = /CallExpression$/.test(node.$parent?.type) && node.$parent.callee === node;
      const assigned = node.$parent?.type === "AssignmentExpression" && node.$parent.left === node;
      if (object.has(QUERY) && !called && !assigned) unresolved("builder method referenced without a call", node.$parent ?? node);
      if (node.computed) {
        const key = texts(ev(node.property));
        const result = new Set();
        for (const token of object) {
          if (isNode(token) && token.$elements) elements(token).forEach((t) => result.add(t));
          else if (isNode(token) && token.$fields && key.complete) property(new Set([token]), key.values[0], node).forEach((t) => result.add(t));
          else if (isNode(token) && token.$fields) for (const field of token.$fields.values()) field.tokens.forEach((t) => result.add(t));
          else result.add(UNKNOWN);
        }
        if (isNode([...object][0]) && key.values.length > 1)
          for (const value of key.values) property(object, value, node).forEach((t) => result.add(t));
        return result;
      }
      return called && object.has(QUERY) ? new Set([UNKNOWN]) : property(object, node.property.name, node);
    }
    case "CallExpression": case "OptionalCallExpression": {
      let callee = node.callee;
      while (CASTS.has(callee.type)) callee = callee.expression;
      if (callee.type === "Import" || node.type === "ImportExpression") return new Set([UNKNOWN]);
      if (/MemberExpression$/.test(callee.type)) return callMember(node, callee);
      return invoke(ev(callee), callArguments(node).map((argument) => argument.tokens), node);
    }
    case "ImportExpression": {
      const target = node.source.type === "StringLiteral" && resolveModule(node.$file.path, node.source.value);
      return target ? new Set([(node.$namespace ??= { $module: target })]) : new Set([UNKNOWN]);
    }
    case "NewExpression": {
      const args = node.arguments.map(ev);
      if (node.callee.name === "Set" && args[0]) return list(node, [...args[0]].filter((t) => isNode(t) && t.$elements).map((t) => t.$elements));
      args.forEach(escape);
      return new Set([UNKNOWN]);
    }
    default: return new Set([UNKNOWN]);
  }
}

const STATEMENTS = {
  VariableDeclarator(node) {
    if (node.init) bind(node.id, ev(node.init));
    else if (node.id.type === "Identifier" && node.id.typeAnnotation && node.id.$binding) add(node.id.$binding.values, annotated(node.id) ?? []);
  },
  ForOfStatement(node) {
    const values = new Set();
    for (const token of ev(node.right)) (isNode(token) && token.$elements ? token.$elements : [UNKNOWN]).forEach((t) => values.add(t));
    bind(node.left.type === "VariableDeclaration" ? node.left.declarations[0].id : node.left, node.await ? settle(values) : values);
  },
  ReturnStatement(node) {
    let owner = node.$parent;
    while (owner && !FUNCTIONS.has(owner.type)) owner = owner.$parent;
    if (owner) add(owner.$returns, ev(node.argument));
  },
};

/** SQLSTATE and PostgREST codes compared, switched on, or held in a lookup. */
function recordCode(node) {
  if (node.type !== "StringLiteral" || !SQLSTATE.test(node.value)) return;
  const parent = node.$parent;
  const compared = parent.type === "BinaryExpression" && /^[!=]==?$/.test(parent.operator);
  if (compared || parent.type === "SwitchCase" || parent.type === "ArrayExpression") return tally(found.codes, node.value, node);
  if (parent.type === "VariableDeclarator") return tally(found.codes, node.value, node);
  unresolved("error code outside a comparison", node, `${node.value} in ${text(parent)}`);
}

function walk(node) {
  if (/Expression$|^Identifier$|Literal$/.test(node.type)) {
    // Property names and binding positions are not reads.
    const parent = node.$parent;
    const named = node.type === "Identifier" && parent &&
      ((/MemberExpression$/.test(parent.type) && parent.property === node && !parent.computed) || (parent.type === "ObjectProperty" && parent.key === node && !parent.computed));
    if (!named) ev(node);
  }
  STATEMENTS[node.type]?.(node);
  if (FUNCTIONS.has(node.type)) {
    // `Db` and literal-union annotations hold whoever the caller is.
    node.params.forEach((param) => { if (annotated(param.left ?? param)) bind(param, new Set()); });
    if (node.type === "ArrowFunctionExpression" && node.body.type !== "BlockStatement") add(node.$returns, ev(node.body));
  }
  if (recording) recordCode(node);
  node.$children.forEach((child) => { if (!/^TS(?!As|NonNull|Satisfies|TypeAssertion|Instantiation|ParameterProperty)/.test(child.type)) walk(child); });
}

// ---------------------------------------------------------------------------
// Run and render
// ---------------------------------------------------------------------------

for (const path of sourceFiles(SRC)) {
  const source = readFileSync(path, "utf8");
  files.set(path, {
    path, source, name: relative(BACKEND, path).split(sep).join("/"),
    ast: parse(source, { sourceType: "module", plugins: ["typescript"], sourceFilename: path }),
    exports: new Map(), types: new Map(), imports: new Map(), scope: new Scope(),
  });
}
for (const file of files.values()) link(file.ast.program, file.scope, file);

let passes = 0;
do {
  if (++passes > 60) throw new Error("the inventory scan did not reach a fixpoint");
  changed = false;
  cache = new Map();
  for (const file of files.values()) walk(file.ast.program);
} while (changed);
recording = true;
cache = new Map();
for (const file of files.values()) walk(file.ast.program);
for (const [call, columns] of selectCalls)
  for (const table of rootTables(call)) tally(found.selected, `${table}: ${columns}`, call);

const sorted = (map, value) => Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, entry]) => [key, value(entry)]));
const counts = (map) => sorted(map, (entry) => entry.count);
const isSpecial = (columns) => /[(:!]|->/.test(columns);
const pick = (map, test) => new Map([...map].filter(([key]) => test(key)));
const relationFilter = (key) => /\((?:[a-z_]+)\.[a-z_]/i.test(key);

const inventory = {
  generatedBy: "backend/tools/db-surface-inventory.mjs",
  handleMembers: counts(found.handle),
  builderMethods: {
    verbs: counts(pick(found.methods, (name) => QUERY_VERBS.includes(name))),
    filters: counts(pick(found.methods, (name) => FILTERS.includes(name))),
    modifiers: counts(pick(found.methods, (name) => !QUERY_VERBS.includes(name) && !FILTERS.includes(name))),
  },
  options: counts(found.options),
  onConflictTargets: counts(found.conflicts),
  tables: counts(found.tables),
  selects: {
    distinct: found.selects.size,
    withoutColumns: found.selects.get("")?.count ?? 0,
    star: found.selects.get("*")?.count ?? 0,
    embedded: sorted(found.embeds, (entry) => [...entry.files].sort()),
    otherSpecial: sorted(pick(found.selects, (columns) => isSpecial(columns) && !columns.includes("(")), (entry) => [...entry.files].sort()),
    // The direct driver's tests compile every one of these and run it through both drivers.
    byTable: Object.keys(counts(found.selected)),
  },
  relationFilters: sorted(pick(found.filterTargets, relationFilter), (entry) => [...entry.files].sort()),
  jsonPathOrOtherFilterTargets: sorted(pick(found.filterTargets, (key) => !relationFilter(key)), (entry) => [...entry.files].sort()),
  filterStrings: sorted(found.filterStrings, (entry) => [...entry.files].sort()),
  rpcs: sorted(found.rpcs, (entry) => ({ calls: entry.count, args: [...entry.args].sort() })),
  responseFields: counts(found.response),
  errorFields: counts(found.errorFields),
  errorCodes: sorted(found.codes, (entry) => [...entry.files].sort()),
  errorMessageMatches: sorted(found.messages, (entry) => [...entry.files].sort()),
  unresolved: [...found.unresolved.values()].sort((a, b) => {
    const key = (item) => { const [file, line] = item.at.split(":"); return `${item.kind}|${file}|${line.padStart(6, "0")}|${item.detail}`; };
    return key(a) < key(b) ? -1 : 1;
  }),
};

function markdown() {
  const code = (value) => `\`${String(value).replace(/[\\|]/g, "\\$&")}\``;
  const total = (record) => Object.values(record).reduce((sum, n) => sum + n, 0);
  const inline = (record) => Object.entries(record).map(([key, n]) => `${code(key)} ${n}`).join(", ") || "none";
  const bullets = (record) => Object.entries(record).map(([key, where]) => `- ${code(key)}: ${where.join(", ")}`).join("\n") || "- none";
  const { verbs, filters, modifiers } = inventory.builderMethods;
  return `# Data-handle surface

Generated by \`npm run inventory:db --prefix backend\`; do not edit. Full detail, including every table and RPC signature, is in [db-surface-inventory.json](db-surface-inventory.json).

Counts are call sites in non-test \`backend/src\`. A helper that runs one query for several tables is one call site and counts once per table.

- Handle members: ${inline(inventory.handleMembers)}
- Verbs (${total(verbs)}): ${inline(verbs)}
- Filters (${total(filters)}): ${inline(filters)}
- Modifiers (${total(modifiers)}): ${inline(modifiers)}
- Tables: ${Object.keys(inventory.tables).length}; RPCs: ${Object.keys(inventory.rpcs).length}; distinct select strings: ${inventory.selects.distinct} (${code("select()")} ${inventory.selects.withoutColumns}, ${code('select("*")')} ${inventory.selects.star})
- Response fields read: ${inline(inventory.responseFields)}
- Error fields read: ${inline(inventory.errorFields)}

## Options

${Object.entries(inventory.options).map(([key, n]) => `- ${code(key)} ${n}`).join("\n")}

\`onConflict\` targets: ${inline(inventory.onConflictTargets)}

## Selects that embed a relation

${bullets(inventory.selects.embedded)}

## Other selects with aliases, casts or JSON paths

${bullets(inventory.selects.otherSpecial)}

## Filters on an embedded relation

${bullets(inventory.relationFilters)}

## Filters and orders on a JSON path

${bullets(inventory.jsonPathOrOtherFilterTargets)}

## \`or()\`, \`not()\` and \`filter()\` arguments

\`\${...}\` marks a value filled in at run time.

${bullets(inventory.filterStrings)}

## Error codes branched on

${bullets(inventory.errorCodes)}

## Error message text matched

${bullets(inventory.errorMessageMatches)}

## Unresolved

Cases the static scan cannot settle; read the code there.

${inventory.unresolved.map((item) => `- ${item.kind}, ${item.at}: ${code(item.detail)}`).join("\n") || "- none"}
`;
}

const outputs = [[JSON_FILE, `${JSON.stringify(inventory, null, 2)}\n`], [MARKDOWN_FILE, markdown()]];
if (process.argv.includes("--check")) {
  // A line number that moved is not a change of surface; anything else is.
  const comparable = (value) => value.replace(/(src\/[\w./-]+\.ts):\d+/g, "$1");
  const stale = outputs.filter(([path, content]) => !existsSync(path) || comparable(readFileSync(path, "utf8")) !== comparable(content));
  if (stale.length) {
    console.error(`${stale.map(([path]) => relative(BACKEND, path)).join(" and ")} no longer match the code.\nRun: npm run inventory:db --prefix backend`);
    process.exitCode = 1;
  }
} else {
  for (const [path, content] of outputs) writeFileSync(path, content);
  console.log(`${files.size} files, ${passes} passes, ${inventory.unresolved.length} unresolved`);
}
