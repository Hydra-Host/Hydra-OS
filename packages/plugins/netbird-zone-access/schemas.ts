import { envDefault, envParsed, operatorOrgIdDefault, secretSetting } from '@hydrahost/plugin-sdk';
import { z } from 'zod';
import { LEDGER_KINDS } from './ledger-kinds';

export const NETBIRD_MODES = ['plan', 'apply'] as const;

export const NetbirdModeSchema = z
  .enum(NETBIRD_MODES)
  .describe('Whether the plugin writes to NetBird: plan computes every write and sends none, apply sends them.');

export type NetbirdMode = z.infer<typeof NetbirdModeSchema>;

export function parseNetbirdRouterMasquerade(raw: string): boolean | undefined {
  const value = raw.trim().toLowerCase();
  if (value === '') return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('NETBIRD_ROUTER_MASQUERADE must be true or false');
}

export const NetbirdZoneAccessConfigSchema = z
  .object({
    apiBaseUrl: z
      .string()
      .url('NETBIRD_API_URL must be the URL of the NetBird management API')
      .default(envDefault('NETBIRD_API_URL', 'https://api.netbird.io'))
      .describe(
        'Base URL of the NetBird management API, and the management URL a zone controller setup key returns. Defaults to NetBird cloud; a self-hosted NetBird sets its own, or the token goes to NetBird cloud.',
      ),
    apiToken: secretSetting(z.string())
      .min(1, 'apiToken must be set — provide a NetBird personal access token')
      .default(envDefault('NETBIRD_API_TOKEN'))
      .describe('NetBird personal access token used to authenticate management API calls.'),
    sharedGroupBridges: z
      .string()
      .default(envDefault('NETBIRD_GROUP_BRIDGES', 'Brokkr Bridges'))
      .describe('Name of the shared NetBird group that all zone controller peers belong to.'),
    sharedGroupSupport: z
      .string()
      .default(envDefault('NETBIRD_GROUP_SUPPORT', 'Support Agents'))
      .describe(
        'Comma-separated names of shared NetBird groups that are the sources of every zone support policy. A name NetBird does not have is skipped with a warning; the reconcile fails when none exists.',
      ),
    mode: z
      .string()
      .default(envDefault('NETBIRD_MODE', 'apply'))
      .pipe(NetbirdModeSchema)
      .describe(
        'plan or apply. In plan the cron, the reconcile routes and the zone events compute every write and send none to NetBird or the ledger, and grants and zone controller setup keys are refused with 503. Run plan while another hub holds the same NetBird token.',
      ),
    adminOrganizationId: z
      .string()
      .default(operatorOrgIdDefault())
      .describe(
        'Organization UUID allowed to call every NetBird route besides the instance operator (HYDRAOS_OPERATOR_ORG_ID), the organization whose API key the managed hub reconciles and mints with, where no organization is an instance operator. Empty string disables the org-id grant, leaving only the instance-operator designation.',
      ),
    routerMasquerade: z
      .boolean()
      .default(envParsed('NETBIRD_ROUTER_MASQUERADE', parseNetbirdRouterMasquerade, true))
      .describe(
        'Whether the zone routers rewrite the source address of mesh traffic to their own address (NETBIRD_ROUTER_MASQUERADE, true or false). The reconcile sets the flag on every router it manages. False keeps the address of the mesh peer, and every zone network needs a return route for the mesh address range through the zone controller first.',
      ),
  })
  .describe('netbird-zone-access plugin settings.');

export type NetbirdZoneAccessConfig = z.infer<typeof NetbirdZoneAccessConfigSchema>;

export const LedgerKindSchema = z
  .enum(LEDGER_KINDS)
  .describe(
    'Kind of NetBird object tracked in the reconciliation ledger. bridgeGroup, hostsGroup, policyBridgeHosts and policyHydraAdmins name objects of the retired per-zone layout that the reconcile deletes; bridgeRole names a bridge enrollment Vault role an earlier reconciler wrote, which the plugin never touches; bridgeSetupKey names the one zone-wide bridge key an earlier version minted, which only a teardown deletes, since bridge keys are now recorded per bridge.',
  );

export type LedgerKind = z.infer<typeof LedgerKindSchema>;

