import { layerLabel, type AttentionLevel, type PluginConfigLayer, type StatusSummary } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Card, CardContent } from '@repo/ui/components/card';
import type { ReactNode } from 'react';

import { LEVEL_BADGE } from './attention';

const LAYER_KIND: Record<PluginConfigLayer['kind'], string> = {
  'base-preset': 'base preset',
  preset: 'preset',
  'operator-file': 'operator file',
  database: 'database',
  overlay: 'overlay',
};

function Tile({ label, value, children }: { label: string; value: string; children?: ReactNode }) {
  return (
    <Card>
      <CardContent className="space-y-1">
        <div className="text-text-muted text-xs tracking-wider uppercase">{label}</div>
        <div className="text-2xl font-semibold">{value}</div>
        {children !== undefined && <div className="text-text-muted text-sm">{children}</div>}
      </CardContent>
    </Card>
  );
}

function worstLevel(attention: StatusSummary['attention']): AttentionLevel | undefined {
  if (attention.error > 0) return 'error';
  if (attention.warning > 0) return 'warning';
  return undefined;
}

export function SummaryTiles({ summary, layers }: { summary: StatusSummary; layers: PluginConfigLayer[] }) {
  const { attention, contracts } = summary;
  const worst = worstLevel(attention);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3">
        <Tile label="Plugins" value={`${summary.enabled} of ${summary.installed}`}>
          enabled
        </Tile>
        <Tile label="Needs attention" value={String(attention.error + attention.warning)}>
          {worst === undefined ? 'no error or warning' : <Badge variant={LEVEL_BADGE[worst]}>{worst}</Badge>}
          {attention.note > 0 && (
            <span className="ml-2">{`+ ${attention.note} ${attention.note === 1 ? 'note' : 'notes'}`}</span>
          )}
        </Tile>
        <Tile label="Contracts" value={`${contracts.bound} of ${contracts.total}`}>
          bound
        </Tile>
        <Tile label="Plugin SDK" value={summary.sdkVersion} />
      </div>
      <div className="text-sm">
        <div className="text-text-muted mb-1 text-xs tracking-wider uppercase">Config layers, lowest first</div>
        {layers.length === 0 ? (
          <p className="text-text-muted">(none)</p>
        ) : (
          <ol className="flex flex-wrap gap-x-4 gap-y-1">
            {layers.map((layer, index) => (
              <li key={`${layer.kind}:${layer.spec}`} className="flex items-center gap-2">
                <span>{`${index + 1}. ${layerLabel(layer)}`}</span>
                <Badge variant="outline" size="sm">
                  {LAYER_KIND[layer.kind]}
                </Badge>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
