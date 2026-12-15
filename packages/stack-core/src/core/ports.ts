// Ports — the injectable seams that let one engine run in two modes.
//
// The core engine performs NO I/O of its own. It talks to the outside world
// only through these interfaces: a Dispatcher (how a resolved step slice reaches
// an agent), a Logger, and a Clock. The standalone adapter and the Hydra OS plugin
// each supply their own implementations; the engine never knows which it is in.
//
// In production the Dispatcher is backed by the gRPC AgentControl.Session stream
// from schemas/stack.proto — DispatchStep down, StepStatus/StepOutputs up. In
// standalone/demo mode it is the in-process SimulatedDispatcher. The shapes here
// deliberately mirror the proto messages so a gRPC implementation is a thin
// translation layer.

import type { LoggerPort } from '@repo/utils';

import type { Executor } from './schema.js';

/** Mirrors proto Scope: PER_HOST (bash/docker) vs PER_ROLE (ansible/terraform). */
export type Scope = 'PER_HOST' | 'PER_ROLE';

/** One entry of a per-role topology array — mirrors proto TopologyEntry. */
export interface TopologyEntry {
  rentalId: string;
  name: string;
  value: string;
}

/**
 * A resolved input on the wire — mirrors proto ResolvedInput. The server
 * resolves the value; the agent renders it into all formats at once (env var,
 * inputs/<name> file, tfvars entry). A per-role topology input is an array;
 * everything else is a scalar string.
 */
export interface ResolvedInput {
  name: string;
  value: string | TopologyEntry[];
  secret: boolean;
}

/** Mirrors proto OutputSpec — the manifest the agent must capture. */
export interface OutputSpec {
  name: string;
  path: string;
}

/**
 * The need-to-know slice handed to one agent for one dispatch — mirrors proto
 * DispatchStep. It carries ONLY this host's step, its resolved inputs, and its
 * output manifest; never the whole stack.
 */
export interface StepDispatch {
  dispatchId: string;
  stack: string;
  role: string;
  step: string;
  executor: Executor;
  scope: Scope;
  /** Fetchable payload ref (or docker image). Empty when `command`/`path` is set. */
  image: string;
  /** Inline script body (bash/python). Empty otherwise. */
  command: string;
  /** Payload dir inside the stack's own image (payloads/<path>). Empty otherwise. */
  path: string;
  /** The stack's own OCI image ref (self-reference) — the agent pulls it for `path` steps. */
  stackImage: string;
  /** The host this slice targets. Set for PER_HOST; the elected control host for PER_ROLE. */
  hostId: string;
  inputs: ResolvedInput[];
  outputs: OutputSpec[];
  /** True for teardown steps — affects only how the agent reads exit 255. */
  teardown: boolean;
  /** Implicit context the agent exports (BROKKR_HOST_*, BROKKR_STACK_*, …). */
  context: Record<string, string>;
}

/**
 * What the agent observed about the payload process — the meaningful subset of
 * proto StepStatus.Kind. Not a workflow phase: the agent doesn't model the
 * stack lifecycle, it just reports that the process `exited` (with a
 * code) or never started (`setup_failed`).
 */
export type StepOutcome = 'exited' | 'setup_failed';

/**
 * The agent's reply for a dispatch, collapsed to its final form — the union of
 * proto StepStatus (the exit code) and StepOutputs (captured files). The exit
 * code is the synchronization primitive of the exit-code contract (AGENT.md):
 * 0 converged · 75 in progress · 255 degraded · other transient.
 */
export interface StepResult {
  outcome: StepOutcome;
  /** Meaningful only when outcome === 'exited'. */
  exitCode: number;
  /** Captured outputs by name (proto CapturedOutput.content), UTF-8 text. */
  outputs: Record<string, string>;
  /** Optional human-readable transcript pointer for the graph view (ReturnLogs). */
  logPointer?: string;
}

/** Lifecycle events the server emits as a grouped DispatchEvent — mirrors proto LifecycleEvent. */
export type LifecycleEvent = 'evacuate' | 'rejoin' | 'degraded';

/**
 * A grouped lifecycle dispatch to a single host: all of one role's handler
 * steps for a given event, bundled into one ServerMessage{dispatch_event}.
 * Mirrors proto DispatchEvent. The agent runs each step in turn and reports
 * per-step StepStatus / StepOutputs keyed by dispatch_id, so result tracking
 * is identical to plain DispatchStep emission.
 */
export interface EventDispatch {
  hostId: string;
  role: string;
  event: LifecycleEvent;
  steps: StepDispatch[];
}

/**
 * How a resolved step slice reaches the host that runs it. The only seam
 * between the central brain and the on-host hands.
 */
export interface Dispatcher {
  dispatch(slice: StepDispatch): Promise<StepResult>;
  /**
   * Optional grouped lifecycle dispatch. When present, the engine emits one
   * DispatchEvent per (host, role, event) instead of N independent DispatchSteps,
   * so the agent sees the lifecycle grouping on the wire. Implementations that
   * omit this (e.g. the simulator) get per-step dispatch as a fallback.
   * Returns one StepResult per step in the same order as `group.steps`.
   */
  dispatchEvent?(group: EventDispatch): Promise<StepResult[]>;
}

export type Logger = LoggerPort;

export interface Clock {
  now(): number;
}

/**
 * Fleet allocator — the seam that turns `provisionCount` host slots into real
 * machines. The engine asks for device ids it may allocate (eligible by the
 * adapter's own policy, e.g. an "available" status allow-list), excluding ids
 * already claimed across stacks. The standalone adapter backs this with the
 * zone controller fleet; omit it and provisionCount slots stay synthetic
 * placeholders (the prior behaviour).
 */
/**
 * Context for one allocation request — which stack (and, crucially, which
 * tenant/organization) the slots are being bound for. Boss's OrgDeviceAllocator
 * uses `tenant` to restrict the pool to the owning org's own machines
 * ("org-owned devices only"). Optional so org-blind adapters (the sim, tests)
 * need not supply it.
 */
export interface AllocationContext {
  stackUid?: string;
  stackName?: string;
  /** The owning organization id (carried on the stack as metadata.tenant). */
  tenant?: string;
  /**
   * The stack's zone/data center (carried as metadata.datacenter). Boss's
   * OrgDeviceAllocator restricts the pool to this zone — a Stack never spans
   * zones. Optional so zone-blind adapters (the sim, tests) need not supply it.
   */
  zone?: string;
}

export interface FleetAllocator {
  /** Allocatable device ids, in a stable order, minus `excluded`. */
  availableDevices(excluded: ReadonlySet<string>, context?: AllocationContext): Promise<string[]>;
}

export const consoleLogger: Logger = {
  debug: (m, meta) => emit('debug', m, meta),
  info: (m, meta) => emit('info', m, meta),
  warn: (m, meta) => emit('warn', m, meta),
  error: (m, meta) => emit('error', m, meta),
};

function emit(level: string, msg: string, meta?: Record<string, unknown>): void {
  const suffix = meta && Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
  console.error(`[stack:${level}] ${msg}${suffix}`);
}

export const systemClock: Clock = { now: () => Date.now() };

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
