export { lockColocationZoneWrites, lockFacilityChildWrites, lockZoneAttachment } from './advisory-locks';
export { deriveSlug } from './slug';

export { ContactTagRecord, ContactTagSchema, type ContactTagRow } from './contacts/contact-tag.record';
export { contactPaginationConfig } from './contacts/contact.pagination';
export {
  ContactPersistenceSchema,
  contactTagsInclude,
  contactTagsToConnect,
  contactTagsToSet,
  isMissingContactRow,
  type ContactFields,
  type ContactRow,
} from './contacts/contact-base';
export { ContactRecord, type ContactParent } from './contacts/contact.record';
export { LiveContactRecord, type ContactParentField } from './contacts/live-contact.record';

export {
  MultiPolygonGeometrySchema,
  haversineKm,
  parseBoundaryOrEmpty,
  pointInMultiPolygon,
  resolveRegionForPoint,
  type MultiPolygonGeometry,
  type Position,
  type RegionShape,
} from './regions/geo';
export {
  assignZone,
  loadRegions,
  recomputeAllZones,
  type LoadedRegion,
  type RecomputeSummary,
  type RegionAssignmentClient,
} from './regions/region-assignment';
export { regionPaginationConfig } from './regions/region.pagination';
export {
  RegionPersistenceSchema,
  RegionRecord,
  type CreateRegionInput,
  type RegionRow,
  type UpdateRegionInput,
} from './regions/region.record';

export { rackRolePaginationConfig } from './rack-roles/rack-role.pagination';
export {
  RackRoleRecord,
  type CreateRackRoleInput,
  type RackRoleRow,
  type UpdateRackRoleInput,
} from './rack-roles/rack-role.record';

export { circuitCountsByCircuitType, parseCircuitTypeGroupCounts } from './circuit-types/circuit-counts';
export { circuitTypePaginationConfig } from './circuit-types/circuit-type.pagination';
export {
  CircuitTypeRecord,
  type CircuitTypeRow,
  type CreateCircuitTypeInput,
  type UpdateCircuitTypeInput,
} from './circuit-types/circuit-type.record';

export { deviceModelCountsByManufacturer } from './manufacturers/device-model-counts';
export { manufacturerPaginationConfig } from './manufacturers/manufacturer.pagination';
export {
  ManufacturerRecord,
  type CreateManufacturerInput,
  type ManufacturerRow,
  type UpdateManufacturerInput,
} from './manufacturers/manufacturer.record';

export { facilityChildCounts, type FacilityChildCounts } from './facilities/facility-child-counts';
export {
  FacilityRecord,
  type CreateFacilityInput,
  type FacilityRow,
  type UpdateFacilityInput,
} from './facilities/facility.record';

export {
  ColocationRecord,
  type ColocationRow,
  type ColocationSite,
  type CreateColocationInput,
  type UpdateColocationInput,
} from './colocations/colocation.record';

export {
  operatorProviderCounts,
  operatorProviderNetworkCircuitCounts,
  providerCircuitCounts,
  providerNetworkCounts,
} from './providers/provider-counts';
export { operatorProviderPaginationConfig, providerPaginationConfig } from './providers/provider.pagination';
export {
  ProviderRecord,
  type CreateProviderInput,
  type ProviderRow,
  type UpdateProviderInput,
} from './providers/provider.record';

export {
  operatorProviderNetworkPaginationConfig,
  providerNetworkPaginationConfig,
} from './provider-networks/provider-network.pagination';
export {
  ProviderNetworkRecord,
  type CreateProviderNetworkInput,
  type ProviderNetworkRow,
  type UpdateProviderNetworkInput,
} from './provider-networks/provider-network.record';
