'use strict';

/**
 * Package contents: what `npm pack` ships is the runtime, nothing else.
 *
 * package.json's "files" whitelist keeps src (plus README, package.json and LICENSE, which
 * npm always adds). Checked here against the real pack list, so a stray test, demo or
 * CI directory cannot slip into the package again, and a file the runtime requires cannot
 * be left out:
 *   (a) no test/, page-tests/, demo/, scripts/, .github/ and no docker-compose.yml;
 *   (b) every relative file reachable from main through CommonJS require (js and json) is shipped;
 *   (c) the type declaration is shipped and main exists;
 *   (d) nothing that looks like .git, .env*, *.log or node_modules.
 *
 * Run: node test/package-files.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (e) {
    failed++;
    console.error(`  \u2717 ${name}`);
    console.error(`    ${e.message}`);
  }
}

/** The files npm would ship, as npm lists them (package-relative, '/' separators). */
function packList() {
  const out = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024,
  });
  const data = JSON.parse(out);
  const entry = Array.isArray(data) ? data[0] : data;
  return entry.files.map((f) => f.path);
}

/** Every relative file reachable from `start` through CommonJS require, package-relative. */
function requireGraph(start) {
  const seen = new Set();
  const queue = [start];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    if (!abs.endsWith('.js')) continue;
    const source = fs.readFileSync(abs, 'utf8');
    const re = /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
    let m;
    while ((m = re.exec(source)) !== null) {
      const spec = m[2];
      if (!(spec.startsWith('./') || spec.startsWith('../'))) continue; // builtin or package
      const base = path.normalize(path.join(path.dirname(rel), spec));
      for (const candidate of [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')]) {
        const candidateAbs = path.join(ROOT, candidate);
        if (fs.existsSync(candidateAbs) && fs.statSync(candidateAbs).isFile()) {
          queue.push(candidate.split(path.sep).join('/'));
          break;
        }
      }
    }
  }
  return [...seen].sort();
}

function main() {
  console.log('\n  Package contents: npm pack vs the runtime\n');

  const shipped = packList();
  const shippedSet = new Set(shipped);

  test('package.json declares a files whitelist that holds src', () => {
    assert.ok(Array.isArray(pkg.files), 'package.json has no "files" array');
    assert.ok(pkg.files.includes('src'), `"files" does not include src: ${JSON.stringify(pkg.files)}`);
  });

  test('(a) the package ships no test/, page-tests/, demo/, scripts/, .github/ and no docker-compose.yml', () => {
    const forbidden = shipped.filter((p) => /^(test|page-tests|demo|scripts|\.github)\//.test(p) || p === 'docker-compose.yml' || p === '.dockerignore');
    assert.deepStrictEqual(forbidden, [], `shipped but not runtime: ${forbidden.slice(0, 12).join(', ')}${forbidden.length > 12 ? ' ...' : ''}`);
  });

  test('(b) every relative file reachable from main through require is shipped', () => {
    const graph = requireGraph(pkg.main);
    assert.ok(graph.length > 10, `only ${graph.length} files reached from ${pkg.main}`);
    const missing = graph.filter((p) => !shippedSet.has(p));
    assert.deepStrictEqual(missing, [], `required at runtime but not shipped: ${missing.join(', ')}`);
  });

  test('(c) the type declaration is shipped and main exists', () => {
    assert.ok(shippedSet.has(pkg.types), `${pkg.types} is not shipped`);
    assert.ok(fs.existsSync(path.join(ROOT, pkg.main)), `main does not exist: ${pkg.main}`);
    assert.ok(shippedSet.has(pkg.main), `main is not shipped: ${pkg.main}`);
    assert.ok(shippedSet.has('package.json'), 'package.json is always shipped');
  });

  test('(d) nothing that looks like .git, .env*, *.log or node_modules is shipped', () => {
    const bad = shipped.filter((p) => /(^|\/)\.git(\/|$)/.test(p) || /(^|\/)\.env[^/]*$/.test(p) || /\.log$/.test(p) || /(^|\/)node_modules\//.test(p));
    assert.deepStrictEqual(bad, [], `shipped: ${bad.join(', ')}`);
  });

  const byDir = {};
  for (const p of shipped) {
    const top = p.includes('/') ? `${p.split('/')[0]}/` : p;
    byDir[top] = (byDir[top] || 0) + 1;
  }
  console.log(`    shipped: ${shipped.length} files; ${Object.entries(byDir).map(([k, v]) => `${k} ${v}`).join(', ')}`);

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
