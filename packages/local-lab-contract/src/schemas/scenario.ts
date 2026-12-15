import { z } from 'zod';

import { isRecord } from '@repo/utils';

import { LAB_CAPABILITIES } from '../capability';
import { ResultStatusSchema, TestEventLevelSchema } from './test';

export const SCENARIO_API_VERSION = 'hydraos.scenario/v1';
const LEGACY_SCENARIO_API_VERSION = 'brokkr.scenario/v1';

/** The legacy tag names the same format, so a legacy document only needs the current tag. */
export function upgradeScenarioDoc(doc: unknown): unknown {
  return isRecord(doc) && doc.apiVersion === LEGACY_SCENARIO_API_VERSION
    ? { ...doc, apiVersion: SCENARIO_API_VERSION }
    : doc;
}

export const BUNDLE_MAX_BYTES = 10 * 1024 * 1024;
export const BUNDLE_FILES = Object.freeze({
  manifest: 'scenario.yaml',
  params: 'params.schema.json',
  steps: 'steps.yaml',
  reference: 'reference.json',
  index: 'bundle.index.json',
} as const);
export const BASELINE_FILES: Readonly<Record<BaselineLayerId, string>> = Object.freeze({
  knobs: 'baseline/stack.yaml',
  zones: 'baseline/zones.yaml',
  fleet: 'baseline/fleet.yaml',
  hubData: 'baseline/hub-data.yaml',
  topology: 'baseline/topology.yaml',
  pins: 'baseline/pins.yaml',
});
export const CEL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const ScenarioIdSchema = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/)
  .describe('Stable bundle id: lowercase letters, digits and inner dashes, at most 63 characters');
export const SemverSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/)
  .describe('Immutable X.Y.Z version');
export const DigestSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .describe('sha256, lowercase hex');
export const DurationSchema = z
  .string()
  .regex(/^\d+(ms|s|m|h)$/)
  .describe('A duration such as 500ms, 30s, 20m or 1h');

export const BaselineLayerIdSchema = z
  .enum(['knobs', 'zones', 'fleet', 'hubData', 'topology', 'pins'])
  .describe('A baseline layer; the enum order is the converge order');
export type BaselineLayerId = z.infer<typeof BaselineLayerIdSchema>;
export const BASELINE_LAYER_ORDER = BaselineLayerIdSchema.options;

/** A layer that takes parameters may hold `${{ }}` templates; every other layer's document is literal. */
export const BASELINE_LAYER_TAKES_PARAMS: Readonly<Record<BaselineLayerId, boolean>> = Object.freeze({
  knobs: true,
  zones: false,
  fleet: false,
  hubData: false,
  topology: true,
  pins: true,
});

// extract() takes a non-empty tuple, which the type of a filtered array cannot promise
function layersTakingParams(): [BaselineLayerId, ...BaselineLayerId[]] {
  const [first, ...rest] = BASELINE_LAYER_ORDER.filter((layer) => BASELINE_LAYER_TAKES_PARAMS[layer]);
  if (first === undefined) throw new Error('no baseline layer takes parameters');
  return [first, ...rest];
}

export const PromotableLayerSchema = BaselineLayerIdSchema.extract(layersTakingParams()).describe(
  'A baseline layer that takes parameters, so a captured value in it can become a bundle parameter',
);

export const ResetModeSchema = z
  .enum(['none', 'soft', 'full'])
  .describe('none converges only; soft resets the pinned devices and lab topologies; full runs the reset stack op');
export type ResetMode = z.infer<typeof ResetModeSchema>;

export const ScenarioPhaseSchema = z
  .enum(['preflight', 'review', 'reset', 'converge', 'verify', 'steps', 'cleanup', 'report'])
  .describe('A run phase, in order');
export type ScenarioPhase = z.infer<typeof ScenarioPhaseSchema>;

export const PlaneSchema = z.enum(['vm', 'baremetal']).describe('A fleet plane');
export const HostOsSchema = z.enum(['darwin', 'linux']).describe('A host operating system');

