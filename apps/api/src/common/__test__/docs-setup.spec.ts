// Guard: API_DOCS_ROUTES must cover each route that registerApiDocs mounts and each directory that it serves assets
// under, because the path alias check reads that list. docs-routes.http.spec.ts proves what each route answers.
import { INestApplication } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API_DOCS_PATHS, API_DOCS_ROUTES } from '../docs-paths';
import { registerApiDocs } from '../docs-setup';

vi.mock('../openapi', () => ({
  generateApiDocument: vi.fn(async () => ({
    openapi: '3.0.0',
    info: { title: 't', version: '1' },
    paths: {},
  })),
}));

const adapterGet = vi.fn();
const use = vi.fn();
const app = {
  get: vi.fn(() => ({})),
  getHttpAdapter: () => ({ get: adapterGet }),
  use,
} as unknown as INestApplication;

describe('registerApiDocs', () => {
  beforeEach(() => {
    adapterGet.mockClear();
    use.mockClear();
  });

  it('serves the Swagger UI assets under the two Swagger paths and lists both directories', async () => {
    await registerApiDocs(app);

    const directories = use.mock.calls.map(([prefix]) => String(prefix));
    expect(directories).toEqual([API_DOCS_PATHS.swaggerV1, API_DOCS_PATHS.swagger]);
    expect(API_DOCS_ROUTES.map(({ path }) => path)).toEqual(
      expect.arrayContaining(directories.map((directory) => `${directory}/{*path}`)),
    );
  });

  it('names in API_DOCS_ROUTES each route that it mounts, or serves it below a listed asset directory', async () => {
    await registerApiDocs(app);

    const listed = API_DOCS_ROUTES.map(({ path }) => path);
    const directories = use.mock.calls.map(([prefix]) => String(prefix));
    const routes = adapterGet.mock.calls.map(([path]) => String(path));
    const uncovered = routes.filter(
      (route) => !listed.includes(route) && !directories.some((directory) => route.startsWith(`${directory}/`)),
    );
    expect(routes).toHaveLength(12);
    expect(uncovered).toEqual([]);
    expect(listed.filter((path) => !path.endsWith('/{*path}')).sort()).toEqual(
      routes.filter((route) => listed.includes(route)).sort(),
    );
  });
});
