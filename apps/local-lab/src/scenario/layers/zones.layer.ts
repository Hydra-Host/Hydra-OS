import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';

import {
  type LayerChange,
  type LayerDiff,
  SCENARIO_API_VERSION,
  type ZoneWrite,
  ZoneWriteSchema,
} from '../../contract';
import { ZonesService } from '../../zones/zones.service';
import { parseVersioned } from '../bundle/bundle-codec';
import type { BaselineLayer, LayerApplyContext, LayerCapture, LayerRequirement } from './baseline-layer';
import { type FleetPort, parseFleetDoc, TopologyFleetPort } from './fleet.layer';

export const ZonesDocSchema = z
  .object({
    apiVersion: z.literal(SCENARIO_API_VERSION),
    kind: z.literal('Zones'),
    zones: z.array(ZoneWriteSchema).min(1),
  })
  .strict();

const ZonesSnapshotSchema = ZonesDocSchema.extend({ nodeZones: z.record(z.string(), z.string()) });

export interface ZonePort {
  read(): Promise<ZoneWrite[]>;
  /** `owner` is the scenario run writing, so the stack lease it holds admits the write. */
  write(zones: ZoneWrite[], nodeZones: Record<string, string>, owner: string): Promise<void>;
}

@Injectable()
export class ServiceZonePort implements ZonePort {
  constructor(@Inject(ZonesService) private readonly zones: Pick<ZonesService, 'getConfig' | 'putConfig'>) {}

  async read(): Promise<ZoneWrite[]> {
    return (await this.zones.getConfig()).zones.map((zone) => ({
      name: zone.name,
      index: zone.index,
      bridges: zone.bridges,
    }));
  }

  async write(zones: ZoneWrite[], nodeZones: Record<string, string>, owner: string): Promise<void> {
    await this.zones.putConfig({ zones, nodeZones }, owner);
  }
}

const key = (zone: ZoneWrite) => `${zone.name}/${zone.index}/${zone.bridges}`;

@Injectable()
export class ZonesLayer implements BaselineLayer {
  readonly id = 'zones';

  constructor(
    @Inject(ServiceZonePort) private readonly port: ZonePort,
    @Inject(TopologyFleetPort) private readonly fleet: Pick<FleetPort, 'read'>,
  ) {}

  requires(): LayerRequirement {
    return { ok: true };
  }

  async capture(): Promise<LayerCapture> {
    return {
      available: true,
      reason: null,
      doc: { apiVersion: SCENARIO_API_VERSION, kind: 'Zones', zones: await this.port.read() },
      excluded: [],
    };
  }

  private async diffs(want: ZoneWrite[]): Promise<LayerDiff[]> {
    const have = await this.port.read();
    const haveKeys = new Set(have.map(key));
    const wantKeys = new Set(want.map(key));
    return [
      ...want
        .filter((zone) => !haveKeys.has(key(zone)))
        .map((zone): LayerDiff => ({
          layer: 'zones',
          kind: 'missing',
          key: zone.name,
          field: null,
          expected: zone,
          actual: null,
        })),
      ...have
        .filter((zone) => !wantKeys.has(key(zone)))
        .map((zone): LayerDiff => ({
          layer: 'zones',
          kind: 'unexpected',
          key: zone.name,
          field: null,
          expected: null,
          actual: zone,
        })),
    ];
  }

  async plan(desired: unknown): Promise<LayerChange | null> {
    const diffs = await this.diffs(parseVersioned(ZonesDocSchema, desired, 'Zones').zones);
    if (diffs.length === 0) return null;
    return {
      layer: 'zones',
      summary: `${diffs.length} zone change(s)`,
      details: diffs.map((d) => `${d.kind} ${d.key}`),
      dataLoss: false,
      hostExec: false,
    };
  }

  async apply(desired: unknown, ctx: LayerApplyContext): Promise<void> {
    const zones = parseVersioned(ZonesDocSchema, desired, 'Zones').zones;
    const fleetDoc = ctx.baseline.fleet === undefined ? null : parseFleetDoc(ctx.baseline.fleet);
    await this.write(zones, ctx, (_name, index) => fleetDoc?.nodes.find((n) => n.index === index)?.zone);
  }

  private async write(
    zones: ZoneWrite[],
    ctx: LayerApplyContext,
    pinned: (name: string, index: number) => string | undefined,
  ): Promise<void> {
    if ((await this.diffs(zones)).length === 0) return;
    const declared = new Set(zones.map((zone) => zone.name));
    const nodeZones: Record<string, string> = {};
    (await this.fleet.read()).forEach((node, index) => {
      nodeZones[node.name] = pinned(node.name, index) ?? (declared.has(node.zone) ? node.zone : (zones[0]?.name ?? ''));
    });
    await this.port.write(zones, nodeZones, ctx.scenarioRunId);
    await ctx.runStackOp('zone-seed');
  }

  async verify(desired: unknown): Promise<LayerDiff[]> {
    return this.diffs(parseVersioned(ZonesDocSchema, desired, 'Zones').zones);
  }

  // node names are this stack's own, so the node map rides in the snapshot and never in a bundle
  async snapshot(): Promise<unknown> {
    const nodeZones = Object.fromEntries((await this.fleet.read()).map((node) => [node.name, node.zone]));
    return { apiVersion: SCENARIO_API_VERSION, kind: 'Zones', zones: await this.port.read(), nodeZones };
  }

  async restore(snapshot: unknown, ctx: LayerApplyContext): Promise<void> {
    const { zones, nodeZones } = parseVersioned(ZonesSnapshotSchema, snapshot, 'Zones');
    await this.write(zones, ctx, (name) => nodeZones[name]);
  }
}
