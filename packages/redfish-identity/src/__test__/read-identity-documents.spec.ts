import { describe, expect, it } from 'vitest';

import { EMPTY_IDENTITY_DOCUMENTS } from '../identity-documents';
import {
  MANAGER,
  mutateTree,
  SERVICE_ROOT,
  SYSTEM,
  SYSTEMS,
  treeFetch,
  vectorOf,
  type RedfishTree,
} from '../identity-vectors.fixture';
import { readIdentityDocuments, type IdentityDocumentsRead } from '../read-identity-documents';

const DELL = vectorOf('dell/idrac9/r760xa').tree;
const BASEBOARD = '/redfish/v1/Systems/HGX_Baseboard_0';

async function walk(
  tree: RedfishTree,
  rootPath: string | null = SERVICE_ROOT,
): Promise<IdentityDocumentsRead & { readonly queried: readonly string[] }> {
  const queried: string[] = [];
  const fetch = treeFetch(tree);
  const read = await readIdentityDocuments(rootPath, (path) => {
    queried.push(path);
    return fetch(path);
  });
  return { ...read, queried };
}

describe('readIdentityDocuments', () => {
  it('follows the links from the ServiceRoot to the host System and its Manager', async () => {
    const { documents, systemPath, failure, queried } = await walk(DELL);

    expect(queried).toEqual([SERVICE_ROOT, SYSTEMS, SYSTEM, MANAGER]);
    expect(systemPath).toBe(SYSTEM);
    expect(failure).toBeNull();
    expect(documents.serviceRoot.Vendor).toBe('Dell');
    expect(documents.system.Model).toBe('PowerEdge R760xa');
    expect(documents.manager.Model).toBe('16G Monolithic');
  });

  it('reads the host System when an accelerator baseboard is listed first', async () => {
    const tree = mutateTree(DELL, [
      { path: SYSTEMS, replace: { Members: [{ '@odata.id': BASEBOARD }, { '@odata.id': SYSTEM }] } },
      { path: BASEBOARD, replace: { Model: 'HGX' } },
    ]);
    const { documents, systemPath } = await walk(tree);

    expect(systemPath).toBe(SYSTEM);
    expect(documents.system.Model).toBe('PowerEdge R760xa');
    expect(documents.manager.Model).toBe('16G Monolithic');
  });

  it.each([
    { document: 'serviceRoot', path: SERVICE_ROOT, reads: 1, vendor: null, model: null, systemPath: null },
    { document: 'systems', path: SYSTEMS, reads: 2, vendor: 'Dell', model: null, systemPath: null },
    { document: 'system', path: SYSTEM, reads: 3, vendor: 'Dell', model: null, systemPath: null },
    { document: 'manager', path: MANAGER, reads: 4, vendor: 'Dell', model: 'PowerEdge R760xa', systemPath: SYSTEM },
  ])('stops at a failed $document read and keeps the documents before it', async (expected) => {
    const read = await walk(mutateTree(DELL, [{ path: expected.path, remove: true }]));

    expect(read.failure).toEqual({
      code: 'identityUnreadable',
      document: expected.document,
      path: expected.path,
      reason: 'httpError',
    });
    expect(read.queried).toHaveLength(expected.reads);
    expect(read.documents.serviceRoot.Vendor).toBe(expected.vendor);
    expect(read.documents.system.Model).toBe(expected.model);
    expect(read.systemPath).toBe(expected.systemPath);
  });

  it('reports a System without a Manager link as linkMissing', async () => {
    const { failure, queried } = await walk(mutateTree(DELL, [{ path: SYSTEM, patch: { Links: {} } }]));

    expect(failure).toEqual({ code: 'identityUnreadable', document: 'manager', path: null, reason: 'linkMissing' });
    expect(queried).toEqual([SERVICE_ROOT, SYSTEMS, SYSTEM]);
  });

  it('fetches nothing without a ServiceRoot path', async () => {
    const read = await walk(DELL, null);

    expect(read).toEqual({
      documents: EMPTY_IDENTITY_DOCUMENTS,
      systemPath: null,
      failure: { code: 'identityUnreadable', document: 'serviceRoot', path: null, reason: 'linkMissing' },
      queried: [],
    });
  });
});
