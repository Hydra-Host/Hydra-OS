import {
  getJSDocTags,
  isClassElement,
  isExportDeclaration,
  isImportDeclaration,
  isTypeElement,
  isVariableDeclaration,
} from '@typescript/native/ast';
import { visitEachChild } from '@typescript/native/ast/visitor';
import { API, EmitFlags, ModuleKind, ModuleResolutionKind, SymbolFlags } from '@typescript/native/sync';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const typescript = new API();

function print(node) {
  const emitContext = typescript.printer.createEmitContext();
  emitContext.setEmitFlags(node, EmitFlags.NoComments | EmitFlags.NoNestedComments);
  return typescript.printer.printNode(node, { emitContext });
}

function tagged(node) {
  const owner = isVariableDeclaration(node) ? node.parent.parent : node;
  return getJSDocTags(owner).some((tag) => tag.tagName.text === 'experimental');
}

// drops the @experimental members of every interface, class and type literal inside the declaration
function withoutTaggedMembers(declaration) {
  const visit = (node) =>
    (isTypeElement(node) || isClassElement(node)) && tagged(node) ? undefined : visitEachChild(node, visit);
  return visitEachChild(declaration, visit);
}

function stableDeclarations(sourceFile) {
  return sourceFile.statements
    .filter((statement) => !isImportDeclaration(statement) && !isExportDeclaration(statement))
    .filter((statement) => !tagged(statement))
    .map((statement) => print(withoutTaggedMembers(statement)));
}

function stableExportNames(checker, sourceFile) {
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  if (moduleSymbol === undefined) return [];
  return checker
    .getExportsOfModule(moduleSymbol)
    .filter((symbol) => {
      const target = symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      return !(target.declarations ?? []).every((declaration) => tagged(declaration.resolve()));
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
  const compilerOptions = {
    module: ModuleKind.CommonJS,
    moduleResolution: ModuleResolutionKind.Bundler,
    noLib: true,
    noEmit: true,
    types: [],
  };
  const snapshot = typescript.createSnapshot({ createPrograms: [{ rootFiles: files, compilerOptions }] });
  const [{ id }] = snapshot.operation.createdPrograms;
  const { program, checker } = snapshot.getProject(id);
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
