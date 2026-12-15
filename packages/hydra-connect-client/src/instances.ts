import { z } from 'zod/v4';
import { typeIdSchema } from './typeid';

const hydraosVersionSchema = z.string().min(1).max(64);

// shortcut: hubs released up to 1.8.1-patch1 send bossVersion; once none report it, delete this and both
// legacy branches that use it (register and heartbeat).
const fromBossVersion = <T extends { bossVersion: string }>({ bossVersion, ...rest }: T) => ({
  ...rest,
  hydraosVersion: bossVersion,
});

export const RegisterInstanceBodySchema = z.union([
  z.strictObject({ hydraosVersion: hydraosVersionSchema }),
  z.strictObject({ bossVersion: hydraosVersionSchema }).transform(fromBossVersion),
]);

export type RegisterInstanceBody = z.infer<typeof RegisterInstanceBodySchema>;

export const INSTANCE_KEY_PREFIX = 'hck_';

// The key is only ever returned here, once. Hydra stores its hash.
export const RegisterInstanceResponseSchema = z.object({
  instanceId: typeIdSchema('bi'),
  apiKey: z.string().startsWith(INSTANCE_KEY_PREFIX),
});

export type RegisterInstanceResponse = z.infer<typeof RegisterInstanceResponseSchema>;

export const InstanceMeResponseSchema = z.object({
  instanceId: typeIdSchema('bi'),
});

export type InstanceMeResponse = z.infer<typeof InstanceMeResponseSchema>;

export const HeartbeatPluginsSchema = z
  .array(
    z.strictObject({
      name: z.string().min(1).max(128),
      version: z.string().min(1).max(64),
      enabled: z.boolean(),
    }),
  )
  .max(500);

// Liveness and version only, so nothing more identifying belongs here.
// The hydra-connect plugin README must list every field below.
const heartbeatFields = {
  // True when the hub runs with LOCAL_SIMULATION_ENABLED=true.
  sim: z.boolean(),
  plugins: HeartbeatPluginsSchema,
};

export const HeartbeatBodySchema = z.union([
  z.strictObject({ hydraosVersion: hydraosVersionSchema, ...heartbeatFields }),
  z.strictObject({ bossVersion: hydraosVersionSchema, ...heartbeatFields }).transform(fromBossVersion),
]);

export type HeartbeatBody = z.infer<typeof HeartbeatBodySchema>;

export const HeartbeatResponseSchema = z.object({
  serverTime: z.iso.datetime(),
});

export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>;
