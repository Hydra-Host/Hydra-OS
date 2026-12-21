// Fails when code that the hub can load from a `pnpm deploy` tree names a package that the tree does not hold.
// usage: node docker-deploy-check.cjs <deploy-dir>
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');

// The first-party scopes, as in FIRST_PARTY_SCOPES of scripts/check-public-image-layers.mjs and
// isFirstPartyPackage of scripts/generate-third-party-licenses.mjs: no package of another scope is scanned.
const WORKSPACE_SCOPES = ['@hydrahost', '@repo'];
const SCRIPT = /\.[cm]?js$/;
const TEST_OUTPUT = /(?:^|\/)__test__\/|\.(?:spec|test|testing)\.[cm]?js$/;
const CALL = /\b(?:require(?:\.resolve)?|import)\(\s*["']([^"']+)["']\s*\)/g;
// tsc prints each import and export declaration on one line.
const STATIC_IMPORT = /^(?:import|export)\b[^\n]*?\bfrom\s*["']([^"']+)["'];?[ \t]*$/gm;
const SIDE_EFFECT_IMPORT = /^import\s*["']([^"']+)["'];?[ \t]*$/gm;
// The hub is CommonJS, so it reaches a package through these conditions and never through `import`.
const REQUIRE_CONDITIONS = new Set(['require', 'node', 'default']);

const builtins = new Set(builtinModules);

function packageNameOf(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function isPackageSpecifier(specifier) {
  return !/^[./#]/.test(specifier) && !specifier.includes(':') && !builtins.has(packageNameOf(specifier));
}

function scriptsUnder(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') scriptsUnder(full, out);
    else if (entry.isFile() && SCRIPT.test(entry.name)) out.push(full);
  }
  return out;
}

function exportTargets(node, out = []) {
  if (typeof node === 'string') out.push(node);
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith('.') || REQUIRE_CONDITIONS.has(key)) exportTargets(value, out);
    }
  }
  return out;
}

// A target with a wildcard exports each script below its directory.
// A package with no exports map lets a consumer require each script of its dist by path.
function entryFiles(packageDir, manifest) {
  const targets = [...exportTargets(manifest.exports), manifest.main].filter((target) => typeof target === 'string');
  const named = targets.flatMap((target) => {
    const wildcard = target.indexOf('*');
    if (wildcard !== -1) return scriptsUnder(path.join(packageDir, path.dirname(target.slice(0, wildcard) + 'x')));
    const file = path.join(packageDir, target);
    return SCRIPT.test(file) && fs.existsSync(file) ? [file] : [];
  });
  const byPath = manifest.exports === undefined ? scriptsUnder(path.join(packageDir, 'dist')) : [];
  return [...new Set([...named, ...byPath])];
}

function relativeTarget(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, ...['.js', '.cjs', '.mjs'].map((ext) => base + ext), path.join(base, 'index.js')];
  return candidates.find(
    (candidate) => SCRIPT.test(candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  );
}

function installedFrom(dir, name) {
  for (let current = dir; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, 'node_modules', name, 'package.json'))) return true;
    if (current === path.dirname(current)) return false;
  }
}

function optionalOf(manifest) {
  const optionalPeers = Object.entries(manifest.peerDependenciesMeta ?? {})
    .filter(([, meta]) => meta.optional)
    .map(([name]) => name);
  return new Set([...Object.keys(manifest.optionalDependencies ?? {}), ...optionalPeers]);
}

function missingIn(packageDir, entries) {
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  const optional = optionalOf(manifest);
  const missing = new Map();
  const queue = entries ?? entryFiles(packageDir, manifest);
  const seen = new Set(queue);
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    const relative = path.relative(packageDir, file);
    if (TEST_OUTPUT.test(relative)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const pattern of [CALL, STATIC_IMPORT, SIDE_EFFECT_IMPORT]) {
      for (const [, specifier] of text.matchAll(pattern)) {
        if (specifier.startsWith('.')) {
          const target = relativeTarget(file, specifier);
          if (target && !seen.has(target)) {
            seen.add(target);
            queue.push(target);
          }
          continue;
        }
        const name = packageNameOf(specifier);
        if (!isPackageSpecifier(specifier) || name === manifest.name || optional.has(name) || missing.has(name))
          continue;
        if (!installedFrom(path.dirname(file), name)) missing.set(name, relative);
      }
    }
  }
  return { files: seen.size, missing: [...missing].map(([name, file]) => `${manifest.name}: ${name} (${file})`) };
}

function workspacePackageDirs(deployDir) {
  return WORKSPACE_SCOPES.flatMap((scope) => {
    const scopeDir = path.join(deployDir, 'node_modules', scope);
    return fs.existsSync(scopeDir) ? fs.readdirSync(scopeDir).map((name) => path.join(scopeDir, name)) : [];
  });
}

// The entrypoint and the deploy jobs run the scripts by path. A test helper that only specs import is no entry.
function hubEntries(deployDir) {
  const dist = path.join(deployDir, 'dist');
  return [path.join(dist, 'main.js'), ...scriptsUnder(path.join(dist, 'scripts'))];
}

function checkDeployTree(deployDir) {
  if (!fs.existsSync(path.join(deployDir, 'dist', 'main.js'))) {
    return {
      status: 2,
      stdout: [],
      stderr: ['usage: node docker-deploy-check.cjs <deploy-dir>, where <deploy-dir> holds dist/main.js'],
    };
  }
  const results = [
    missingIn(deployDir, hubEntries(deployDir)),
    ...workspacePackageDirs(deployDir).map((dir) => missingIn(dir)),
  ];
  const missing = results.flatMap((result) => result.missing);
  const files = results.reduce((sum, result) => sum + result.files, 0);
  if (missing.length > 0) {
    return {
      status: 1,
      stdout: [],
      stderr: [
        'Code that the hub can load names package(s) that the deploy tree does not hold:',
        ...missing.map((line) => `  - ${line}`),
        '\nList each in the dependencies of the package that requires it.' +
          ' A package that the code can do without goes into optionalDependencies or becomes an optional peer.',
      ],
    };
  }
  return {
    status: 0,
    stdout: [`deploy check: ${results.length} packages, ${files} files, every required package is in the tree.`],
    stderr: [],
  };
}

function main() {
  const result = checkDeployTree(path.resolve(process.argv[2] ?? ''));
  for (const line of result.stderr) console.error(line);
  for (const line of result.stdout) console.log(line);
  process.exit(result.status);
}

if (require.main === module) main();

module.exports = { checkDeployTree };
