'use strict';

/**
 * Public surface: src/index.d.ts and src/index.js must agree.
 *
 * Every name index.d.ts declares as a value (const, let, var, function, class,
 * enum, or an export list entry) must exist at runtime in what index.js exports;
 * a TypeScript project compiles against the declaration, so a declared value that
 * is missing at runtime fails only when the program runs. Interfaces and types
 * are not values and are not checked. The reverse also holds: a runtime export
 * nobody declared is invisible to TypeScript users.
 *
 * Run: node test/public-surface.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dtsPath = path.join(__dirname, '..', 'src', 'index.d.ts');
const dts = fs.readFileSync(dtsPath, 'utf8');
const runtime = require('../src/index.js');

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

/** The names index.d.ts declares as values (not interfaces or types). */
function declaredValues(source) {
  const names = new Set();
  const decl = /^export\s+(?:declare\s+)?(?:const|let|var|function|class|enum)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = decl.exec(source)) !== null) names.add(m[1]);
  const list = /^export\s*\{([^}]*)\}/gm;
  while ((m = list.exec(source)) !== null) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name && !/^(type|interface)\s/.test(name)) names.add(name);
    }
  }
  return names;
}

function main() {
  console.log('\n  Public surface: index.d.ts vs index.js\n');

  test('every value index.d.ts declares is exported at runtime by index.js', () => {
    const declared = [...declaredValues(dts)].sort();
    assert.ok(declared.length > 20, `only ${declared.length} value declarations parsed`);
    const missing = declared.filter((n) => runtime[n] === undefined);
    assert.deepStrictEqual(missing, [], `declared in index.d.ts but not exported at runtime: ${missing.join(', ')}`);
  });

  test('every runtime export of index.js is declared as a value in index.d.ts', () => {
    const declared = declaredValues(dts);
    const undeclared = Object.keys(runtime).filter((n) => !declared.has(n)).sort();
    assert.deepStrictEqual(undeclared, [], `exported at runtime but not declared in index.d.ts: ${undeclared.join(', ')}`);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
