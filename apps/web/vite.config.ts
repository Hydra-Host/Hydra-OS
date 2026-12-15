import {
  isWebvmTerminalPath,
  WEBVM_TERMINAL_HTML,
  WEBVM_TERMINAL_ISOLATION_HEADERS,
} from '@hydrahost/plugin-webvm-terminal/server';
import { resolveBrand } from '@hydrahost/plugins-config/brand';
import { BROWSER_SHARED_PACKAGES } from '@hydrahost/plugins-config/shared';
import { REACT_SINGLETON_DEDUPE } from '@repo/vite-config/dedupe';
import {
  DEV_PROXY_FORWARDING,
  devAllowedHosts,
  devBindHost,
  devEnvConfigStub,
  devStaffHostForwarding,
  devStrictPort,
} from '@repo/vite-config/dev-server';
import { type EntryChunkSize, entrySizeViolations } from '@repo/vite-config/entry-size-budget';
import { pluginImportGuard } from '@repo/vite-config/plugin-import-guard';
import { duplicateSharedPackages } from '@repo/vite-config/shared-package-guard';
import tailwindcss from '@tailwindcss/vite';
import { devtools } from '@tanstack/devtools-vite';
import tanstackRouter from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import { createRequire } from 'node:module';
import path from 'path';
import { defineConfig, type Plugin, searchForWorkspaceRoot } from 'vite';
import { brandPlugin } from './src/brand-plugin';

const webRequire = createRequire(import.meta.url);
const pluginsConfigPkgPath = path.resolve(__dirname, '../../packages/plugins-config/package.json');
const webImporter = path.resolve(__dirname, './src/main.tsx');

function isInjectedWorkspaceId(id: string): boolean {
  return id === '@repo/ui' || id.startsWith('@repo/ui/') || id === 'lucide-react' || id.startsWith('lucide-react/');
}

function resolveInjectedWorkspacePackages(): Plugin {
  return {
    name: 'resolve-injected-workspace-packages',
    enforce: 'pre',
    async resolveId(id, _importer, options) {
      if (!isInjectedWorkspaceId(id)) return undefined;
      const resolved = await this.resolve(id, webImporter, { ...options, skipSelf: true });
      return resolved ?? undefined;
    },
  };
}

function optionalPluginPackageIds(pkg: unknown): string[] {
  if (typeof pkg !== 'object' || pkg === null || !('optionalDependencies' in pkg)) return [];
  const deps = pkg.optionalDependencies;
  if (typeof deps !== 'object' || deps === null) return [];
  return Object.keys(deps).filter((id) => id.startsWith('@hydrahost/plugin-'));
}

// Owned by withheld plugins rather than by apps/web, so they are absent from the public mirror.
// Vite only warns on an unresolvable include, but a warning naming a nonexistent package misleads.
const optionalPrebundle = ['react-simple-maps'].filter((id) => {
  try {
    webRequire.resolve(id);
    return true;
  } catch {
    return false;
  }
});

const pluginsConfigPkg: unknown = JSON.parse(fs.readFileSync(pluginsConfigPkgPath, 'utf8'));

// Serves `/webvm-terminal` as its own cross-origin-isolated popup document (SharedArrayBuffer for
// CheerpX); the main app deliberately carries no COOP/COEP — isolation breaks third-party iframes.
function webvmTerminalHeaders(): Plugin {
  return {
    name: 'webvm-terminal-headers',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        // Fast path: most requests (HMR pings, /src/*, assets) skip the work.
        const url = req.url ?? '';
        if (!url.startsWith('/webvm-terminal')) return next();
        const pathname = url.split('?')[0];
        if (isWebvmTerminalPath(pathname)) {
          for (const [name, value] of Object.entries(WEBVM_TERMINAL_ISOLATION_HEADERS)) {
            res.setHeader(name, value);
          }
          if (pathname !== WEBVM_TERMINAL_HTML) {
            req.url = WEBVM_TERMINAL_HTML + url.slice(pathname.length);
          }
        }
        next();
      });
    },
  };
}

// a shared package bundled twice gives a plugin chunk its own React or router, and its context lookups fail.
function sharedPackageGuard(): Plugin {
  return {
    name: 'shared-package-guard',
    apply: 'build',
    generateBundle() {
      const copies = [...duplicateSharedPackages(this.getModuleIds(), BROWSER_SHARED_PACKAGES)].map(
        ([name, dirs]) => `shared package ${name} is bundled from ${dirs.length} copies: ${dirs.join(', ')}`,
      );
      if (copies.length > 0) this.error(copies.join('\n'));
    },
  };
}