export const ScenarioRequiresSchema = z
  .object({
    stepKinds: z.array(z.string()).default([]).describe('Step ids the bundle uses'),
    knobPaths: z.array(z.string()).default([]).describe('Knob paths the baseline sets'),
    planes: z.array(PlaneSchema).default([]).describe('Planes that must be on'),
    environments: z.array(z.string()).default([]).describe('Symbolic topology environments the bundle maps'),
    os: z.array(HostOsSchema).default([]).describe('Host operating systems the bundle runs on; empty means any'),
    credentials: z.array(z.string()).default([]).describe('Credentials the user must hold, such as air-token'),
    minNodes: z.number().int().min(0).default(0).describe('Fleet nodes the steps need'),
    controlCenter: z
      .boolean()
      .default(false)
      .describe('A step or a baseline layer calls the control-center API; SIM_BUNDLE refuses such a bundle'),
  })
  .strict();
export type ScenarioRequires = z.infer<typeof ScenarioRequiresSchema>;

export const ScenarioManifestSchema = z
  .object({
    apiVersion: z.literal(SCENARIO_API_VERSION).describe('Bundle format version'),
    kind: z.literal('Scenario').describe('Document kind of scenario.yaml'),
    id: ScenarioIdSchema,
    version: SemverSchema,
    title: z.string().min(1).describe('Card title'),
    description: z.string().default('').describe('What the scenario proves'),
    author: z
      .string()
      .min(1)
      .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/)
      .describe('Author handle: lowercase letters, digits and inner dashes; also the fork suffix on a collision'),
    authoredOn: z
      .object({
        commit: z.string().describe('Author checkout commit'),
        date: z.string().date().describe('ISO date, YYYY-MM-DD'),
      })
      .strict()
      .describe('Where and when the author built the bundle'),
    baseline: z
      .object({
        reset: ResetModeSchema.default('soft'),
        layers: z.array(BaselineLayerIdSchema).default([]).describe('Layers the bundle carries files for'),
      })
      .strict()
      .default({})
      .describe('The stack state the run converges to before the steps'),
    requires: ScenarioRequiresSchema.default({}).describe('What the bundle needs; derived from the bundle content'),
    disabledReason: z.string().optional().describe('Set on a bundle that cannot run yet; preflight blocks it'),
  })
  .strict();
export type ScenarioManifest = z.infer<typeof ScenarioManifestSchema>;

export const StackChoiceSourceIdSchema = z
  .enum(['fleet.nodes', 'os.catalog', 'layers', 'disk-layouts', 'topology.nodes', 'netris.versions'])
  .describe('A live value source for a stackChoice parameter');
export type StackChoiceSourceId = z.infer<typeof StackChoiceSourceIdSchema>;

export const ParamWidgetIdSchema = z
  .enum(['cloud-init', 'ipxe', 'rescue-os', 'plan-builder'])
  .describe(
    'A control-center rendering hint: the editor that replaces the default control; list pickers follow x-stackChoice',
  );
export type ParamWidgetId = z.infer<typeof ParamWidgetIdSchema>;

const ParamTypeSchema = z
  .enum(['string', 'integer', 'number', 'boolean', 'array', 'object'])
  .describe('A JSON Schema type');

export const ParamPropertySchema = z
  .object({
    type: ParamTypeSchema,
    title: z.string().optional().describe('Form label'),
    description: z.string().optional().describe('Help text under the control'),
    default: z.unknown().optional().describe('Value used when the run sets none'),
    enum: z
      .array(z.union([z.string(), z.number()]))
      .optional()
      .describe('Allowed values'),
    minimum: z.number().optional().describe('Smallest allowed number'),
    maximum: z.number().optional().describe('Largest allowed number'),
    minLength: z.number().int().optional().describe('Shortest allowed string'),
    maxLength: z.number().int().optional().describe('Longest allowed string'),
    pattern: z.string().optional().describe('Regular expression a string must match'),
    minItems: z.number().int().optional().describe('Fewest allowed array items'),
    items: z
      .object({
        type: ParamTypeSchema,
        enum: z
          .array(z.union([z.string(), z.number()]))
          .optional()
          .describe('Allowed item values'),
      })
      .strict()
      .optional()
      .describe('Item schema of an array parameter'),
    'x-secret': z.boolean().optional().describe('Redacted in logs and reports, never stored in a bundle'),
    'x-stackChoice': z
      .object({
        source: StackChoiceSourceIdSchema,
        multi: z.boolean().default(false).describe('Allows several values'),
      })
      .strict()
      .optional()
      .describe('Offers live stack values as the choices'),
    'x-widget': ParamWidgetIdSchema.optional(),
    'x-fanout': z.boolean().optional().describe('Several values start one run each instead of one run'),
  })
  .strict();
