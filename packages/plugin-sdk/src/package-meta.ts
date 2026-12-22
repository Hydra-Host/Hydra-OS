import { z } from 'zod';

const KEBAB_NAME = '[a-z][a-z0-9]*(-[a-z0-9]+)*';
const CORE_SLOT_ID = new RegExp(`^${KEBAB_NAME}$`);
const PLUGIN_SLOT_ID = new RegExp(`^${KEBAB_NAME}/${KEBAB_NAME}$`);
// the hub serves its own routes under /api/v1/plugins/<segment>, where the routes of a plugin with that id would be
const HOST_PATH_SEGMENTS: readonly string[] = ['enabled', 'host-context', 'management', 'status'];

/** @experimental The UI slots that a plugin frontend defines or replaces, declared in its `hydraos` key. */
export const hydraosFrontendSlotsSchema = z
  .object({
    defines: z
      .array(z.string().regex(PLUGIN_SLOT_ID, 'must have the form "<plugin-id>/<name>"'))
      .optional()
      .describe('Slots this plugin defines. Each id starts with the plugin id and a "/".'),
    replaces: z
      .array(z.string().regex(CORE_SLOT_ID, 'must be a core slot id'))
      .optional()
      .describe('Core slots this plugin replaces as a whole. Core must mark each one replaceable.'),
  })
  .strict();

/** @experimental */
export type HydraosFrontendSlots = z.output<typeof hydraosFrontendSlotsSchema>;

export const hydraosPackageMetaSchema = z
  .object({
    id: z
      .string()
      .regex(new RegExp(`^${KEBAB_NAME}$`))
      .max(56, 'must have at most 56 characters, so that its plugin_<id> schema name fits the 63-byte Postgres limit')
      // one refine for both reserved sets: a second one changes the declared type of this stable export
      .refine(
        (id) => id !== 'hydraos' && !HOST_PATH_SEGMENTS.includes(id),
        (id) => ({
          message:
            id === 'hydraos'
              ? '"hydraos" is reserved: core contracts own the "hydraos/" prefix'
              : `"${id}" is reserved: the hub serves its own routes under /api/v1/plugins/${id}`,
        }),
      )
      .describe('Plugin id: lowercase words joined by "-". Unique across the installed packages.'),
    backend: z
      .string()
      .startsWith('.')
      .optional()
      .describe(
        'Package subpath whose default export is the plugin manifest. Absent for a zone-controller-only package.',
      ),
    frontend: z
      .object({
        kind: z
          .literal('bundled')
          .describe('How the host loads the frontend. "bundled" means the web build includes it.'),
        entry: z.string().startsWith('./').describe('Package subpath that exports the frontend manifest.'),
        slots: hydraosFrontendSlotsSchema
          .optional()
          .describe('UI slots the frontend defines. The hub and the web build read them without running plugin code.'),
      })
      .strict()
      .optional()
      .describe('The frontend the package contributes to the web app.'),
    bridge: z
      .string()
      .startsWith('.')
      .optional()
      .describe('Package subpath that exports the zone controller plugin manifest.'),
    agent: z.string().startsWith('./').optional().describe('Package subpath that exports the device agent plugin.'),
    enable: z
      .union([z.boolean(), z.literal('when-configured')])
      .default(true)
      .describe('Default enabled state. "when-configured" enables the plugin when its settings schema parses.'),
    rank: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Sidebar sort key for the frontend. Lower ranks sort first.'),
    brand: z
      .object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe('Product name shown in the browser tab, the web app manifest and the UI.'),
        entry: z
          .string()
          .startsWith('./')
          .describe('Package subpath whose default export is the BrandModule (logo, mark, ASCII art).'),
        icons: z
          .string()
          .startsWith('./')
          .optional()
          .describe(
            'Package folder with favicon.ico, favicon-32x32.png, apple-touch-icon.png, icon-192x192.png and icon-512x512.png. Absent keeps the core Hydra icons.',
          ),
      })
      .strict()
      .optional()
      .describe('The product brand the web app shows. At most one enabled package may declare it.'),
    docs: z
      .object({
        dir: z.string().startsWith('./').describe('Package folder of MDX pages the docs site includes.'),
        label: z
          .string()
          .trim()
          .min(1)
          .max(48)
          .optional()
          .describe('Sidebar section title for the pages. Defaults to the plugin id.'),
      })
      .strict()
      .optional()
      .describe('The documentation pages the package contributes to the docs site. The docs build reads them.'),
  })
  .strict()
  .refine((meta) => !(meta.brand !== undefined && meta.enable === 'when-configured'), {
    message: 'a brand plugin cannot use enable "when-configured"; use true or false',
    path: ['enable'],
  });

export type HydraosPackageMeta = z.output<typeof hydraosPackageMetaSchema>;

export type HydraosBrandMeta = NonNullable<HydraosPackageMeta['brand']>;

const packageJsonSchema = z.object({
  hydraos: z.unknown().describe('The hydraos key, validated by hydraosPackageMetaSchema.'),
});

// same line shape as formatZodIssues in plugins-config, which the SDK cannot import
function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `  • ${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('\n');
}

// a refinement would turn the frozen ZodObject into a ZodEffects, so the owner check runs after the parse
function foreignSlotIssues(meta: HydraosPackageMeta): string[] {
  return (meta.frontend?.slots?.defines ?? []).flatMap((slot, index) =>
    slot.startsWith(`${meta.id}/`)
      ? []
      : [`  • frontend.slots.defines.${index}: "${slot}" must start with "${meta.id}/"`],
  );
}

export function readHydraosPackageMeta(pkgJson: unknown, packageName: string): HydraosPackageMeta | undefined {
  const pkg = packageJsonSchema.safeParse(pkgJson);
  if (!pkg.success) throw new Error(`Invalid package.json in ${packageName}:\n${formatIssues(pkg.error)}`);
  if (pkg.data.hydraos === undefined) return undefined;
  const meta = hydraosPackageMetaSchema.safeParse(pkg.data.hydraos);
  if (!meta.success) throw new Error(`Invalid hydraos key in ${packageName}:\n${formatIssues(meta.error)}`);
  const foreign = foreignSlotIssues(meta.data);
  if (foreign.length > 0) throw new Error(`Invalid hydraos key in ${packageName}:\n${foreign.join('\n')}`);
  return meta.data;
}
