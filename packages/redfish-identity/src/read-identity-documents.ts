import { computerSystemSchema, managerSchema, serviceRootSchema } from './documents';
import {
  EMPTY_IDENTITY_DOCUMENTS,
  hostSystemPath,
  linkPath,
  systemLinkPath,
  systemsCollectionSchema,
  type IdentityDocuments,
} from './identity-documents';
import type { FailedReadReason, IdentityDocumentName, IdentityWarning } from './redfish-identity.types';

export type FetchedDocument =
  | { readonly kind: 'read'; readonly body: Record<string, unknown> }
  | { readonly kind: 'failed'; readonly reason: FailedReadReason };

export type FetchDocument = (path: string) => Promise<FetchedDocument>;

export type IdentityDocumentsRead = {
  readonly documents: IdentityDocuments;
  readonly systemPath: string | null;
  readonly failure: IdentityWarning | null;
};

type DocumentRead =
  | { readonly kind: 'read'; readonly body: Record<string, unknown> }
  | { readonly kind: 'failed'; readonly warning: IdentityWarning };

async function readDocument(
  document: IdentityDocumentName,
  path: string | null,
  fetch: FetchDocument,
): Promise<DocumentRead> {
  if (path === null) {
    return { kind: 'failed', warning: { code: 'identityUnreadable', document, path: null, reason: 'linkMissing' } };
  }
  const fetched = await fetch(path);
  if (fetched.kind === 'read') return fetched;
  return { kind: 'failed', warning: { code: 'identityUnreadable', document, path, reason: fetched.reason } };
}

/** Follows the links from the ServiceRoot to the host System and its Manager, and stops at the first failed read. */
export async function readIdentityDocuments(
  rootPath: string | null,
  fetch: FetchDocument,
): Promise<IdentityDocumentsRead> {
  const root = await readDocument('serviceRoot', rootPath, fetch);
  if (root.kind === 'failed') {
    return { documents: EMPTY_IDENTITY_DOCUMENTS, systemPath: null, failure: root.warning };
  }
  const serviceRoot = serviceRootSchema.parse(root.body);
  const withRoot: IdentityDocuments = { ...EMPTY_IDENTITY_DOCUMENTS, serviceRoot };

  const systems = await readDocument('systems', linkPath(serviceRoot.Systems), fetch);
  if (systems.kind === 'failed') return { documents: withRoot, systemPath: null, failure: systems.warning };
  const systemPath = hostSystemPath(systemsCollectionSchema.parse(systems.body).Members);

  const systemRead = await readDocument('system', systemPath, fetch);
  if (systemRead.kind === 'failed') return { documents: withRoot, systemPath: null, failure: systemRead.warning };
  const system = computerSystemSchema.parse(systemRead.body);
  const withSystem: IdentityDocuments = { ...withRoot, system };

  const manager = await readDocument('manager', systemLinkPath(system, 'ManagedBy'), fetch);
  if (manager.kind === 'failed') return { documents: withSystem, systemPath, failure: manager.warning };
  return { documents: { ...withSystem, manager: managerSchema.parse(manager.body) }, systemPath, failure: null };
}
