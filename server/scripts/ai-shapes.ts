// @ts-nocheck — a dev-time generator driving the TypeScript compiler API from web/node_modules
// Regenerates server/src/ai/shapes.generated.ts: for every API route, the fields its body and query accept,
// read from the TypeScript source of the domain function the route calls. The AI accountant's operation catalog
// shows these to the model, so it fills a form the way the screen does instead of guessing field names.
//   node server/scripts/ai-shapes.ts
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('../../web/node_modules/typescript/lib/typescript.js') as typeof import('typescript');
const root = fileURLToPath(new URL('../', import.meta.url));
const appFile = root + 'src/http/app.ts';
const program = ts.createProgram([appFile], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  allowImportingTsExtensions: true, noEmit: true, strict: true, skipLibCheck: true });
const checker = program.getTypeChecker();
const source = program.getSourceFile(appFile)!;

const isCall = (n: ts.Node, name: string) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name;
const isBody = (n: ts.Node) => isCall(n, 'b');
const isQuery = (n: ts.Node) => isCall(n, 'q');

// A compact structural rendering of a type: { a: number; b?: string; lines: { x: number }[] }
function shape(type: ts.Type, depth = 0, seen = new Set<ts.Type>()): string {
  if (type.flags & ts.TypeFlags.Any) return 'any';
  if (type.isUnion()) {
    const parts = type.types.filter((t) => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
    const lits = parts.every((t) => t.isStringLiteral() || t.isNumberLiteral() || (t.flags & ts.TypeFlags.BooleanLiteral));
    if (lits) return [...new Set(parts.map((t) => checker.typeToString(t)))].join('|');
    return [...new Set(parts.map((t) => shape(t, depth, seen)))].join(' | ');
  }
  if (checker.isArrayType(type)) return shape(checker.getTypeArguments(type as ts.TypeReference)[0], depth, seen) + '[]';
  const props = checker.getPropertiesOfType(type);
  if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || !props.length || type.getCallSignatures().length) return checker.typeToString(type);
  const str = checker.typeToString(type);
  if (/^(Date|Buffer|Promise<|Map<|Set<)/.test(str)) return str;
  if (depth > 3 || seen.has(type)) return '{…}';
  seen.add(type);
  const fields = props.slice(0, 60).map((p) => {
    const decl = p.valueDeclaration ?? p.declarations?.[0];
    const t = decl ? checker.getTypeOfSymbolAtLocation(p, decl) : checker.getDeclaredTypeOfSymbol(p);
    const optional = (p.flags & ts.SymbolFlags.Optional) !== 0;
    return `${p.name}${optional ? '?' : ''}: ${shape(t, depth + 1, seen)}`;
  });
  seen.delete(type);
  return `{ ${fields.join('; ')} }`;
}

