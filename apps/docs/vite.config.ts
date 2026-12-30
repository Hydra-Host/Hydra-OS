import { D2 } from '@d2lang/d2';
import { resolvePluginDocs } from '@hydrahost/plugins-config/docs';
import mdx from '@mdx-js/rollup';
import { REACT_SINGLETON_DEDUPE } from '@repo/vite-config/dedupe';
import { devAllowedHosts, devBindHost, devStrictPort } from '@repo/vite-config/dev-server';
import tailwindcss from '@tailwindcss/vite';
import tanstackRouter from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import { fromHtml } from 'hast-util-from-html';
import path from 'path';
import rehypePrettyCode from 'rehype-pretty-code';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMdxFrontmatter from 'remark-mdx-frontmatter';
import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite';

import {
  createCollectionTracker,
  escapeGlob,
  mdxFiles,
  pluginDocsModule,
  pluginSearchTexts,
  type PluginDocsSource,
} from './plugin-docs';

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  value?: string;
}

function hastText(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(hastText).join('');
}

// Renders ```d2 fences to inline SVG at compile time (@d2lang/d2 WASM, no system binary).
function rehypeD2() {
  return async (tree: HastNode) => {
    const targets: { parent: HastNode; index: number; source: string }[] = [];
    const walk = (node: HastNode) => {
      node.children?.forEach((child, index) => {
        const code = child.tagName === 'pre' ? child.children?.[0] : undefined;
        const classes = code?.properties?.className;
        if (code?.tagName === 'code' && Array.isArray(classes) && classes.includes('language-d2')) {
          targets.push({ parent: node, index, source: hastText(code) });
          return;
        }
        walk(child);
      });
    };
    walk(tree);
    if (targets.length === 0) return;

    const d2 = new D2();
    try {
      for (const target of targets) {
        const compiled = await d2.compile({
          fs: { index: target.source },
          options: { layout: 'elk', themeID: 200, pad: 16 },
        });
        const svg = await d2.render(compiled.diagram, compiled.renderOptions);
        const fragment = fromHtml(svg, { fragment: true, space: 'svg' });
        target.parent.children![target.index] = {
          type: 'element',
          tagName: 'figure',
          properties: { className: ['d2-diagram'] },
          children: fragment.children,
        };
      }
    } finally {
      // Free the WASM worker so vite build can exit.
      const worker: unknown = Reflect.get(d2, 'worker');
      if (worker && typeof Reflect.get(Object(worker), 'terminate') === 'function') {
        void Reflect.get(Object(worker), 'terminate').call(worker);
      }
    }
  };
}

const pluginDocsTracker = createCollectionTracker();

const SEARCH_INDEX_VIRTUAL_ID = 'virtual:docs-search-index';
const SEARCH_INDEX_RESOLVED_ID = `\0${SEARCH_INDEX_VIRTUAL_ID}`;

