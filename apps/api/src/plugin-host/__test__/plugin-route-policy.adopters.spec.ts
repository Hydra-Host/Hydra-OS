// proves that each first-party plugin with a route declares a route policy, and that each policy passes the boot
// check against the module of its plugin. First party: each registry entry and the reference plugin hello-world.
import helloWorldManifest from '@hydrahost/plugin-hello-world';
import type { PluginManifest } from '@hydrahost/plugin-sdk';
import pluginsConfig from '@hydrahost/plugins-config';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it } from 'vitest';

import { managedEditionInstalled } from '../../../test/hydraos-test-config';
import { isClassRef, type ClassRef } from '../../common/controller-route-paths';
import { buildPluginRoutes, type PluginRouteReport, type PluginRouteSource } from '../plugin-route-policy';

type FirstPartyPlugin = PluginRouteSource['manifest'] & Pick<PluginManifest, 'id' | 'backendModule' | 'permissions'>;

const NO_POLICY: string[] = ['device-monitoring'];

const firstParty: FirstPartyPlugin[] = [...pluginsConfig.map((entry) => entry.plugin), helloWorldManifest];
const withBackend = firstParty.filter((plugin) => plugin.backendModule !== undefined);
const withPolicy = withBackend.filter((plugin) => plugin.routePolicy !== undefined);
const operatorHub = withPolicy.find((plugin) => plugin.id === 'operator-hub');
const operatorScopedPlugins = withPolicy.filter(
  (plugin) =>
    plugin.routePolicy?.default !== 'tenant' &&
    (plugin.permissions?.length ?? 0) > 0 &&
    plugin.permissions!.every((permission) => permission.scope === 'operator'),
);

async function moduleClassOf(plugin: FirstPartyPlugin): Promise<ClassRef> {
  const thunk = plugin.backendModule;
  if (!thunk) throw new Error(`${plugin.id} has no backend module`);
  const loaded = await thunk();
  return typeof loaded === 'function' ? loaded : loaded.default;
}

function classRefs(metadata: unknown): ClassRef[] {
  return Array.isArray(metadata) ? metadata.filter(isClassRef) : [];
}

async function staticModules(root: ClassRef): Promise<ClassRef[]> {
  const modules = new Set<ClassRef>();
  const queue: unknown[] = [root];
  while (queue.length > 0) {
    const entry: unknown = await queue.shift();
    const moduleRef = isClassRef(entry)
      ? entry
      : typeof entry === 'object' && entry !== null && 'module' in entry && isClassRef(entry.module)
        ? entry.module
        : undefined;
    if (!moduleRef || modules.has(moduleRef)) continue;
    modules.add(moduleRef);
    const imports: unknown = Reflect.getMetadata(MODULE_METADATA.IMPORTS, moduleRef);
    if (Array.isArray(imports)) queue.push(...imports);
  }
  return [...modules];
}

async function routeReport(plugin: FirstPartyPlugin): Promise<PluginRouteReport> {
  const thunk = plugin.backendModule;
  if (!thunk) throw new Error(`${plugin.id} has no backend module`);
  const loaded = await thunk();
  const moduleClass = typeof loaded === 'function' ? loaded : loaded.default;
  return buildPluginRoutes([
    { pluginId: plugin.id, manifest: plugin, moduleClass, publicRoutes: plugin.routePolicy?.public ?? [] },
  ]);
}

async function idsWithRoutes(plugins: readonly FirstPartyPlugin[]): Promise<string[]> {
  const ids: string[] = [];
  for (const plugin of plugins) {
    const { routes } = await routeReport(plugin);
    if (routes.length > 0) ids.push(plugin.id);
  }
  return ids;
}

describe('first-party plugin route policies', () => {
  it.each(withPolicy)('$id passes the route check', async (plugin) => {
    const { problems } = await routeReport(plugin);
    expect(problems.filter((problem) => problem.level === 'fail')).toEqual([]);
  });

  it('lists each plugin with a route and no policy', async () => {
    const undeclared = await idsWithRoutes(withBackend.filter((plugin) => plugin.routePolicy === undefined));
    expect(undeclared.filter((id) => !NO_POLICY.includes(id))).toEqual([]);
  });

  it('lists no plugin that has a policy or has no route', async () => {
    const listed = firstParty.filter((plugin) => NO_POLICY.includes(plugin.id));
    const stillUndeclared = await idsWithRoutes(
      listed.filter((plugin) => plugin.backendModule !== undefined && plugin.routePolicy === undefined),
    );
    expect(listed.map((plugin) => plugin.id).filter((id) => !stillUndeclared.includes(id))).toEqual([]);
  });

  it.runIf(managedEditionInstalled())('lists only plugins of the internal tree', () => {
    const ids = firstParty.map((plugin) => plugin.id);
    expect(NO_POLICY.filter((id) => !ids.includes(id))).toEqual([]);
  });

  it('keeps the tenant default for each plugin except operator-hub and operator-scoped plugins', () => {
    const others = withPolicy
      .filter((plugin) => plugin.routePolicy?.default !== 'tenant')
      .map((plugin) => plugin.id)
      .sort();
    const expected = [...new Set([operatorHub?.id, ...operatorScopedPlugins.map((plugin) => plugin.id)])]
      .filter((id): id is string => id !== undefined)
      .sort();
    expect(others).toEqual(expected);
  });

  it.skipIf(operatorScopedPlugins.length === 0)(
    'gives every route of an operator-scoped plugin the operator audience',
    async () => {
      for (const plugin of operatorScopedPlugins) {
        const { routes, problems } = await routeReport(plugin);
        expect(routes.length, plugin.id).toBeGreaterThan(0);
        expect(
          routes.map((route) => route.audience),
          plugin.id,
        ).toEqual(routes.map(() => 'operator'));
        expect(
          problems.filter((problem) => problem.level === 'fail'),
          plugin.id,
        ).toEqual([]);
      }
    },
  );

  it.skipIf(operatorHub === undefined)('gives each of the 39 operator-hub routes the operator audience', async () => {
    if (!operatorHub) throw new Error('operator-hub is not in the registry');
    const { routes, problems } = await routeReport(operatorHub);
    expect(routes.map((route) => route.audience)).toEqual(Array.from({ length: 39 }, () => 'operator'));
    expect(problems.filter((problem) => problem.level === 'fail')).toEqual([]);
  });

  it.skipIf(withPolicy.length === 0)(
    'puts the operator guard on each controller with an operator route, and provides it from the module that declares it',
    async () => {
      for (const plugin of withPolicy) {
        const { routes } = await routeReport(plugin);
        const operatorControllers = new Set(
          routes.filter((route) => route.audience === 'operator').map((route) => route.controller),
        );
        if (operatorControllers.size === 0) continue;
        const declared = new Set<string>();
        for (const moduleRef of await staticModules(await moduleClassOf(plugin))) {
          const controllers = classRefs(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, moduleRef)).filter(
            (controller) => operatorControllers.has(controller.name),
          );
          for (const controller of controllers) {
            declared.add(controller.name);
            expect(
              classRefs(Reflect.getMetadata('__guards__', controller)).map((guard) => guard.name),
              `${plugin.id} ${controller.name}`,
            ).toContain('PluginOperatorGuard');
            expect(
              classRefs(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, moduleRef)).map((provider) => provider.name),
              `${plugin.id} ${moduleRef.name}`,
            ).toContain('PluginOperatorGuard');
          }
        }
        expect([...declared].sort(), plugin.id).toEqual([...operatorControllers].sort());
      }
    },
  );
});
