import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = join(__dirname, '..', '..', '..', '..');
const read = (file: string): string => readFileSync(join(REPO, file), 'utf8');
const filesIn = (dir: string, ext: RegExp): string[] =>
  readdirSync(join(REPO, dir))
    .filter((f) => ext.test(f))
    .sort()
    .map((f) => `${dir}/${f}`);

const WIKI = filesIn('apps/local-lab-web/src/lib/wiki', /\.tsx$/);
const READMES = [
  'devenv/README.md',
  'apps/local-sim/README.md',
  'apps/local-sim/sql-seed/README.md',
  'apps/local-lab/README.md',
  'apps/docs/README.md',
];
const EXAMPLE = 'devenv.local.nix.example';

const markdownCode = (text: string): string[] => [
  ...[...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]!),
  ...[...text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!),
];
const tsxCode = (text: string): string[] => [
  ...[...text.matchAll(/<Code>([^<]*)<\/Code>/g)].map((m) => m[1]!),
  ...[...text.matchAll(/(?:command|hint)=(?:"([^"]*)"|\{'([^']*)'\}|\{`([^`]*)`\})/g)].map(
    (m) => m[1] ?? m[2] ?? m[3]!,
  ),
];
const codeIn = (file: string): string[] => {
  const text = read(file);
  if (file.endsWith('.md')) return markdownCode(text);
  if (file.endsWith('.tsx')) return tsxCode(text);
  return [text];
};

const taskVerbsCited = (code: string): string[] =>
  [...code.matchAll(/(?:^|[\s;&|(])task ([a-z][\w:-]*)/gm)].map((m) => m[1]!).filter((verb) => !verb.endsWith(':'));

function taskVerbs(): Set<string> {
  const verbs = new Set<string>();
  const included = existsSync(join(REPO, 'taskfiles')) ? filesIn('taskfiles', /\.ya?ml$/) : [];
  for (const file of ['Taskfile.yml', ...included]) {
    const tasks = read(file).split(/^tasks:\s*$/m)[1] ?? '';
    for (const m of tasks.matchAll(/^ {2}([\w:.-]+):\s*$/gm)) verbs.add(m[1]!);
    for (const m of tasks.matchAll(/^ {4}aliases:\s*\[([^\]]*)\]/gm))
      for (const alias of m[1]!.split(',')) verbs.add(alias.trim());
  }
  return verbs;
}