export type ParamProperty = z.infer<typeof ParamPropertySchema>;

export const ParamsDocSchema = z
  .object({
    $schema: z.literal('https://json-schema.org/draft/2020-12/schema').describe('JSON Schema dialect'),
    type: z.literal('object').describe('Always object'),
    additionalProperties: z.literal(false).default(false).describe('Always false; absent means false'),
    properties: z
      .record(z.string().regex(CEL_IDENTIFIER_RE), ParamPropertySchema)
      .default({})
      .describe('Parameter name → its schema; a name is a CEL identifier'),
    required: z.array(z.string()).default([]).describe('Parameters the run must set'),
    'x-rules': z
      .array(
        z
          .object({
            expr: z.string().describe('CEL expression that must hold'),
            message: z.string().describe('Error shown when the expression is false'),
          })
          .strict(),
      )
      .default([])
      .describe('CEL rules over params, such as toVersion > fromVersion'),
  })
  .strict();
export type ParamsDoc = z.infer<typeof ParamsDocSchema>;

export const ScenarioStepSchema = z
  .object({
    id: z.string().regex(CEL_IDENTIFIER_RE).optional().describe('CEL identifier, so steps.<id> resolves'),
    step: z.string().min(1).describe('A step id from the catalog'),
    label: z.string().optional().describe('Display label; the catalog step id when unset'),
    with: z.record(z.unknown()).default({}).describe('Step inputs, checked against its withSchema; may hold templates'),
    that: z.string().optional().describe('The condition of an assert step'),
    timeout: DurationSchema.optional().describe('Fails one attempt after this long'),
    retry: z
      .object({
        attempts: z.number().int().min(1).max(10).describe('Total tries, the first included'),
        interval: DurationSchema.describe('Wait between tries'),
      })
      .strict()
      .optional()
      .describe('Tries a failing step again'),
    when: z.string().optional().describe('CEL condition; false skips the step'),
    expect: z.literal('fail').optional().describe('fail passes the step only when it fails'),
  })
  .strict();
export type ScenarioStep = z.infer<typeof ScenarioStepSchema>;

export const StepsDocSchema = z
  .object({
    apiVersion: z.literal(SCENARIO_API_VERSION).describe('Bundle format version'),
    kind: z.literal('Steps').describe('Document kind of steps.yaml'),
    target: z
      .object({
        select: z.string().default('inventory').describe('inventory, any, or a CEL template that yields one'),
        nodeParam: z
          .string()
          .regex(CEL_IDENTIFIER_RE)
          .optional()
          .describe('The parameter that holds the pinned fleet node index; absent or unset means auto-select'),
      })
      .strict()
      .default({})
      .describe('How the run picks its device'),
    checks: z.array(ScenarioStepSchema).default([]).describe('Steps that run first; a failure skips all but cleanup'),
    steps: z.array(ScenarioStepSchema).min(1).describe('The steps under test; a failure skips the later ones'),
    cleanup: z.array(ScenarioStepSchema).default([]).describe('Steps that always run last, also after a failure'),
  })
  .strict();
export type StepsDoc = z.infer<typeof StepsDocSchema>;

export const BundleFileIndexSchema = z
  .object({
    apiVersion: z.literal(SCENARIO_API_VERSION).describe('Bundle format version'),
    files: z.record(z.string(), DigestSchema.describe('sha256 of the file')).describe('Bundle-relative path → sha256'),
  })
  .strict()
  .describe('bundle.index.json: the digest of every file in one bundle');
export type BundleFileIndex = z.infer<typeof BundleFileIndexSchema>;

export const BundleIndexSchema = z
  .record(ScenarioIdSchema, z.record(SemverSchema, DigestSchema.describe('sha256 of the stored .tgz')))
  .describe('A library root index.json: bundle id → version → digest');
export type BundleIndex = z.infer<typeof BundleIndexSchema>;

export const ReferenceResultSchema = z
  .object({
    apiVersion: z.literal(SCENARIO_API_VERSION).describe('Bundle format version'),
    kind: z.literal('ReferenceResult').describe('Document kind of reference.json'),
    runId: z.string().describe('The scenario run that produced the reference'),
    commit: z.string().describe('Author checkout commit'),
    os: HostOsSchema,
    arch: z.string().describe('Host CPU architecture, as process.arch'),
    finishedAt: z.number().describe('Epoch ms'),
    steps: z
      .array(
        z
          .object({
            id: z.string().describe('Resolved step id'),
            step: z.string().describe('Catalog step id'),
            status: ResultStatusSchema,
          })
          .strict(),
      )
      .describe('The outcome of every step in the author run'),
  })
  .strict();
