import { API, SignatureKind, SymbolFlags, type Checker, type Project, type Symbol } from '@typescript/native/sync';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

interface DocumentedProp {
  required: boolean;
  tsType: { name: string };
  description: string;
}

type DocumentedProps = Record<string, DocumentedProp>;

const UI_SOURCE = join(import.meta.dirname, '../../../packages/ui/src');
const COMPONENT_SOURCE = /\/packages\/ui\/src\/.*\.tsx$/;
const REACT_TYPES = /\/node_modules\/(?:@types\/react|csstype)\//;

const typescript = new API();
let project: Project | undefined;

function projectOf(file: string): Project {
  project ??= typescript.createSnapshot({ openFiles: [file] }).operation.openedFiles[0].project;
  return project;
}

function propsOf(checker: Checker, component: Symbol): DocumentedProps {
  const [signature] = checker.getSignaturesOfType(checker.getTypeOfSymbol(component), SignatureKind.Call);
  if (signature === undefined || signature.parameters.length === 0) return {};
  const props: DocumentedProps = {};
  for (const prop of checker.getPropertiesOfType(checker.getParameterType(signature, 0))) {
    const fromReact = prop.declarations.length > 0 && prop.declarations.every(({ path }) => REACT_TYPES.test(path));
    if (fromReact) continue;
    const required = !(prop.flags & SymbolFlags.Optional);
    const type = checker.typeToString(checker.getTypeOfSymbol(prop));
    props[prop.name] = {
      required,
      tsType: { name: required ? type : type.replace(/ \| undefined$/, '') },
      description: prop.getDocumentationComment(checker),
    };
  }
  return props;
}

export function componentProps(file: string): Record<string, DocumentedProps> {
  const { program, checker } = projectOf(file);
  const source = program.getSourceFile(file);
  const module = source && checker.getSymbolAtLocation(source);
  if (module === undefined) return {};
  const components = checker
    .getExportsOfModule(module)
    .filter(({ name }) => /^[A-Z]/.test(name))
    .map(
      (symbol) => [symbol.name, symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol] as const,
    )
    .filter(([, component]) => component.flags & SymbolFlags.Value);
  return Object.fromEntries(components.map(([name, component]) => [name, propsOf(checker, component)]));
}

export function inheritedPropsPlugin(): Plugin {
  return {
    name: 'inherited-props',
    enforce: 'post',
    watchChange() {
      project = undefined;
    },
    transform(code, id) {
      const [file] = id.split('?');
      if (file === undefined || !COMPONENT_SOURCE.test(file) || !code.includes('.__docgenInfo')) return undefined;
      const additions = Object.entries(componentProps(file))
        .filter(([name]) => code.includes(`${name}.__docgenInfo`))
        .map(
          ([name, props]) => `${name}.__docgenInfo.props={...${JSON.stringify(props)},...${name}.__docgenInfo.props};`,
        );
      return additions.length > 0 ? { code: `${code}\n${additions.join('\n')}`, map: null } : undefined;
    },
  };
}

interface ComponentManifest {
  name: string;
  import?: string;
  error?: unknown;
  reactDocgen?: { actualName?: string; description?: string; props?: Record<string, unknown> };
}

interface Manifests {
  components?: { components: Record<string, ComponentManifest> };
}

function sourceOf({ name, import: imports = '' }: ComponentManifest): string | undefined {
  for (const [, names = '', subpath] of imports.matchAll(/import \{([^}]*)\} from '@repo\/ui\/([^']+)'/g)) {
    if (!names.split(',').some((item) => item.trim() === name)) continue;
    return join(UI_SOURCE, `${subpath?.replace(/^form\//, 'components/form/')}.tsx`);
  }
  return undefined;
}

export const experimental_manifests = (manifests: Manifests = {}): Manifests => {
  project = undefined;
  for (const component of Object.values(manifests.components?.components ?? {})) {
    const file = sourceOf(component);
    const inherited = file && existsSync(file) ? componentProps(file)[component.name] : undefined;
    if (inherited === undefined) continue;
    const { reactDocgen } = component;
    const own = reactDocgen?.actualName === component.name ? reactDocgen : { actualName: component.name };
    component.reactDocgen = { ...own, props: { ...inherited, ...own.props } };
    delete component.error;
  }
  return manifests;
};