// When a domain function types its input as any, list the fields it reads from that parameter, including the
// fields of each element when it walks an array field (for … of input.lines, input.lines.map((l) => l.qty)).
const ITER = new Set(['map', 'forEach', 'filter', 'some', 'every', 'flatMap', 'find', 'findIndex']);
function fieldsRead(fn: ts.SignatureDeclaration, param: ts.ParameterDeclaration): string {
  const name = ts.isIdentifier(param.name) ? param.name.text : null;
  const out = new Map<string, Set<string>>();
  const add = (f: string) => { if (!out.has(f)) out.set(f, new Set()); return out.get(f)!; };
  const collect = (scope: ts.Node, v: string, into: Set<string>, depth = 0) => {
    const w = (n: ts.Node) => {
      if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === v) into.add(n.name.text);
      // the element handed to a helper (findItem(tx, c, raw)): the fields that helper reads
      if (depth < 2 && ts.isCallExpression(n)) n.arguments.forEach((a, i) => {
        if (!ts.isIdentifier(a) || a.text !== v) return;
        const d = checker.getResolvedSignature(n)?.getDeclaration();
        const p = d && ts.isFunctionLike(d) ? d.parameters[i] : undefined;
        if (p && ts.isIdentifier(p.name) && (d as ts.FunctionLikeDeclaration).body) collect((d as ts.FunctionLikeDeclaration).body!, p.name.text, into, depth + 1);
      });
      if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer?.getText() === v)
        for (const e of n.name.elements) into.add((e.propertyName ?? e.name).getText());
      ts.forEachChild(n, w);
    };
    w(scope);
  };
  const fieldOf = (e: ts.Expression) => {
    const x = ts.isNonNullExpression(e) ? e.expression : e;
    return ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === name ? x.name.text : null;
  };
  // an array identifier walked element by element inside a helper: for (const x of arr), arr.map((x) => …)
  const collectIter = (scope: ts.Node, arr: string, into: Set<string>) => {
    const w = (n: ts.Node) => {
      if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer) && ts.isIdentifier(n.expression) && n.expression.text === arr) {
        const d = n.initializer.declarations[0];
        if (d && ts.isIdentifier(d.name)) collect(n.statement, d.name.text, into, 1);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ITER.has(n.expression.name.text)
          && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === arr) {
        const cb = n.arguments[0];
        if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0] && ts.isIdentifier(cb.parameters[0].name))
          collect(cb.body, cb.parameters[0].name.text, into, 1);
      }
      ts.forEachChild(n, w);
    };
    w(scope);
  };
  if (!name) {
    if (ts.isObjectBindingPattern(param.name)) for (const e of param.name.elements) add((e.propertyName ?? e.name).getText());
  } else {
    const walk = (n: ts.Node) => {
      const f = ts.isExpression(n) ? fieldOf(n as ts.Expression) : null;
      if (f) add(f);
      if (ts.isElementAccessExpression(n) && n.expression.getText() === name && ts.isStringLiteral(n.argumentExpression)) add(n.argumentExpression.text);
      if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer?.getText() === name)
        for (const e of n.name.elements) add((e.propertyName ?? e.name).getText());
      if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
        // for (const l of input.lines) and for (const [i, l] of input.lines.entries())
        const viaEntries = ts.isCallExpression(n.expression) && ts.isPropertyAccessExpression(n.expression.expression) && n.expression.expression.name.text === 'entries';
        const af = fieldOf(viaEntries ? ((n.expression as ts.CallExpression).expression as ts.PropertyAccessExpression).expression : n.expression);
        const d = n.initializer.declarations[0];
        const el = d && ts.isIdentifier(d.name) ? d.name.text
          : d && viaEntries && ts.isArrayBindingPattern(d.name) && d.name.elements[1] && ts.isBindingElement(d.name.elements[1]) && ts.isIdentifier(d.name.elements[1].name) ? d.name.elements[1].name.text : null;
        if (af && el) collect(n.statement, el, add(af));
      }
      // input.lines handed whole to a helper that walks it
      if (ts.isCallExpression(n)) n.arguments.forEach((a, i) => {
        const af = fieldOf(a);
        if (!af) return;
        const d = checker.getResolvedSignature(n)?.getDeclaration();
        const p = d && ts.isFunctionLike(d) ? d.parameters[i] : undefined;
        if (p && ts.isIdentifier(p.name) && (d as ts.FunctionLikeDeclaration).body) collectIter((d as ts.FunctionLikeDeclaration).body!, p.name.text, add(af));
      });
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ITER.has(n.expression.name.text)) {
        const af = fieldOf(n.expression.expression), cb = n.arguments[0];
        if (af && cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0] && ts.isIdentifier(cb.parameters[0].name))
          collect(cb.body, cb.parameters[0].name.text, add(af));
      }
      ts.forEachChild(n, walk);
    };
    if (fn.body) walk(fn.body);
  }
  if (!out.size) return 'any';
  return `{ ${[...out.keys()].sort().map((f) => {
    const sub = out.get(f)!;
    return sub.size ? `${f}?: { ${[...sub].sort().map((x) => `${x}?`).join('; ')} }[]` : `${f}?`;
  }).join('; ')} }`;
}