// Serves the docs search corpus (content-relative path -> lowercased MDX source)
// as a lazy virtual module; the MDX plugin owns real .mdx imports, so ?raw is unusable.
function docsSearchIndexPlugin(pluginDocSources: readonly PluginDocsSource[]): Plugin {
  const VIRTUAL_ID = SEARCH_INDEX_VIRTUAL_ID;
  const RESOLVED_ID = SEARCH_INDEX_RESOLVED_ID;
  const contentRoot = path.resolve(__dirname, 'content');
  return {
    name: 'docs-search-index',
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_ID;
    },
    load(id) {
      if (id !== RESOLVED_ID) return;
      const texts: Record<string, string> = {};
      for (const full of mdxFiles(contentRoot)) {
        this.addWatchFile(full);
        texts[path.relative(contentRoot, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8').toLowerCase();
      }
      const pluginDocs = pluginDocsTracker.collect(pluginDocSources);
      for (const page of pluginDocs.pages) this.addWatchFile(page.abs);
      Object.assign(texts, pluginSearchTexts(pluginDocs));
      return `export default ${JSON.stringify(texts)};`;
    },
  };
}

// Serves the pages that enabled plugins declare in their hydraos `docs` key as a virtual module
// the manifest merges with the core content. See plugins-config resolvePluginDocs.
function pluginDocsPlugin(pluginDocSources: readonly PluginDocsSource[]): Plugin {
  const VIRTUAL_ID = 'virtual:plugin-docs';
  const RESOLVED_ID = `\0${VIRTUAL_ID}`;
  return {
    name: 'plugin-docs',
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    config() {
      return { server: { watch: { ignored: pluginDocSources.map((source) => `!${escapeGlob(source.dir)}/**`) } } };
    },
    configureServer(server) {
      const dirs = pluginDocSources.map((source) => source.dir);
      server.watcher.add(dirs);
      const refresh = (file: string, recoverOnly = false) => {
        if (!file.endsWith('.mdx') || !dirs.some((dir) => !path.relative(dir, file).startsWith('..'))) return;
        if (recoverOnly && !pluginDocsTracker.hasFailed()) return;
        for (const virtualId of [RESOLVED_ID, SEARCH_INDEX_RESOLVED_ID]) {
          const mod = server.moduleGraph.getModuleById(virtualId);
          if (mod) server.moduleGraph.invalidateModule(mod);
        }
        server.ws.send({ type: 'full-reload' });
      };
      server.watcher.on('add', (file) => refresh(file));
      server.watcher.on('unlink', (file) => refresh(file));
      server.watcher.on('change', (file) => refresh(file, true));
    },
    load(id) {
      if (id !== RESOLVED_ID) return;
      const pluginDocs = pluginDocsTracker.collect(pluginDocSources);
      for (const page of pluginDocs.pages) this.addWatchFile(page.abs);
      return pluginDocsModule(pluginDocs);
    },
  };
}

// Serve the generated Redoc page (public/api/index.html) at /api in dev; Vite's static
// layer does not resolve that dir-index the way sirv does in the built image.
function serveApiReferenceDev(): Plugin {
  const file = path.resolve(__dirname, 'public/api/index.html');
  return {
    name: 'serve-api-reference-dev',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url || '').split('?')[0];
        if ((url === '/api' || url === '/api/') && fs.existsSync(file)) {
          res.setHeader('Content-Type', 'text/html');
          res.end(fs.readFileSync(file));
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig(({ command, isPreview }) => {
  const pluginDocSources = resolvePluginDocs();
  return {
    base: command === 'build' || isPreview ? '/docs/' : '/',
    plugins: [
      // MDX docs compile to components; `pre` so output exists before the React plugin runs.
      // The `frontmatter` export feeds src/lib/docs-manifest.ts.
      {
        enforce: 'pre' as const,
        ...mdx({
          providerImportSource: '@mdx-js/react',
          remarkPlugins: [remarkFrontmatter, [remarkMdxFrontmatter, { name: 'frontmatter' }], remarkGfm],
          // Shiki highlighting at compile time; keepBackground off so the docs
          // page owns the code-block surface color.
          rehypePlugins: [
            rehypeD2,
            [rehypePrettyCode, { theme: 'github-dark-default', keepBackground: false, defaultLang: 'text' }],
          ],
        }),
      },
      docsSearchIndexPlugin(pluginDocSources),
      pluginDocsPlugin(pluginDocSources),
      serveApiReferenceDev(),
      tanstackRouter({ target: 'react', autoCodeSplitting: true }),
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
        '~': path.resolve(__dirname, './src'),
      },
      dedupe: REACT_SINGLETON_DEDUPE,
    },
    server: {
      host: devBindHost(),
      allowedHosts: devAllowedHosts(),
      // No proxy here, but the host check and CORS are stated rather than inherited, like the sibling dev servers.
      cors: false,
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), ...pluginDocSources.map((source) => source.dir)] },
      port: Number(process.env.PORT || 5200),
      strictPort: devStrictPort(),
    },
  };
});
