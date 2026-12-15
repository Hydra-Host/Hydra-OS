import type {
  PluginDb,
  PluginSchemaDb,
  PluginSchemaTransactionalDb,
  PluginTransactionOptions,
} from '@hydrahost/plugin-sdk';

// what Nest, `await`, serializers and test matchers read off a provider value before any plugin code runs
const PROBED_PROPERTIES = new Set<string>([
  'then',
  'catch',
  'finally',
  'constructor',
  'toJSON',
  'toString',
  'valueOf',
  'inspect',
  'asymmetricMatch',
  'nodeType',
  '$$typeof',
  'onModuleInit',
  'onModuleDestroy',
  'onApplicationBootstrap',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
]);

function membersOnly<T extends object>(members: T, denial: (member: string) => string): T {
  return new Proxy(members, {
    get(target, property) {
      if (Object.hasOwn(target, property)) return Reflect.get(target, property);
      if (typeof property !== 'string' || PROBED_PROPERTIES.has(property)) return undefined;
      // the schedule and event explorers read each method name of Object.prototype off every provider value
      if (Object.hasOwn(Object.prototype, property)) return undefined;
      throw new Error(denial(property));
    },
  });
}

/** A stand-in for a db token the plugin may not use: a read such as `db.user` throws the denial, not an opaque
 * `undefined` further down. Only the members that Nest and `await` probe on a provider value answer `undefined`. */
export function deniedPluginToken<T extends object>(message: string): T {
  const target: T = Object.create(null);
  return membersOnly(target, () => message);
}

export function deniedPrismaClient(pluginId: string): PluginDb {
  return deniedPluginToken(
    `Plugin "${pluginId}" injects PLUGIN_PRISMA_CLIENT without dataAccess: 'full' in its manifest and the db:full grant`,
  );
}

export function missingSchemaDb(pluginId: string): PluginSchemaTransactionalDb {
  return deniedPluginToken(`Plugin "${pluginId}" has no schemaName, so PLUGIN_SCHEMA_DB is not available`);
}

function isTemplateStrings(query: unknown): query is TemplateStringsArray {
  return Array.isArray(query) && 'raw' in query && Array.isArray(query.raw);
}

function taggedTemplatesOnly(pluginId: string, source: PluginSchemaDb): PluginSchemaDb {
  const requireTemplate = (method: string, query: unknown): void => {
    if (isTemplateStrings(query)) return;
    throw new Error(
      `Plugin "${pluginId}" must call PLUGIN_SCHEMA_DB.${method} as a tagged template, not with a string or a prebuilt query`,
    );
  };
  return {
    $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> {
      requireTemplate('$queryRaw', query);
      return source.$queryRaw<T>(query, ...values);
    },
    $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number> {
      requireTemplate('$executeRaw', query);
      return source.$executeRaw(query, ...values);
    },
  };
}

function schemaMembersOnly<T extends object>(pluginId: string, members: T): T {
  const exposed = Object.keys(members).join(', ');
  return membersOnly(
    Object.freeze(members),
    (member) => `Plugin "${pluginId}" reads "${member}" on PLUGIN_SCHEMA_DB, which exposes only ${exposed}`,
  );
}

/** Makes a full client match `PluginSchemaTransactionalDb` at run time: the type alone leaves `$queryRawUnsafe` and
 * every model delegate one untyped read away. Not a privilege boundary: a schema-qualified name still resolves. */
export function narrowSchemaDb(pluginId: string, source: PluginSchemaTransactionalDb): PluginSchemaTransactionalDb {
  return schemaMembersOnly(pluginId, {
    ...taggedTemplatesOnly(pluginId, source),
    $transaction<T>(fn: (tx: PluginSchemaDb) => Promise<T>, options?: PluginTransactionOptions): Promise<T> {
      return source.$transaction((tx) => fn(schemaMembersOnly(pluginId, taggedTemplatesOnly(pluginId, tx))), options);
    },
  });
}