function paramShape(call: ts.CallExpression, index: number): string | null {
  const sig = checker.getResolvedSignature(call);
  const decl = sig?.getDeclaration();
  if (!decl || !ts.isFunctionLike(decl)) return null;
  const param = decl.parameters[index];
  if (!param) return null;
  const type = checker.getTypeAtLocation(param);
  const s = shape(type);
  return s === 'any' || s === 'Record<string, any>' || s === 'Record<string, unknown>' ? fieldsRead(decl, param) : s;
}

type Found = { body: string[]; query: string[]; fn: string[] };
function analyse(handler: ts.Node): Found {
  const found: Found = { body: [], query: [], fn: [] };
  const direct = { body: new Set<string>(), query: new Set<string>() };
  const walk = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n) && isBody(n.expression)) direct.body.add(n.name.text);
    if (ts.isPropertyAccessExpression(n) && isQuery(n.expression)) direct.query.add(n.name.text);
    if (ts.isCallExpression(n) && !isBody(n) && !isQuery(n)) {
      n.arguments.forEach((a, i) => {
        const carriesBody = isBody(a) || (ts.isObjectLiteralExpression(a) && a.properties.some((p) => ts.isSpreadAssignment(p) && isBody(p.expression)));
        const carriesQuery = isQuery(a) || (ts.isObjectLiteralExpression(a) && a.properties.some((p) => ts.isSpreadAssignment(p) && isQuery(p.expression)))
          || (ts.isAsExpression(a) && isQuery(a.expression));
        if (!carriesBody && !carriesQuery) return;
        const s = paramShape(n, i);
        if (s) (carriesBody ? found.body : found.query).push(s);
        found.fn.push(n.expression.getText());
      });
    }
    ts.forEachChild(n, walk);
  };
  walk(handler);
  // the query helpers in http/app.ts that read several fields at once
  const HELPERS: Record<string, string[]> = {
    range: ['from', 'to', 'mode', 'cycle_id', 'branch_id'], tb: ['from', 'to', 'mode', 'cycle_id', 'branch_id', 'include_zero', 'max_level', 'group_id', 'view', 'level'],
    tbOpts: ['include_zero', 'max_level', 'group_id', 'view', 'level'], tr: ['from', 'to', 'branch_id'], branchQuery: ['branch_id'],
  };
  const h = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && HELPERS[n.expression.text] && n.arguments[0]?.getText() === 'req')
      for (const f of HELPERS[n.expression.text]) direct.query.add(f);
    ts.forEachChild(n, h);
  };
  h(handler);
  if (direct.body.size) found.body.push(`{ ${[...direct.body].sort().map((f) => `${f}?`).join('; ')} }`);
  if (direct.query.size) found.query.push(`{ ${[...direct.query].sort().map((f) => `${f}?`).join('; ')} }`);
  return found;
}

const out: Record<string, { body?: string; query?: string }> = {};
const visit = (n: ts.Node) => {
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.expression.getText() === 'app'
      && ['get', 'post', 'put', 'patch', 'delete'].includes(n.expression.name.text) && n.arguments.length >= 2 && ts.isStringLiteral(n.arguments[0])) {
    const key = `${n.expression.name.text.toUpperCase()} ${(n.arguments[0] as ts.StringLiteral).text}`;
    const f = analyse(n.arguments[1]);
    const clip = (s: string) => (s.length > 2500 ? s.slice(0, 2500) + '…' : s);
    out[key] = { ...(f.body.length ? { body: clip([...new Set(f.body)].join(' & ')) } : {}), ...(f.query.length ? { query: clip([...new Set(f.query)].join(' & ')) } : {}) };
  }
  ts.forEachChild(n, visit);
};
visit(source);

const target = root + 'src/ai/shapes.generated.ts';
writeFileSync(target, `// Generated by server/scripts/ai-shapes.ts from the route handlers and domain types. Do not edit by hand.\n` +
  `export const SHAPES: Record<string, { body?: string; query?: string }> = ${JSON.stringify(out, null, 1)};\n`);
console.log(`${Object.keys(out).length} routes → ${target}`);
