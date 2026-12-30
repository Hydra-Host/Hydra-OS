import * as ts from '@typescript/native/ast';
import { API } from '@typescript/native/sync';

const typescript = new API();

export interface ModuleEdge {
  readonly specifier: string;
  readonly typeOnly: boolean;
}

export interface SourceScan {
  readonly edges: readonly ModuleEdge[];
  readonly envReads: number;
  readonly clockReads: number;
  readonly runtimeStatements: number;
}

const MODULE_CALLEES = new Set([
  'import',
  'require',
  'vi.mock',
  'vi.doMock',
  'vi.unmock',
  'vi.doUnmock',
  'vi.importActual',
  'vi.importMock',
]);

const CLOCK_CALLEES = new Set([
  'setTimeout',
  'setInterval',
  'setImmediate',
  'globalThis.setTimeout',
  'globalThis.setInterval',
  'globalThis.setImmediate',
  'Date.now',
  'performance.now',
]);

const TYPE_ONLY_STATEMENTS = new Set([
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
]);

function isProcessEnv(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    return ts.isIdentifier(node.expression) && node.expression.text === 'process' && node.name.text === 'env';
  }
  return (
    ts.isElementAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    ts.isStringLiteralLikeNode(node.argumentExpression) &&
    node.argumentExpression.text === 'env'
  );
}

function isClockRead(node: ts.Node, file: ts.SourceFile): boolean {
  if (ts.isCallExpression(node)) return CLOCK_CALLEES.has(node.expression.getText(file));
  return ts.isNewExpression(node) && node.expression.getText(file) === 'Date' && (node.arguments ?? []).length === 0;
}

export function scanSource(fileName: string, source: string): SourceScan {
  const file = typescript.createSourceFile(fileName, source).sourceFile;
  const edges: ModuleEdge[] = [];
  let envReads = 0;
  let clockReads = 0;
  const addEdge = (specifier: ts.Node | undefined, typeOnly: boolean): void => {
    if (specifier === undefined || !ts.isStringLiteralLikeNode(specifier)) return;
    edges.push({ specifier: specifier.text, typeOnly });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      addEdge(node.moduleSpecifier, node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword);
    }
    if (ts.isExportDeclaration(node)) addEdge(node.moduleSpecifier, node.isTypeOnly);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addEdge(node.moduleReference.expression, node.isTypeOnly);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) addEdge(node.argument.literal, true);
    if (ts.isCallExpression(node) && MODULE_CALLEES.has(node.expression.getText(file))) {
      addEdge(node.arguments[0], false);
    }
    if (isProcessEnv(node)) envReads += 1;
    if (isClockRead(node, file)) clockReads += 1;
    node.forEachChild(visit);
  };
  visit(file);
  const runtimeStatements = file.statements.filter((statement) => !TYPE_ONLY_STATEMENTS.has(statement.kind)).length;
  return { edges, envReads, clockReads, runtimeStatements };
}