export type ReferenceResult = z.infer<typeof ReferenceResultSchema>;

const ApiBaseSchema = z.enum(['hub', 'lab']).describe('The API a request step calls');

export const ResolvedRequestSchema = z.object({
  base: ApiBaseSchema,
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).describe('HTTP method of the route'),
  path: z.string().describe('Route path with :params still in place'),
});

export const ResolvedStepSchema = ScenarioStepSchema.extend({
  id: z.string().regex(CEL_IDENTIFIER_RE).describe('Step id; generated from the position when the bundle sets none'),
  request: ResolvedRequestSchema.optional().describe('The route a hub.request or lab.request step calls'),
});
export type ResolvedStep = z.infer<typeof ResolvedStepSchema>;

export const ResolvedRunSchema = z.object({
  runId: z.string().describe('Scenario run id'),
  bundleId: ScenarioIdSchema,
  bundleVersion: SemverSchema,
  params: z.record(z.unknown()).describe('Parameters with their defaults applied'),
  env: z
    .object({
      os: HostOsSchema,
      arch: z.string().describe('Host CPU architecture, as process.arch'),
      slot: z.number().int().describe('Stack slot of the checkout'),
    })
    .describe('Host facts CEL reads as env'),
  anchors: z.record(z.string()).default({}).describe('Baseline values CEL reads as baseline.anchors'),
  target: z
    .object({
      select: z.enum(['inventory', 'any']).describe('inventory picks a device in inventory; any picks any device'),
      node: z.number().int().nullable().describe('Pinned fleet node index; null means auto-select'),
    })
    .describe('How the engine picks its device'),
  checks: z.array(ResolvedStepSchema).describe('Steps that run first'),
  steps: z.array(ResolvedStepSchema).describe('The steps under test'),
  cleanup: z.array(ResolvedStepSchema).describe('Steps that always run last'),
});
export type ResolvedRun = z.infer<typeof ResolvedRunSchema>;

/** The step list one scenario child runs. */
export type ScenarioChildPhase = 'checks' | 'steps' | 'cleanup';
type CaseStep = Pick<ResolvedStep, 'id' | 'label' | 'step'>;

export const scenarioSuiteName = (bundleId: string, phase: ScenarioChildPhase): string =>
  `scenario ${bundleId} · ${phase}`;
export const scenarioStepTitle = (step: CaseStep): string => `${step.id} · ${step.label ?? step.step}`;
/** The full vitest case name: the suite name and the step title joined by one space, as the JSON reporter joins them. */
export const scenarioCaseName = (bundleId: string, phase: ScenarioChildPhase, step: CaseStep): string =>
  `${scenarioSuiteName(bundleId, phase)} ${scenarioStepTitle(step)}`;

export const ScenarioLeaseKindSchema = z.enum(['stack', 'node']).describe('stack blocks stack and fleet ops');
export const ScenarioRunModeSchema = z
  .enum(['full', 'baseline-only', 'steps-only'])
  .describe('full runs every phase; baseline-only skips steps and cleanup; steps-only skips reset and converge');
export const ScenarioRunStatusSchema = z
  .enum(['running', 'stopped', 'passed', 'failed', 'cancelled'])
  .describe('stopped = verify found a difference and the run waits for "Run steps anyway" or a cancel');
export const ScenarioLastResultSchema = ScenarioRunStatusSchema.extract(['passed', 'failed', 'cancelled']).describe(
  'How a finished run ended',
);
export type ScenarioLastResult = z.infer<typeof ScenarioLastResultSchema>;

export const LayerChangeSchema = z.object({
  layer: BaselineLayerIdSchema,
  summary: z.string().describe('One-line summary of the change'),
  details: z.array(z.string()).describe('Detail lines under the summary'),
  dataLoss: z.boolean().describe('Applying it destroys data, such as a disk recreate'),
  hostExec: z
    .boolean()
    .describe('Applying it runs commands on the user machine, such as a host mesh join; the review lists it'),
});
export type LayerChange = z.infer<typeof LayerChangeSchema>;