export const NetworkResourceRowSchema = z
  .object({
    zoneId: z.string().uuid().describe('Zone this network resource belongs to.'),
    address: z.string().describe('CIDR or host address exposed by the resource.'),
    externalId: z.string().describe('Identifier of the network resource in NetBird.'),
  })
  .describe('One tracked NetBird network resource for a zone.');

export type NetworkResourceRow = z.infer<typeof NetworkResourceRowSchema>;

export const NetworkResourceListSchema = z
  .array(NetworkResourceRowSchema)
  .describe('All tracked NetBird network resources for a zone.');

export const LedgerRowSchema = z
  .object({
    id: z.string().uuid().describe('Ledger row UUID.'),
    zoneId: z.string().uuid().describe('Zone this ledger row belongs to.'),
    kind: LedgerKindSchema.describe('Which NetBird object this row tracks.'),
    externalId: z.string().describe('Identifier of the object in NetBird.'),
    createdAt: z.coerce.date().describe('Timestamp the ledger row was created.'),
    updatedAt: z.coerce.date().describe('Timestamp the ledger row was last updated.'),
  })
  .describe('One row from the plugin reconciliation ledger.');

export type LedgerRow = z.infer<typeof LedgerRowSchema>;

export const LedgerListResponseSchema = z.array(LedgerRowSchema).describe('All ledger rows for the requested zone.');

export const ReconcileKindSchema = z
  .enum([...LedgerKindSchema.exclude(['bridgeRole']).options, 'networkResource'])
  .describe(
    'Object kind touched during a reconcile pass: every ledger kind but bridgeRole, which the plugin never touches, and networkResource. bridgeGroup among the updated kinds is the shared `Brokkr Bridges` group gaining a bridge peer of the zone; among the deleted kinds it is a retired per-zone bridges group.',
  );

export type ReconcileKind = z.infer<typeof ReconcileKindSchema>;

export const PlanEntrySchema = z
  .object({
    op: z.enum(['create', 'update', 'delete']).describe('Write the reconcile would make.'),
    target: z
      .enum(['group', 'network', 'router', 'networkResource', 'policy', 'setupKey'])
      .describe('NetBird object type the write touches.'),
    name: z.string().optional().describe('Name the object would carry after the write, when the write sets one.'),
    id: z
      .string()
      .optional()
      .describe(
        'NetBird id of the object the write touches. A planned create, and an update to an object the same plan creates, carry none.',
      ),
  })
  .describe('One write a reconcile would make, recorded instead of sent.');

export type PlanEntry = z.infer<typeof PlanEntrySchema>;

export const ReconcileResultSchema = z
  .object({
    zoneId: z.string().uuid().describe('Zone that was reconciled.'),
    createdKinds: z.array(ReconcileKindSchema).describe('Object kinds created during this reconcile.'),
    updatedKinds: z.array(ReconcileKindSchema).describe('Object kinds updated during this reconcile.'),
    deletedKinds: z.array(ReconcileKindSchema).describe('Object kinds deleted during this reconcile.'),
    tornDown: z
      .boolean()
      .describe(
        'Whether this result is the teardown of a soft-deleted or pending-approval zone. A delete that failed keeps its ledger row for the next run.',
      ),
    plan: z
      .array(PlanEntrySchema)
      .optional()
      .describe(
        'Set only in plan mode: every write the pass would make, in order. None of them reached NetBird or the ledger, and the kinds describe the planned writes.',
      ),
  })
  .describe('Outcome of a single zone reconcile pass.');

export type ReconcileResult = z.infer<typeof ReconcileResultSchema>;

export const ReconcileZoneErrorSchema = z
  .object({
    zoneId: z.string().uuid().describe('Zone the pass failed on.'),
    message: z.string().describe('Why the reconcile or teardown of the zone failed.'),
  })
  .describe('One zone a reconcile of every zone failed on. The next pass tries the zone again.');

export type ReconcileZoneError = z.infer<typeof ReconcileZoneErrorSchema>;

