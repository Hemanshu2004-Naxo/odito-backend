/**
 * Import check: finds imports that point at a missing file or a missing named export.
 *
 *   node scripts/checkImports.mjs          print problems; exit 1 if there are any
 *   node scripts/checkImports.mjs --json   the same, as JSON, for comparing two runs
 *
 * Reads files only: it runs no application code and opens no connection. `node --check` cannot do
 * this job, because it checks syntax and never resolves an import. It also reports a path whose
 * upper/lower case differs from the real file, which works on Windows and fails on Linux.
 * new URL('./folder', import.meta.url) without a file extension is skipped: such folders are often created later.
 * Paths built at run time cannot be checked; they are counted as "dynamic".
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, isBuiltin } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Not a declared dependency of this project, so a clean install may not have it.
const { parse } = await import('@babel/parser').catch(() => {
  console.error('checkImports needs @babel/parser. Install it without changing package.json:\n  npm install --no-save @babel/parser');
  process.exit(2);
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '*.js', '*.mjs', '*.cjs'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1e8 })
  .split('\n').filter((f) => f && !f.startsWith('storage/') && fs.existsSync(path.join(ROOT, f)));

const listings = new Map();
const names = (dir) => {
  if (!listings.has(dir)) listings.set(dir, fs.existsSync(dir) ? new Set(fs.readdirSync(dir)) : new Set());
  return listings.get(dir);
};
/** null when the path exists with exactly this case, otherwise the reason it does not */
function pathProblem(abs) {
  if (!fs.existsSync(abs)) return 'missing file';
  let cur = ROOT;
  for (const part of path.relative(ROOT, abs).split(path.sep).filter(Boolean)) {
    if (part === '..') return null; // outside this repository: existence is all we can check
    if (!names(cur).has(part)) return 'wrong upper/lower case';
    cur = path.join(cur, part);
  }
  return null;
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const n of node) walk(n, visit); return; }
  if (typeof node.type !== 'string') return;
  visit(node);
  for (const key of Object.keys(node)) if (key !== 'loc' && !key.endsWith('Comments')) walk(node[key], visit);
}

const problems = [];
const modules = new Map(); // absolute path -> { exports: Set, star: string[], imports: [] }
let dynamic = 0; let checked = 0;
for (const file of files) {
  const abs = path.join(ROOT, file);
  const info = { exports: new Set(), star: [], imports: [] };
  modules.set(abs, info);
  let ast;
  try {
    ast = parse(fs.readFileSync(abs, 'utf8'), { sourceType: file.endsWith('.cjs') ? 'script' : 'unambiguous', allowReturnOutsideFunction: true, plugins: ['importAttributes'] });
  } catch (error) { problems.push({ file, line: error.loc?.line ?? 0, target: '', problem: `cannot parse: ${error.message}` }); continue; }

  const add = (spec, line, wanted = [], kind = 'import') => { checked += 1; info.imports.push({ spec, line, wanted, kind }); };
  const bindings = (p) => (p.type === 'Identifier' ? [p.name] : p.type === 'ObjectPattern' ? p.properties.flatMap((x) => bindings(x.value ?? x.argument)) : p.type === 'ArrayPattern' ? p.elements.filter(Boolean).flatMap(bindings) : p.type === 'AssignmentPattern' ? bindings(p.left) : p.type === 'RestElement' ? bindings(p.argument) : []);
  walk(ast.program, (n) => {
    const line = n.loc?.start.line;
    if (n.type === 'ImportDeclaration') add(n.source.value, line, n.specifiers.map((s) => (s.type === 'ImportSpecifier' ? s.imported.name ?? s.imported.value : s.type === 'ImportDefaultSpecifier' ? 'default' : null)).filter(Boolean));
    else if (n.type === 'ExportAllDeclaration') { add(n.source.value, line); if (n.exported) info.exports.add(n.exported.name); else info.star.push(n.source.value); }
    else if (n.type === 'ExportDefaultDeclaration') info.exports.add('default');
    else if (n.type === 'ExportNamedDeclaration') {
      if (n.source) add(n.source.value, line, n.specifiers.filter((s) => s.local).map((s) => s.local.name ?? s.local.value));
      for (const s of n.specifiers) info.exports.add(s.exported.name ?? s.exported.value);
      const d = n.declaration;
      if (d?.id) info.exports.add(d.id.name);
      for (const v of d?.declarations ?? []) for (const name of bindings(v.id)) info.exports.add(name);
    } else {
      const args = n.type === 'ImportExpression' ? [n.source] : n.arguments;
      const isImport = n.type === 'ImportExpression' || (n.type === 'CallExpression' && n.callee.type === 'Import');
      const isRequire = n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require';
      const isUrl = n.type === 'NewExpression' && n.callee.name === 'URL' && args?.[1]?.type === 'MemberExpression' && args[1].object?.type === 'MetaProperty';
      if (!isImport && !isRequire && !isUrl) return;
      if (args[0]?.type === 'StringLiteral') add(args[0].value, line, [], isUrl ? 'url' : isRequire ? 'require' : 'import');
      else if (args[0]?.type === 'TemplateLiteral' && !args[0].expressions.length) add(args[0].quasis[0].value.cooked, line, [], isUrl ? 'url' : 'import');
      else dynamic += 1;
    }
  });
}

const target = (from, spec) => path.resolve(path.dirname(from), spec.split('?')[0]);
function exportsOf(abs, seen = new Set()) {
  if (seen.has(abs) || !modules.has(abs)) return null; // JSON or a file outside the list: not checked
  seen.add(abs);
  const own = new Set(modules.get(abs).exports);
  for (const spec of modules.get(abs).star) {
    if (!spec.startsWith('.')) return null;
    const more = exportsOf(target(abs, spec), seen);
    if (more) for (const name of more) if (name !== 'default') own.add(name);
  }
  return own;
}

for (const [abs, info] of modules) {
  const file = path.relative(ROOT, abs).split(path.sep).join('/');
  for (const { spec, line, wanted, kind } of info.imports) {
    const report = (problem) => problems.push({ file, line, target: spec, problem });
    if (spec.startsWith('.')) {
      if (kind === 'url' && !path.extname(spec.split('?')[0])) continue;
      let to = target(abs, spec);
      if (kind === 'require' && !fs.existsSync(to) && fs.existsSync(`${to}.js`)) to = `${to}.js`;
      const bad = pathProblem(to);
      if (bad) { report(bad); continue; }
      if (kind !== 'import' || !wanted.length || !/\.m?js$/.test(to)) continue;
      const has = exportsOf(to);
      if (has?.size) for (const name of wanted) if (!has.has(name)) report(`no export named "${name}"`);
    } else if (kind !== 'url' && !isBuiltin(spec) && !/^(\/|[a-z]+:)/i.test(spec)) {
      const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
      const found = (createRequire(abs).resolve.paths(name) ?? []).some((dir) => fs.existsSync(path.join(dir, name)));
      if (!found) report('package not installed');
    }
  }
}

problems.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
if (process.argv.includes('--json')) console.log(JSON.stringify({ files: files.length, checked, dynamic, problems }, null, 2));
else {
  for (const p of problems) console.log(`${p.file}:${p.line}  ${p.problem}  ${p.target}`);
  console.log(`${files.length} files, ${checked} imports checked, ${dynamic} dynamic paths skipped, ${problems.length} problem(s)`);
}
process.exitCode = problems.length ? 1 : 0;