export const LayerDiffSchema = z.object({
  layer: BaselineLayerIdSchema,
  kind: z
    .enum(['missing', 'unexpected', 'field-diff'])
    .describe('missing = in the baseline only; unexpected = on the stack only; field-diff = a field differs'),
  key: z.string().describe('The item that differs, such as a knob path or a zone name'),
  field: z.string().nullable().describe('The field that differs; null unless kind is field-diff'),
  expected: z.unknown().describe('The baseline value; null when unexpected'),
  actual: z.unknown().describe('The stack value; null when missing'),
});
export type LayerDiff = z.infer<typeof LayerDiffSchema>;

export const ApiCallSchema = z.object({
  stepId: z.string().describe('The step that makes the call'),
  base: ApiBaseSchema,
  route: z.string().describe('Contract route id'),
  method: z.string().describe('HTTP method of the route'),
  path: z.string().describe('Route path with :params still in place'),
  capability: z
    .enum([...LAB_CAPABILITIES, 'per-run', 'hub'])
    .describe('The lab capability the route declares; hub for a hub call'),
  body: z.unknown().optional().describe('The step with.body, before its templates render'),
});
export type ApiCall = z.infer<typeof ApiCallSchema>;

export const ScenarioReviewSchema = z.object({
  reset: ResetModeSchema,
  lease: ScenarioLeaseKindSchema,
  changes: z.array(LayerChangeSchema).describe('What converge changes, per layer'),
  apiCalls: z.array(ApiCallSchema).describe('Every hub and lab call the steps make'),
  hostExecCalls: z.array(ApiCallSchema).describe('Calls that run commands on the user machine; need a second confirm'),
  dataLoss: z.boolean().describe('The reset or a change destroys data'),
  warnings: z.array(z.string()).describe('Notes that do not block the start, such as a moving pin alias'),
  digest: z.string().describe('sha256 of this review; a start echoes it'),
});
export type ScenarioReview = z.infer<typeof ScenarioReviewSchema>;

export const PreflightItemSchema = z.object({
  id: z.string().describe('Stable check id'),
  label: z.string().describe('Human label'),
  status: z.enum(['ok', 'warn', 'fail']).describe('fail blocks the start; warn does not'),
  detail: z.string().nullable().describe('What the check found; null when there is nothing to add'),
  fix: z
    .union([
      z.object({
        kind: z.literal('stack-op').describe('Fixed by a stack op'),
        opId: z.string().describe('The stack op to run'),
      }),
      z.object({
        kind: z.literal('text').describe('Fixed by hand'),
        text: z.string().describe('What the user must do'),
      }),
    ])
    .nullable()
    .describe('How to clear a failing item; null when there is no fix'),
});
export type PreflightItem = z.infer<typeof PreflightItemSchema>;

export const ScenarioLibraryEntrySchema = z.object({
  id: ScenarioIdSchema,
  version: SemverSchema,
  digest: DigestSchema.describe('sha256 of the stored .tgz; for a built-in or vendor folder, of its content index'),
  contentDigest: DigestSchema.describe(
    "sha256 of the code-point-key-sorted compact JSON of the index's files map (jq -cS .files); equal content, equal digest",
  ),
  title: z.string().describe('Card title'),
  description: z.string().describe('What the scenario proves'),
  author: z.string().describe('Author handle'),
  root: z
    .enum(['builtin', 'vendor', 'user', 'draft'])
    .describe('draft = a bundle folder an author tests before it is saved'),
  baseline: z
    .object({
      reset: ResetModeSchema,
      layers: z.array(BaselineLayerIdSchema).describe('Layers the bundle carries files for'),
    })
    .describe('The manifest baseline'),
  requires: ScenarioRequiresSchema.describe('What the bundle needs'),
  params: ParamsDocSchema.describe('The bundle parameter schema'),
  disabledReason: z.string().nullable().describe('Why the bundle cannot run yet; null when it can'),
  lastResult: ScenarioLastResultSchema.nullable().describe(
    'Outcome of the newest run of this bundle; null before the first',
  ),
});
export type ScenarioLibraryEntry = z.infer<typeof ScenarioLibraryEntrySchema>;

export const ScenarioPrepareSchema = z.object({
  bundle: ScenarioLibraryEntrySchema.describe('The bundle the run would start'),
  params: z.record(z.unknown()).describe('Merged parameters, secrets redacted'),
  preflight: z.array(PreflightItemSchema).describe('Checks that run before a start'),
  review: ScenarioReviewSchema.nullable().describe('Null while a preflight item fails'),
});
export type ScenarioPrepare = z.infer<typeof ScenarioPrepareSchema>;