export const ReconcileAllResultSchema = z
  .object({
    mode: NetbirdModeSchema.describe(
      'The mode the pass ran in. In plan mode it sent no write to NetBird or the ledger, and every result lists its writes in plan.',
    ),
    results: z
      .array(ReconcileResultSchema)
      .describe(
        'One result per zone the pass reconciled or tore down, in the order it ran them. A torn-down zone carries tornDown true.',
      ),
    errors: z.array(ReconcileZoneErrorSchema).describe('Zones the pass failed on.'),
    deferredZoneIds: z
      .array(z.string().uuid())

      .describe('Soft-deleted or pending-approval zones over the per-pass teardown cap, left for the next pass.'),
    stuckZoneIds: z
      .array(z.string().uuid())
      .describe(
        'Soft-deleted or pending-approval zones whose teardown removed no ledger row in this pass. They take no slot of the cap, and the next pass tries them again.',
      ),
    unknownZoneIds: z
      .array(z.string().uuid())
      .describe('Zones the ledger holds rows for and the Zone table does not have. The pass never tears them down.'),
  })
  .describe(
    'Outcome of one reconcile of every approved zone, followed by the teardown of the soft-deleted or pending-approval zones the ledger still holds.',
  );

export type ReconcileAllResult = z.infer<typeof ReconcileAllResultSchema>;

export const NetbirdErrorResponseSchema = z
  .object({ message: z.string().describe('What went wrong.') })
  .describe('Error body of a netbird-zone-access route.');

export const PlanResultSchema = ReconcileResultSchema.extend({
  plan: z.array(PlanEntrySchema).describe('Every write the reconcile would make, in order, none of them sent.'),
}).describe('Outcome a reconcile pass would have, computed without a write to NetBird or the ledger.');

export type PlanResult = z.infer<typeof PlanResultSchema>;

export const GrantRequestSchema = z
  .object({
    zoneId: z.string().uuid().describe('Zone to grant just-in-time access to.'),
    ttlHours: z
      .number()
      .int()
      .min(24, 'ttlHours must be at least 24 — NetBird setup keys require a minimum 24-hour expiration')
      .max(168)
      .describe(
        'Lifetime of the grant in hours, from 24 (NetBird setup keys reject a shorter expires_in) up to 168 (7 days).',
      ),
  })
  .describe('Request to mint a just-in-time zone-access grant.');

export type GrantRequest = z.infer<typeof GrantRequestSchema>;

export const GrantResponseSchema = z
  .object({
    id: z.string().uuid().describe('Grant UUID.'),
    zoneId: z.string().uuid().describe('Zone the grant applies to.'),
    setupKey: z.string().describe('NetBird setup key the requester enrolls their peer with.'),
    expiresAt: z.coerce.date().describe('Timestamp the grant expires and access is revoked.'),
  })
  .describe('Newly minted just-in-time zone-access grant.');

export type GrantResponse = z.infer<typeof GrantResponseSchema>;

export const GrantRowSchema = z
  .object({
    id: z.string().uuid().describe('Grant UUID.'),
    zoneId: z.string().uuid().describe('Zone the grant applies to.'),
    requestedBy: z.string().describe('User ID of the requester.'),
    requestedByEmail: z.string().nullable().describe('Email of the requester, or null if unavailable.'),
    groupId: z.string().describe('NetBird group ID created for this grant.'),
    policyId: z.string().describe('NetBird policy ID created for this grant.'),
    setupKeyId: z.string().describe('NetBird setup key ID minted for this grant.'),
    createdAt: z.coerce.date().describe('Timestamp the grant was created.'),
    expiresAt: z.coerce.date().describe('Timestamp the grant expires.'),
    revokedAt: z.coerce.date().nullable().describe('Timestamp the grant was revoked, or null if still active.'),
  })
  .describe('One row from the plugin grant ledger.');

export type GrantRow = z.infer<typeof GrantRowSchema>;

export const GrantListResponseSchema = z
  .array(GrantRowSchema)
  .describe('Grant rows, newest first, of every zone or of the requested zone.');

export const NetbirdZoneSummarySchema = z
  .object({
    id: z.string().uuid().describe('Zone UUID.'),
    name: z.string().describe('Zone name.'),
    organizationName: z.string().nullable().describe('Name of the organization that owns the zone.'),
    deletedAt: z.coerce.date().nullable().describe('Timestamp the zone was soft-deleted, or null while it is active.'),
  })
  .describe('One zone the NetBird reconcile manages.');

export type NetbirdZoneSummary = z.infer<typeof NetbirdZoneSummarySchema>;

export const NetbirdZoneListResponseSchema = z
  .array(NetbirdZoneSummarySchema)
  .describe(
    'Every active zone of every organization, then every soft-deleted zone the ledger still holds objects for.',
  );

