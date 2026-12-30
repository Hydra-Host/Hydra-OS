import { API_PREFIX } from '@hydrahost/plugin-sdk';
import { initContract } from '@ts-rest/core';
import { z } from 'zod';

import {
  GrantListResponseSchema,
  GrantRequestSchema,
  GrantResponseSchema,
  LedgerListResponseSchema,
  NetbirdErrorResponseSchema,
  NetbirdZoneListResponseSchema,
  PlanResultSchema,
  ReconcileAllResultSchema,
  ReconcileResultSchema,
  ZoneControllerSetupKeyRequestSchema,
  ZoneControllerSetupKeyResponseSchema,
} from './schemas';

const c = initContract();

const ZonePathParamsSchema = z.object({
  zoneId: z.string().uuid().describe('Zone UUID, of a zone that any organization owns.'),
});

export const contractFragment = c.router(
  {
    netbirdListZones: {
      method: 'GET',
      path: '/plugins/netbird-zone-access/zones',
      responses: { 200: NetbirdZoneListResponseSchema, 403: NetbirdErrorResponseSchema },
      summary: 'List the zones NetBird access is managed for',
      description:
        'Returns every active zone of every organization, then every soft-deleted zone the ledger still holds objects for, with the name of the owning organization. Requires the netbird:read permission and an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID).',
    },
    netbirdReconcileZone: {
      method: 'POST',
      path: '/plugins/netbird-zone-access/zones/:zoneId/reconcile',
      pathParams: ZonePathParamsSchema,
      body: z.object({}),
      responses: {
        200: ReconcileResultSchema,
        400: NetbirdErrorResponseSchema,
        403: NetbirdErrorResponseSchema,
        404: NetbirdErrorResponseSchema,
        409: NetbirdErrorResponseSchema,
      },
      summary: 'Reconcile NetBird access for a zone',
      description:
        'Recomputes and applies the NetBird network, groups, and setup keys that back a zone, converging the provider to match the desired state and returning the resulting reconciliation summary. A soft-deleted zone, or a zone that is pending approval, is torn down instead: its active grants are revoked, then every object the ledger holds for it is deleted. A zone id with no Zone row returns 404 and nothing is torn down. In plan mode (NETBIRD_MODE=plan) it computes the same reconcile or teardown, sends no write to NetBird or the ledger, revokes no grant, and returns the writes in plan. One reconcile or teardown of a zone runs at a time across the hub, the nightly pass and the zone events included: a call waits up to a minute for the one running, then returns 409. Requires the netbird:reconcile permission and an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID), and works on a zone of any organization.',
    },
    netbirdReconcileAllZones: {
      method: 'POST',
      path: '/plugins/netbird-zone-access/reconcile',
      body: z.object({}),
      responses: {
        200: ReconcileAllResultSchema,
        403: NetbirdErrorResponseSchema,
        409: NetbirdErrorResponseSchema,
      },
      summary: 'Reconcile NetBird access for every zone',
      description:
        'Runs the nightly pass now: reconciles every approved zone, then tears down each soft-deleted or pending-approval zone the ledger still holds, a capped number per pass, revoking its active grants first. A ledgered zone with no Zone row is reported and never torn down. In plan mode (NETBIRD_MODE=plan) the pass sends no write to NetBird or the ledger, revokes no grant, and every result lists its writes in plan. Returns 409 while the nightly pass or another reconcile of every zone is running. Requires the netbird:reconcile permission and an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID).',
    },
    netbirdPlanZone: {
      method: 'GET',
      path: '/plugins/netbird-zone-access/zones/:zoneId/reconcile/plan',
      pathParams: ZonePathParamsSchema,
      responses: {
        200: PlanResultSchema,
        400: NetbirdErrorResponseSchema,
        403: NetbirdErrorResponseSchema,
        404: NetbirdErrorResponseSchema,
      },
      summary: 'Plan the NetBird reconcile of a zone',
      description:
        'Computes the reconcile of a zone, or the teardown of a soft-deleted or pending-approval zone, and returns every create, update and delete it would make on NetBird, without sending any of them. The first run against objects another reconciler built reads this before it runs. Requires the netbird:read permission and an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID), and works on a zone of any organization.',
    },
    netbirdListLedger: {
      method: 'GET',
      path: '/plugins/netbird-zone-access/zones/:zoneId/ledger',
      pathParams: ZonePathParamsSchema,
      responses: {
        200: LedgerListResponseSchema,
        400: NetbirdErrorResponseSchema,
        403: NetbirdErrorResponseSchema,
        404: NetbirdErrorResponseSchema,
      },
      summary: 'List NetBird reconciliation ledger for a zone',
      description:
        'Returns the audit ledger of NetBird reconciliation actions taken for the zone, newest first, so operators can trace what was created, updated, or removed on the provider. A soft-deleted zone keeps its rows until its teardown removes them. Requires the netbird:read permission and an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID), and works on a zone of any organization.',
    },
    netbirdMintBridgeSetupKey: {
      method: 'POST',
      path: '/plugins/netbird-zone-access/zones/:zoneId/bridge-setup-key',
      pathParams: ZonePathParamsSchema,
      body: ZoneControllerSetupKeyRequestSchema,
      responses: {
        200: ZoneControllerSetupKeyResponseSchema,
        400: NetbirdErrorResponseSchema,
        403: NetbirdErrorResponseSchema,
        404: NetbirdErrorResponseSchema,
        503: NetbirdErrorResponseSchema,
      },
      summary: 'Mint the NetBird setup key of one zone controller',
      description:
        'Issues a non-ephemeral one-off NetBird setup key, valid for an hour, that enrolls one zone controller of the zone as a permanent peer in the zone group and the shared `Brokkr Bridges` group. The plaintext key is returned exactly once. Only its NetBird ID is kept, under the zone and the zone controller. Once that record is written, the older keys of the same zone controller are deleted; a key of another zone controller is never touched. Returns 400 until the zone has been reconciled, 404 for a zone that is not active or a device that is not a zone controller of the zone, and 503 while the plugin runs in plan mode (NETBIRD_MODE=plan). Requires the netbird:mint-setup-key permission and an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID), and works on a zone of any organization.',
    },
    netbirdRequestGrant: {
      method: 'POST',
      path: '/plugins/netbird-zone-access/grants',
      body: GrantRequestSchema,
      responses: {
        200: GrantResponseSchema,
        400: NetbirdErrorResponseSchema,
        403: NetbirdErrorResponseSchema,
        404: NetbirdErrorResponseSchema,
        503: NetbirdErrorResponseSchema,
      },
      summary: 'Request a NetBird access grant',
      description:
        'Issues a NetBird access grant for the requested zone, returning the created grant together with the setup key material the caller needs to join the network. Returns 400 until the zone has been reconciled, 404 for a zone that is not active, and 503 while the plugin runs in plan mode (NETBIRD_MODE=plan). Requires the netbird:request-grant permission and an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID), and works on a zone of any organization.',
    },
    netbirdListGrants: {
      method: 'GET',
      path: '/plugins/netbird-zone-access/grants',
      query: z.object({
        zoneId: z.string().uuid().optional().describe('Restrict the results to grants issued for this zone.'),
      }),
      responses: { 200: GrantListResponseSchema, 400: NetbirdErrorResponseSchema, 403: NetbirdErrorResponseSchema },
      summary: 'List NetBird access grants',
      description:
        'Returns the NetBird access grants that are not revoked and not expired, of every zone of every organization, newest first, optionally filtered to a single zone via the zoneId query parameter. Requires the netbird:read permission and an instance operator or a member of the admin organization (HYDRAOS_OPERATOR_ORG_ID).',
    },
  },
  { pathPrefix: API_PREFIX },
);