export const ScenarioRunSchema = z.object({
  id: z.string().describe('Scenario run id'),
  bundleId: ScenarioIdSchema,
  bundleVersion: SemverSchema,
  digest: DigestSchema.describe('The library digest of the bundle the run started'),
  mode: ScenarioRunModeSchema,
  reset: ResetModeSchema,
  lease: ScenarioLeaseKindSchema,
  nodeIndex: z.number().int().nullable().describe('Pinned fleet node index; null means auto-select'),
  phase: ScenarioPhaseSchema,
  status: ScenarioRunStatusSchema,
  unverified: z.boolean().describe('The steps ran over a verify difference'),
  params: z.record(z.unknown()).describe('Secrets redacted'),
  ledgerRunIds: z.array(z.string()).describe('One ledger run per control-center lifetime the run spanned'),
  startedAt: z.number().describe('Epoch ms'),
  finishedAt: z.number().nullable().describe('Epoch ms; null while the run is live'),
});
export type ScenarioRun = z.infer<typeof ScenarioRunSchema>;

export const PhaseStatusSchema = z
  .enum(['running', 'passed', 'failed', 'skipped', 'cancelled'])
  .describe('A finished phase is passed, failed, skipped or cancelled');
export type PhaseStatus = z.infer<typeof PhaseStatusSchema>;

export const PhaseResultSchema = z.object({
  phase: ScenarioPhaseSchema,
  status: PhaseStatusSchema,
  durationMs: z.number().nullable().describe('Null when no duration was measured'),
  detail: z.string().nullable().describe('One-line outcome; null when there is nothing to add'),
});
export const StepResultSchema = z.object({
  id: z.string().describe('Resolved step id'),
  step: z.string().describe('Catalog step id'),
  status: ResultStatusSchema,
  durationMs: z.number().nullable().describe('Null when no duration was measured'),
  message: z.string().nullable().describe('Failure or skip reason; null when there is none'),
  outputs: z.record(z.unknown()).describe('Step outputs, read as steps.<id>.outputs'),
});
export type StepResult = z.infer<typeof StepResultSchema>;

export const ScenarioReportSchema = z.object({
  runId: z.string().describe('Scenario run id'),
  bundleId: ScenarioIdSchema,
  bundleVersion: SemverSchema,
  digest: DigestSchema.describe('The library digest of the bundle the run started'),
  status: ScenarioRunStatusSchema,
  commit: z.string().describe('Checkout commit the run used'),
  os: HostOsSchema,
  arch: z.string().describe('Host CPU architecture, as process.arch'),
  slot: z.number().int().describe('Stack slot the run used'),
  startedAt: z.number().describe('Epoch ms'),
  finishedAt: z.number().nullable().describe('Null while the run is live'),
  unverified: z.boolean().describe('The steps ran over a verify difference'),
  params: z.record(z.unknown()).describe('Secrets redacted'),
  resolvedBaseline: z.record(z.unknown()).describe('The baseline the run converged to, secrets redacted'),
  phases: z.array(PhaseResultSchema).describe('One result per phase'),
  steps: z.array(StepResultSchema).describe('One result per step'),
  verifyDiffs: z.array(LayerDiffSchema).describe('What verify found different from the baseline'),
  reference: z
    .enum(['matches', 'differs', 'none'])
    .describe('How the step outcomes compare with the author reference; none when the bundle has none'),
  referenceDiffs: z.array(z.string()).describe('One line per step whose outcome differs from the reference'),
});
export type ScenarioReport = z.infer<typeof ScenarioReportSchema>;

export const ActiveBaselineSchema = z
  .object({
    runId: z.string().describe('The run that loaded the baseline'),
    bundleId: ScenarioIdSchema,
    bundleVersion: SemverSchema,
    loadedAt: z.number().describe('Epoch ms'),
  })
  .nullable();
export type ActiveBaseline = z.infer<typeof ActiveBaselineSchema>;

export const ScenarioEventSchema = z.object({
  id: z.number().int().describe('Event sequence number'),
  runId: z.string().describe('Scenario run id'),
  timestamp: z.number().describe('Epoch ms'),
  phase: ScenarioPhaseSchema,
  level: TestEventLevelSchema,
  message: z.string().describe('Event text'),
});
export type ScenarioEvent = z.infer<typeof ScenarioEventSchema>;