export const ZoneControllerSetupKeyRequestSchema = z
  .object({
    bridgeId: z
      .string()
      .uuid()
      .describe(
        'Device id of the zone controller the key enrolls. It must be a zone controller of the zone. The key is recorded under the zone and this zone controller, and the mint deletes only the older keys of this zone controller.',
      ),
  })
  .describe('Request to mint a NetBird setup key for one zone controller of a zone.');

export type ZoneControllerSetupKeyRequest = z.infer<typeof ZoneControllerSetupKeyRequestSchema>;

export const ZoneControllerSetupKeyResponseSchema = z
  .object({
    zoneId: z.string().uuid().describe('Zone the setup key enrolls the zone controller into.'),
    bridgeId: z.string().uuid().describe('Zone controller the setup key enrolls.'),
    setupKey: z.string().describe('Plaintext one-off NetBird setup key, returned exactly once and never persisted.'),
    managementUrl: z.string().url().describe('NetBird management URL the zone controller enrolls against.'),
    expiresAt: z.coerce.date().describe('Timestamp after which the unused setup key can no longer enroll a peer.'),
  })
  .describe('Newly minted NetBird setup key of one zone controller.');

export type ZoneControllerSetupKeyResponse = z.infer<typeof ZoneControllerSetupKeyResponseSchema>;

/** @deprecated Use `ZoneControllerSetupKeyRequestSchema`. */
export const BridgeSetupKeyRequestSchema = ZoneControllerSetupKeyRequestSchema;
/** @deprecated Use `ZoneControllerSetupKeyRequest`. */
export type BridgeSetupKeyRequest = ZoneControllerSetupKeyRequest;
/** @deprecated Use `ZoneControllerSetupKeyResponseSchema`. */
export const BridgeSetupKeyResponseSchema = ZoneControllerSetupKeyResponseSchema;
/** @deprecated Use `ZoneControllerSetupKeyResponse`. */
export type BridgeSetupKeyResponse = ZoneControllerSetupKeyResponse;

export const BridgeSetupKeyRowSchema = z
  .object({
    zoneId: z.string().uuid().describe('Zone the key enrolls the zone controller into.'),
    bridgeId: z.string().uuid().describe('Zone controller the key was minted for.'),
    externalId: z.string().describe('Identifier of the setup key in NetBird. The plaintext key is never stored.'),
  })
  .describe('One NetBird setup key minted for one zone controller of a zone.');

export type BridgeSetupKeyRow = z.infer<typeof BridgeSetupKeyRowSchema>;

const NetbirdObjectRefSchema = z
  .union([z.string(), z.object({ id: z.string() })])
  .describe('Reference to a NetBird object, returned either as a bare ID or as an object carrying its ID.');

export const NetbirdGroupResourceRefSchema = z
  .object({
    id: z.string().describe('NetBird network resource ID.'),
    type: z.string().describe('Resource type, host, subnet or domain.'),
  })
  .describe('Reference to a network resource on a group, the shape the group PUT expects back.');

export type NetbirdGroupResourceRef = z.infer<typeof NetbirdGroupResourceRefSchema>;

export const NetbirdGroupSchema = z
  .object({
    id: z.string().describe('NetBird group ID.'),
    name: z.string().describe('NetBird group name.'),
    peers: z
      .array(NetbirdObjectRefSchema)
      .nullish()
      .describe('Peers in the group. Self-hosted NetBird (combined server) returns null for empty groups.'),
    resources: z.array(NetbirdGroupResourceRefSchema).nullish().describe('Network resources assigned to the group.'),
    issued: z
      .string()
      .nullish()
      .describe('How the group was issued: api, jwt (identity provider sync) or integration.'),
  })
  .describe('NetBird group as returned by the management API.');

export type NetbirdGroup = z.infer<typeof NetbirdGroupSchema>;

export const NetbirdGroupListSchema = z.array(NetbirdGroupSchema).describe('List of NetBird groups.');

export const NetbirdPeerSchema = z
  .object({
    id: z.string().describe('NetBird peer ID.'),
    hostname: z.string().optional().describe('Hostname the peer reported when it logged in.'),
    ip: z.string().optional().describe('Overlay address NetBird assigned to the peer, with no prefix length.'),
  })
  .describe('NetBird peer as returned by the management API.');

export type NetbirdPeer = z.infer<typeof NetbirdPeerSchema>;

