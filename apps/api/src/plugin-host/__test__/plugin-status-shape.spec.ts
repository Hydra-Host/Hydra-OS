// pins the api-client plugin status schema to the report that plugins-config builds, so a field that
// one side adds, drops or makes optional fails typecheck. The hub adds bindings and notices itself.
import type { pluginStatus } from '@hydrahost/plugins-config';
import type { PluginStatus } from '@repo/api-client';
import { expectTypeOf, it } from 'vitest';

type WireStatus = Omit<PluginStatus, 'bindings' | 'notices'>;

it('keeps the api-client plugin status equal to the plugins-config report plus the hub fields', () => {
  expectTypeOf<Omit<WireStatus, 'management'>>().toEqualTypeOf<Omit<typeof pluginStatus, 'management'>>();
});

it('keeps management optional on the wire only, for a client of an older hub', () => {
  expectTypeOf<Required<WireStatus>['management']>().toEqualTypeOf<(typeof pluginStatus)['management']>();
});
