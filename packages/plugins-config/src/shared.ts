interface SharedPackage {
  name: string;
  browser: boolean;
  deprecated?: true;
}

// packages that carry identity or state the hub gives its plugins; an operator-root plugin must load the hub's copy.
// browser marks the web build's dedupe set; zod stays off it because zod 4 is also in the tree.
const SHARED: readonly SharedPackage[] = [
  { name: '@hydrahost/plugin-sdk', browser: true },
  { name: '@nestjs/axios', browser: false, deprecated: true },
  { name: '@nestjs/bullmq', browser: false },
  { name: '@nestjs/common', browser: false },
  { name: '@nestjs/config', browser: false },
  { name: '@nestjs/core', browser: false },
  { name: '@nestjs/event-emitter', browser: false },
  { name: '@nestjs/microservices', browser: false, deprecated: true },
  { name: '@nestjs/platform-express', browser: false },
  { name: '@nestjs/schedule', browser: false },
  { name: '@nestjs/serve-static', browser: false, deprecated: true },
  { name: '@nestjs/swagger', browser: false, deprecated: true },
  { name: '@nestjs/throttler', browser: false, deprecated: true },
  { name: '@tanstack/react-query', browser: true },
  { name: '@tanstack/react-router', browser: true },
  { name: '@ts-rest/core', browser: false },
  { name: '@ts-rest/nest', browser: false },
  { name: '@ts-rest/open-api', browser: false },
  { name: '@ts-rest/react-query', browser: true },
  { name: 'react', browser: true },
  { name: 'react-dom', browser: true },
  { name: 'reflect-metadata', browser: false },
  { name: 'rxjs', browser: false },
  { name: 'zod', browser: false },
];

export const SHARED_PACKAGES: readonly string[] = SHARED.map((entry) => entry.name);

export const BROWSER_SHARED_PACKAGES: readonly string[] = SHARED.filter((entry) => entry.browser).map(
  (entry) => entry.name,
);

// the hub no longer imports these: it ships them for operator-root plugins until the SDK major that drops them.
export const DEPRECATED_SHARED_PACKAGES: readonly string[] = SHARED.filter((entry) => entry.deprecated).map(
  (entry) => entry.name,
);

// a root install holds nothing in these scopes, so a scoped package missing from the list cannot load a second copy.
export const SHARED_SCOPES: readonly string[] = ['@nestjs/', '@ts-rest/'];
