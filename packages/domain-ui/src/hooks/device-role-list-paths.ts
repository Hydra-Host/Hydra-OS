// Roles whose list takes the shared device pills, per app; the others stay plain counts until their pages exist.
// The `Bridge` key is the stored device-role value, so it stays until the database phase renames the role.
export const HUB_ROLE_LIST_PATHS: Partial<
  Record<
    string,
    | '/dcim/servers'
    | '/dcim/zctrls'
    | '/dcim/switches'
    | '/dcim/routers'
    | '/dcim/pdus'
    | '/dcim/cdus'
    | '/dcim/patch-panels'
    | '/dcim/rack-brushes'
  >
> = {
  Server: '/dcim/servers',
  Bridge: '/dcim/zctrls',
  Switch: '/dcim/switches',
  Router: '/dcim/routers',
  PDU: '/dcim/pdus',
  CDU: '/dcim/cdus',
  PatchPanel: '/dcim/patch-panels',
  RackBrush: '/dcim/rack-brushes',
};

export const ADMIN_ROLE_LIST_PATHS: Partial<
  Record<string, '/servers' | '/zctrls' | '/switches' | '/routers' | '/pdus' | '/cdus'>
> = {
  Server: '/servers',
  Bridge: '/zctrls',
  Switch: '/switches',
  Router: '/routers',
  PDU: '/pdus',
  CDU: '/cdus',
};

// The zone page of hydra-infra keeps servers, zone controllers, patch panels and rack brushes as plain counts.
export const HYDRA_INFRA_ROLE_LIST_PATHS: Partial<Record<string, '/switches' | '/routers' | '/pdus' | '/cdus'>> = {
  Switch: '/switches',
  Router: '/routers',
  PDU: '/pdus',
  CDU: '/cdus',
};
