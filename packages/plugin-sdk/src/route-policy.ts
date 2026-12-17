/** Who can call a plugin route. `operator` passes for the instance operator, for staff and for an API key of the staff organization with the operator-scope grant. `staff` passes for staff only.
 * @experimental */
export type RouteAudience = 'tenant' | 'operator' | 'staff' | 'public';

/** An audience that needs an identity. A route is public only through `PluginRoutePolicy.public`.
 * @experimental */
export type GatedRouteAudience = Exclude<RouteAudience, 'public'>;

/** The audience of each backend route of a plugin. A route id is the contract route key of the handler, or `METHOD:/path` for a handler with no contract route.
 * @experimental */
export interface PluginRoutePolicy {
  /** audience of each route that `public` and `overrides` do not name */
  default: GatedRouteAudience;
  /** route ids with no session. Each id is also the capability item `route:public:<id>`, so it holds no space, `;` or `,`. */
  public?: readonly string[];
  overrides?: Readonly<Record<string, GatedRouteAudience>>;
}