function nixCode(src: string): string {
  const blank = (s: string): string => s.replace(/[^\n]/g, ' ');
  const interpolation = (j: number): number => {
    let depth = 1;
    while (j < src.length && depth > 0) {
      if (src[j] === '"') j = doubleQuoted(j + 1);
      else if (src.startsWith("''", j)) j = indented(j + 2);
      else {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') depth -= 1;
        j += 1;
      }
    }
    return j;
  };
  const doubleQuoted = (j: number): number => {
    while (j < src.length) {
      if (src[j] === '\\') j += 2;
      else if (src.startsWith('${', j)) j = interpolation(j + 2);
      else if (src[j] === '"') return j + 1;
      else j += 1;
    }
    return j;
  };
  const indented = (j: number): number => {
    while (j < src.length) {
      if (/^''['$\\]/.test(src.slice(j, j + 3))) j += 3;
      else if (src.startsWith("''", j)) return j + 2;
      else if (src.startsWith('${', j)) j = interpolation(j + 2);
      else j += 1;
    }
    return j;
  };
  let out = '';
  let i = 0;
  while (i < src.length) {
    let end = i;
    if (src[i] === '#') end = src.includes('\n', i) ? src.indexOf('\n', i) : src.length;
    else if (src.startsWith('/*', i)) end = src.includes('*/', i) ? src.indexOf('*/', i) + 2 : src.length;
    else if (src[i] === '"') end = doubleQuoted(i + 1);
    else if (src.startsWith("''", i)) end = indented(i + 2);
    if (end === i) {
      out += src[i];
      i += 1;
    } else {
      out += blank(src.slice(i, end));
      i = end;
    }
  }
  return out;
}

function nixAttrPaths(src: string): string[] {
  const paths: string[] = [];
  const frames: string[] = [];
  let pending: string | null = null;
  for (const m of nixCode(src).matchAll(/([A-Za-z_][\w'-]*(?:\.[A-Za-z_][\w'-]*)*)\s*=(?![=>])|[{};]/g)) {
    if (m[0] === '{') {
      frames.push(pending ?? '');
      pending = null;
    } else if (m[0] === '}') {
      frames.pop();
      pending = null;
    } else if (m[0] === ';') {
      pending = null;
    } else {
      paths.push([...frames.filter(Boolean), m[1]!].join('.'));
      pending = m[1]!;
    }
  }
  return paths;
}

function declaredOptions(): Set<string> {
  const suffixes = new Set<string>();
  for (const file of filesIn('devenv/modules', /\.nix$/))
    for (const path of nixAttrPaths(read(file))) {
      const parts = path.split('.');
      for (let i = 0; i < parts.length; i += 1) suffixes.add(parts.slice(i).join('.'));
    }
  return suffixes;
}

const optionRoot = (path: string): string => path.split(/\."/)[0]!;
const exampleOptions = (text: string): string[] =>
  [...text.matchAll(/^\s*#?\s*([a-z]\w*(?:\.(?:[A-Za-z_][\w-]*|"[^"]+"))+)\s*=[^=]/gm)].map((m) => optionRoot(m[1]!));
const knobTableOptions = (text: string): string[] => {
  const table = text.split('<!-- BEGIN GENERATED: option-reference -->')[1]?.split('<!-- END GENERATED')[0] ?? '';
  return [...table.matchAll(/^\| `([^`]+)`/gm)].map((m) => m[1]!);
};
const FILE_SUFFIX = /\.(nix|ya?ml|json|mdx?|ts|tsx|py|sh|toml|mjs|lock|img|log)$/;
const mdxOptions = (text: string): string[] =>
  [...text.matchAll(/`([a-z][A-Za-z]*(?:\.[A-Za-z_]\w*)+)`/g)].map((m) => m[1]!).filter((p) => !FILE_SUFFIX.test(p));

const REPO_PATH = /^(?:apps|devenv|packages|scripts|taskfiles|deploy|proto|docs|nomad|terraform|tools)\/[\w./@-]+$/;
const DOTFILE = /^\.[\w-]+(?:\.[\w-]+)+$/;
function citedPaths(file: string): string[] {
  const text = read(file);
  const ticked = markdownCode(text)
    .map((code) => code.trim().replace(/[:#].*$/, ''))
    .filter((code) => REPO_PATH.test(code) || DOTFILE.test(code));
  const linked = [...text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)]
    .map((m) => m[1]!)
    .filter((target) => !/^[a-z]+:/.test(target))
    .map((target) => normalize(join(dirname(file), target)));
  return [...ticked, ...linked].map((p) => p.replace(/\/$/, ''));
}
const pathExists = (file: string, path: string): boolean =>
  existsSync(join(REPO, path)) || existsSync(join(REPO, dirname(file), path));

const refusedProcessVerbs = (text: string): string[] =>
  [...text.matchAll(/devenv processes ([a-z][\w-]*)/g)].map((m) => m[1]!).filter((verb) => verb !== 'down');
const repoPathVars = (text: string): string[] => [...text.matchAll(/\b([A-Z][A-Z0-9]*_REPO_PATH)\b/g)].map((m) => m[1]!);
const derivedRepoPathVars = (): Set<string> =>
  new Set([...read('devenv.nix').matchAll(/^\s*([A-Z][A-Z0-9]*_REPO_PATH)\s*=/gm)].map((m) => m[1]!));

interface SidebarSection {
  title: string;
  leaves: string[];
}
function sidebarSections(): SidebarSection[] {
  const src = read('apps/local-lab-web/src/components/app-sidebar.tsx');
  const block = src.slice(src.indexOf('export const SECTIONS'), src.indexOf('\n];', src.indexOf('export const SECTIONS')));
  const sections: SidebarSection[] = [];
  for (const m of block.matchAll(/(title|label): '([^']+)'/g)) {
    if (m[1] === 'title') sections.push({ title: m[2]!, leaves: [] });
    else sections.at(-1)?.leaves.push(m[2]!);
  }
  return sections;
}
function surfaceResolves(chain: string, sections: SidebarSection[]): boolean {
  const [first, second] = chain.split(' → ').map((s) => s.trim());
  const section = sections.find((s) => s.title === first);
  if (section) return second !== undefined && section.leaves.includes(second);
  return sections.some((s) => s.leaves.includes(first!));
}
const namedSurfaces = (text: string): string[] =>
  [
    ...[
      ...text.matchAll(/<Term>([^<]*)<\/Term>/g),
      ...text.matchAll(/<b>([^<]*)<\/b>/g),
      ...text.matchAll(/\(([^()]*)\)/g),
      ...text.matchAll(/\bvia ([A-Z][^.,·()<>'"`\n→]* → [^.,·()<>'"`\n]+)/g),
    ].map((m) => m[1]!),
    ...[...text.matchAll(/\bRun ([A-Z]\w*) then (\w+)/g)].map((m) => `${m[1]} → ${m[2]}`),
  ]
    .map((s) => s.replace(/&amp;/g, '&').trim())
    .filter((s) => s.includes(' → ') && /^[A-Z]/.test(s));

const NIX_PORTS = 'devenv/modules/ports.nix';
function nixPorts(): Record<string, number> {
  const src = read(NIX_PORTS);
  const block = src.slice(src.indexOf('  ports = {'), src.indexOf('\n  };', src.indexOf('  ports = {')));
  const ports: Record<string, number> = {};
  for (const m of block.matchAll(/^ {4}(\w+) = (\d+);/gm)) ports[m[1]!] = Number(m[2]);
  return ports;
}
const portsOnLines = (text: string, about: RegExp): number[] =>
  text
    .split('\n')
    .filter((line) => about.test(line))
    .flatMap((line) => [...line.matchAll(/:(\d{3,5})\b/g)].map((m) => Number(m[1])));

const TASK_VERB_SOURCES = ['devenv/README.md', EXAMPLE, 'apps/local-sim/README.md', ...WIKI];
const TASK_VERBS_ALLOWED: Record<string, string> = {
  'up:dev': 'named only to say the verb was removed',
  'up:stg': 'named only to say the verb was removed',
};

const OPTIONS_ALLOWED: Record<string, string> = {
  'stackDefaults.hub': 'an open env map: its keys are the hub env names, not option declarations',
  'stackDefaults.spoke': 'an open env map: its keys are the spoke env names, not option declarations',
};
const optionDeclared = (path: string, declared: Set<string>): boolean =>
  declared.has(path) || Object.keys(OPTIONS_ALLOWED).some((root) => path.startsWith(`${root}.`));

const PATHS_ALLOWED: Record<string, string> = {
  '.env': 'gitignored by design: the operator writes it',
  '.envrc.local': 'gitignored by design: the operator writes it',
  '.pre-commit-config.yaml': 'gitignored by design: devenv shell entry generates it per checkout',
  '.env.example': 'named only to say the repo deliberately tracks none',
  'apps/api/dist/main': 'build output, named as what a stale process runs',
  'packages/plugins/ufm': 'withheld from the public mirror; named to say the simulated UFM needs it',
  'packages/plugins/ufm/test/stub-ufm': 'withheld from the public mirror; the stub the simulated UFM serves',
  'devenv/modules/private': 'withheld from the public mirror; a private app registers its devenv wiring there',
};

const PROSE_SOURCES = [...WIKI, ...READMES, EXAMPLE];
const REPO_PATH_VARS_ALLOWED: Record<string, string> = {};

const SURFACE_SOURCES = [
  ...WIKI,
  'apps/local-lab-web/src/lib/tour-steps.ts',
  'apps/local-lab-web/src/features/config/baremetal-status.tsx',
  'apps/local-lab-web/src/features/config/fleet-page.tsx',
  'apps/local-lab/src/fleet/fleet-topology.service.ts',
];
const SURFACES_ALLOWED: Record<string, string> = {};

const REDFISH_DOCS = ['apps/local-sim/README.md', 'devenv/README.md'];
const SEED_DOCS = ['apps/local-sim/README.md', 'apps/local-sim/sql-seed/README.md'];
const PORT_COPIES: [string, RegExp, string][] = [
  ['apps/docs/vite.config.ts', /process\.env\.PORT \|\| (\d+)/, 'docs'],
  ['apps/local-lab-web/src/lib/wiki/wiki-port.tsx', /lab: \{ key: 'lab', slotZero: (\d+) \}/, 'lab'],
  ['apps/local-lab-web/src/lib/wiki/wiki-port.tsx', /'lab-web': \{ key: 'labWeb', slotZero: (\d+) \}/, 'labWeb'],
  ['apps/local-lab/src/ports.ts', /^ {2}lab: (\d+),/m, 'lab'],
  ['apps/local-lab/src/ports.ts', /^ {2}labWeb: (\d+),/m, 'labWeb'],
  ['apps/local-lab/src/ports.ts', /^ {2}hubWeb: (\d+),/m, 'hubWeb'],
  ['apps/local-lab/src/ports.ts', /^ {2}nginx: (\d+),/m, 'nginx'],
  ['apps/local-lab/src/ports.ts', /^ {2}postgres: (\d+),/m, 'postgres'],
  ['apps/local-lab/src/ports.ts', /^ {2}redis: (\d+),/m, 'redis'],
  ['apps/local-lab/src/ports.ts', /^ {2}thanosQueryHttp: (\d+),/m, 'thanosQueryHttp'],
  ['apps/local-lab/src/ports.ts', /^ {2}ufmSim: (\d+),/m, 'ufmSim'],
];

describe('operator docs drift', () => {
  it('cites only task verbs the Taskfiles define', () => {
    const verbs = taskVerbs();
    expect(verbs.has('up')).toBe(true);
    expect(taskVerbsCited('( cd "$ROOT" && task up )')).toEqual(['up']);

    const missing = TASK_VERB_SOURCES.flatMap((file) =>
      codeIn(file)
        .flatMap(taskVerbsCited)
        .filter((verb) => !verbs.has(verb) && !(verb in TASK_VERBS_ALLOWED))
        .map((verb) => `${file}: task ${verb}`),
    );
    expect([...new Set(missing)]).toEqual([]);
  });

  it('names only devenv options the modules declare', () => {
    const declared = declaredOptions();
    expect(declared.has('fleet.autoStart')).toBe(true);
    expect(declared.has('fleet.mode')).toBe(false);

    const cited: [string, string[]][] = [
      [EXAMPLE, exampleOptions(read(EXAMPLE))],
      ['devenv/README.md', knobTableOptions(read('devenv/README.md'))],
      ['apps/docs/content/get-started/sim-lab.mdx', mdxOptions(read('apps/docs/content/get-started/sim-lab.mdx'))],
    ];
    expect(cited[0]![1]).toContain('fleet.zones');
    expect(cited[1]![1]).toContain('fleet.autoStart');

    const undeclared = cited.flatMap(([file, options]) =>
      options.filter((option) => !optionDeclared(option, declared)).map((option) => `${file}: ${option}`),
    );
    expect([...new Set(undeclared)]).toEqual([]);
  });

  it('cites only repo paths that exist', () => {
    expect(citedPaths('devenv/README.md')).toContain('apps/local-lab/README.md');
    expect(pathExists('devenv/README.md', 'apps/local-lab/README.md')).toBe(true);

    const missing = READMES.flatMap((file) =>
      citedPaths(file)
        .filter((path) => !(path in PATHS_ALLOWED) && !pathExists(file, path))
        .map((path) => `${file}: ${path}`),
    );
    expect([...new Set(missing)]).toEqual([]);
  });

  it('says the seed runner applies only the generated SQL', () => {
    expect(read('apps/local-sim/scripts/tasks/sql-seed-run.sh')).toContain('Apply the generated SQL in numeric order');

    expect(SEED_DOCS.filter((file) => /static \+ generated SQL/.test(read(file)))).toEqual([]);
  });

  it('teaches no devenv process verb but down, and no repo path the devenv does not derive', () => {
    expect(refusedProcessVerbs('devenv processes down')).toEqual([]);
    expect(refusedProcessVerbs('devenv processes restart lab')).toEqual(['restart']);
    const derived = derivedRepoPathVars();
    expect(derived.has('HUB_REPO_PATH')).toBe(true);

    const offenders = PROSE_SOURCES.flatMap((file) => {
      const text = read(file);
      return [
        ...refusedProcessVerbs(text).map((verb) => `${file}: devenv processes ${verb}`),
        ...repoPathVars(text)
          .filter((name) => !derived.has(name) && !(name in REPO_PATH_VARS_ALLOWED))
          .map((name) => `${file}: ${name}`),
      ];
    });
    expect([...new Set(offenders)]).toEqual([]);

    const restart = /LAB_RESTART_COMMAND = '([^']+)'/.exec(read('apps/local-lab-web/src/lib/wiki/constants.ts'))?.[1];
    expect(restart).toBeDefined();
    expect(read('devenv/README.md')).toContain(restart!);
  });

  it('names only UI surfaces the control-center sidebar has', () => {
    const sections = sidebarSections();
    expect(surfaceResolves('Configuration → Fleet nodes', sections)).toBe(true);
    expect(surfaceResolves('Build → iPXE', sections)).toBe(false);

    const dangling = SURFACE_SOURCES.flatMap((file) =>
      namedSurfaces(read(file))
        .filter((surface) => !(surface in SURFACES_ALLOWED) && !surfaceResolves(surface, sections))
        .map((surface) => `${file}: ${surface}`),
    );
    expect([...new Set(dangling)]).toEqual([]);
  });

  it('reads unparenthesized via and Run-then chains as surface names', () => {
    expect(namedSurfaces("re-bake via Build → iPXE'")).toEqual(['Build → iPXE']);
    expect(namedSurfaces('Run Build then iPXE.')).toEqual(['Build → iPXE']);
  });

  it('states the ports ports.nix declares', () => {
    const ports = nixPorts();
    expect(ports.redfish).toBe(8443);

    const redfish = REDFISH_DOCS.flatMap((file) =>
      portsOnLines(read(file), /sushy|redfish/i)
        .filter((port) => port !== ports.redfish)
        .map((port) => `${file}: sushy/redfish :${port}`),
    );
    const copies = PORT_COPIES.flatMap(([file, pattern, key]) => {
      const found = pattern.exec(read(file))?.[1];
      return Number(found) === ports[key] ? [] : [`${file}: ${key} ${found ?? 'missing'} ≠ ${ports[key]}`];
    });
    expect([...redfish, ...copies]).toEqual([]);
  });
});
