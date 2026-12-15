import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';

const ts = createRequire(import.meta.url)('typescript');

const printer = ts.createPrinter({ removeComments: true });

function tagged(node) {
  const owner = ts.isVariableDeclaration(node) ? node.parent.parent : node;
  return ts.getJSDocTags(owner).some((tag) => tag.tagName.text === 'experimental');
}

// drops the @experimental members of every interface, class and type literal inside the declaration
function withoutTaggedMembers(declaration) {
  const result = ts.transform(declaration, [
    (context) => {
      const visit = (node) =>
        (ts.isTypeElement(node) || ts.isClassElement(node)) && tagged(node)
          ? undefined
          : ts.visitEachChild(node, visit, context);
      return (root) => ts.visitEachChild(root, visit, context);
    },
  ]);
  const [stripped] = result.transformed;
  result.dispose();
  return stripped;
}

function stableDeclarations(sourceFile) {
  return sourceFile.statements
    .filter((statement) => !ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement))
    .filter((statement) => !tagged(statement))
    .map((statement) => printer.printNode(ts.EmitHint.Unspecified, withoutTaggedMembers(statement), sourceFile));
}

function stableExportNames(checker, sourceFile) {
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  if (moduleSymbol === undefined) return [];
  return checker
    .getExportsOfModule(moduleSymbol)
    .filter((symbol) => {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      return !(target.declarations ?? []).every(tagged);
    })
    .map((symbol) => symbol.name)
    .sort();
}

// `entries` maps each subpath to its declaration file; every .d.ts under `distDir` is reported
/** @type {typeof import('./stable-api.d.mts').stableApiReport} */
export function stableApiReport(packageDir, distDir, entries) {
  const files = readdirSync(distDir, { recursive: true })
    .map(String)
    .filter((path) => path.endsWith('.d.ts'))
    .map((path) => join(distDir, path))
    .sort();
  const program = ts.createProgram(files, {
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    noLib: true,
    noEmit: true,
    types: [],
  });
  const checker = program.getTypeChecker();
  const sections = [];
  for (const [subpath, path] of Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))) {
    const sourceFile = program.getSourceFile(path);
    const names = sourceFile === undefined ? [] : stableExportNames(checker, sourceFile);
    if (names.length > 0) sections.push(`## exports ${subpath}\n\n${names.join('\n')}`);
  }
  for (const path of files) {
    const sourceFile = program.getSourceFile(path);
    const declarations = sourceFile === undefined ? [] : stableDeclarations(sourceFile);
    if (declarations.length > 0) sections.push(`## ${relative(packageDir, path)}\n\n${declarations.join('\n')}`);
  }
  return `${sections.join('\n\n')}\n`;
}