export const NetbirdPeerListSchema = z.array(NetbirdPeerSchema).describe('List of NetBird peers.');

export const NetbirdNetworkSchema = z
  .object({
    id: z.string().describe('NetBird network ID.'),
    name: z.string().describe('NetBird network name.'),
  })
  .describe('NetBird network as returned by the management API.');

export type NetbirdNetwork = z.infer<typeof NetbirdNetworkSchema>;

export const NetbirdNetworkListSchema = z.array(NetbirdNetworkSchema).describe('List of NetBird networks.');

export const NetbirdRouterSchema = z
  .object({
    id: z.string().describe('NetBird network router ID.'),
    network_id: z.string().optional().describe('ID of the network this router belongs to.'),
    peer_groups: z
      .array(z.string())
      .nullish()
      .describe('Group IDs whose peers act as routers. Self-hosted NetBird returns null when empty.'),
    masquerade: z
      .boolean()
      .optional()
      .describe(
        'Whether the router rewrites the source address of routed traffic to its own address. A self-hosted NetBird may omit it.',
      ),
  })
  .describe('NetBird network router as returned by the management API.');

export type NetbirdRouter = z.infer<typeof NetbirdRouterSchema>;

export const NetbirdRouterListSchema = z
  .array(NetbirdRouterSchema)
  .nullable()
  .describe('Routers of a network. Self-hosted NetBird returns null when the network has none.');

export const NetbirdNetworkResourceSchema = z
  .object({
    id: z.string().describe('NetBird network resource ID.'),
    name: z.string().optional().describe('NetBird network resource name.'),
    description: z.string().nullish().describe('Free-text description of the resource.'),
    address: z.string().describe('CIDR or host address exposed by this resource.'),
    enabled: z.boolean().optional().describe('Whether the resource is routed.'),
    groups: z
      .array(z.object({ id: z.string().describe('NetBird group ID.') }))
      .nullish()
      .describe('Access groups whose peers reach this resource. Self-hosted NetBird returns null when empty.'),
  })
  .describe('NetBird network resource as returned by the management API.');

export type NetbirdNetworkResource = z.infer<typeof NetbirdNetworkResourceSchema>;

export const NetbirdNetworkResourceListSchema = z
  .array(NetbirdNetworkResourceSchema)
  .nullable()
  .describe('Resources of a network. Self-hosted NetBird returns null when the network has none.');

export const NetbirdPolicySchema = z
  .object({
    id: z.string().describe('NetBird policy ID.'),
    name: z.string().describe('NetBird policy name.'),
    enabled: z.boolean().describe('Whether the policy is currently enabled.'),
  })
  .describe('NetBird access policy as returned by the management API.');

export type NetbirdPolicy = z.infer<typeof NetbirdPolicySchema>;

export const NetbirdPolicyRuleSchema = z
  .object({
    name: z.string().optional().describe('Rule name.'),
    enabled: z.boolean().optional().describe('Whether the rule is enabled.'),
    action: z.string().optional().describe('Rule action, accept or drop.'),
    bidirectional: z.boolean().optional().describe('Whether traffic is allowed in both directions.'),
    protocol: z.string().optional().describe('Protocol the rule applies to.'),
    sources: z.array(NetbirdObjectRefSchema).nullish().describe('Source groups of the rule.'),
    destinations: z.array(NetbirdObjectRefSchema).nullish().describe('Destination groups of the rule.'),
  })
  .describe('One rule of a NetBird access policy.');

export const NetbirdPolicyDetailSchema = NetbirdPolicySchema.extend({
  rules: z.array(NetbirdPolicyRuleSchema).nullish().describe('Rules of the policy.'),
}).describe('NetBird access policy including its rules.');

export type NetbirdPolicyDetail = z.infer<typeof NetbirdPolicyDetailSchema>;

export const NetbirdPolicyListSchema = z.array(NetbirdPolicyDetailSchema).describe('List of NetBird access policies.');

export const NetbirdSetupKeySchema = z
  .object({
    id: z.string().describe('NetBird setup key ID.'),
    key: z.string().describe('Plaintext setup key value used to enroll a peer.'),
    expires: z.string().optional().describe('RFC 3339 timestamp the setup key expires, if set.'),
  })
  .describe('NetBird setup key as returned by the management API.');

export type NetbirdSetupKey = z.infer<typeof NetbirdSetupKeySchema>;