// UTF-8 bytes of the written chunk before compression: the measured size plus 5 percent, rounded up to the next 10 000.
const ENTRY_SIZE_BUDGETS: Readonly<Record<string, number>> = {
  main: 2560000,
  webvmTerminal: 20000,
};

// growth of an entry chunk past its budget fails the build instead of slowing the first load.
function entrySizeBudget(): Plugin {
  return {
    name: 'entry-size-budget',
    apply: 'build',
    // Vite adds the preload map after a plugin's generateBundle, so only writeBundle sees the shipped size.
    writeBundle(_options, bundle) {
      const entries: EntryChunkSize[] = [];
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk' && output.isEntry) {
          entries.push({ name: output.name, bytes: Buffer.byteLength(output.code, 'utf8') });
        }
      }
      const violations = entrySizeViolations(entries, ENTRY_SIZE_BUDGETS);
      if (violations.length > 0) this.error(violations.join('\n'));
    },
  };
}

export default defineConfig(() => {
  const brand = resolveBrand({ env: process.env, cwd: path.resolve(__dirname, '../..') });

  return {
    plugins: [
      brandPlugin(brand),
      resolveInjectedWorkspacePackages(),
      devtools(),
      tanstackRouter({ target: 'react', autoCodeSplitting: true }),
      react(),
      tailwindcss(),
      webvmTerminalHeaders(),
      devEnvConfigStub(),
      sharedPackageGuard(),
      entrySizeBudget(),
      pluginImportGuard(),
    ],
    resolve: {
      alias: {
        // the built sdk is commonjs, so its require loads the commonjs build of the router: a second copy, whose hooks
        // find no provider. A prebundled entry does the same. The source imports the copy that the host imports.
        '@hydrahost/plugin-sdk/router': path.resolve(__dirname, '../../packages/plugin-sdk/src/router.ts'),
        '@': path.resolve(__dirname, './src'),
        '~': path.resolve(__dirname, './src'),
      },
      dedupe: [
        ...new Set([...REACT_SINGLETON_DEDUPE, ...BROWSER_SHARED_PACKAGES]),
        // Injected workspace copies resolve from the workspace root, not apps/web/node_modules.
        '@repo/ui',
        'lucide-react',
        'sonner',
        'react-hook-form',
        '@hookform/resolvers',
      ],
    },
    optimizeDeps: {
      include: [
        '@repo/database',
        '@hydrahost/plugin-sdk',
        // the slot context must be one instance for the host and every plugin chunk.
        '@hydrahost/plugin-sdk/react',
        // CJS plugin manifests only expose named exports after esbuild interop.
        '@hydrahost/plugins-config/frontend',
        '@tanstack/react-router',
        // Lazily loaded by the webvm-terminal plugin; pre-bundled so the first VM boot doesn't
        // hit a "new dependencies optimized" reload mid-initialization.
        '@xterm/xterm',
        '@xterm/addon-fit',
        ...optionalPrebundle,
      ],
      // Contract schemas must hot-reload with form changes; a pre-bundled copy can silently validate the old shape.
      // plugin frontends stay out of the plugins-config prebundle, so dev serves their live modules.
      exclude: ['@repo/api-client', '@repo/cli', ...optionalPluginPackageIds(pluginsConfigPkg)],
    },
    build: {
      commonjsOptions: {
        include: [
          /node_modules/,
          /packages[\\/]database/,
          /packages[\\/]api-client/,
          /packages[\\/]plugin-sdk/,
          /packages[\\/]plugins-config/,
        ],
      },
      rollupOptions: {
        input: {
          main: path.resolve(__dirname, 'index.html'),
          // The cross-origin-isolated popup document (see webvmTerminalHeaders).
          webvmTerminal: path.resolve(__dirname, 'webvm-terminal.html'),
        },
      },
    },
    server: {
      host: devBindHost(),
      allowedHosts: devAllowedHosts(),
      // The dev bundle carries an injected runtime config, so nothing may read this server cross-origin.
      cors: false,
      port: Number(process.env.PORT || 5173),
      strictPort: devStrictPort(),
      // An operator-root brand lives outside the workspace, where dev serves only allowed folders.
      fs: { allow: [searchForWorkspaceRoot(__dirname), ...(brand === null ? [] : [brand.packageDir])] },
      // COOP/COEP are NOT set globally — cross-origin isolation breaks embedded third-party
      // iframes; `webvmTerminalHeaders` sets them per-document instead.
      proxy: {
        '/api': {
          target: process.env.API_PROXY_TARGET || 'http://localhost:3000',
          ...DEV_PROXY_FORWARDING,
          ...devStaffHostForwarding(),
        },
      },
    },
  };
});
