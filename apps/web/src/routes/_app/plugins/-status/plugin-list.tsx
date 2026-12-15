import type { AttentionItem, AttentionLevel, PluginConfigLayer, PluginStatusRow } from '@repo/api-client';
import { pluginWhy } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Input } from '@repo/ui/components/input';
import { cn } from '@repo/ui/utils';
import { useId, useState } from 'react';

import { LEVEL_BADGE } from './attention';

const GROUPS = [
  { id: 'attention', label: 'Needs attention' },
  { id: 'enabled', label: 'Enabled' },
  { id: 'disabled', label: 'Disabled' },
] as const;

type GroupId = (typeof GROUPS)[number]['id'];

interface ListEntry {
  row: PluginStatusRow;
  group: GroupId;
  worst: AttentionLevel | undefined;
  flagged: number;
}

function groupOf(row: PluginStatusRow, flagged: number): GroupId {
  if (flagged > 0) return 'attention';
  return row.enabled ? 'enabled' : 'disabled';
}

function matchesText(row: PluginStatusRow, text: string): boolean {
  const needle = text.trim().toLowerCase();
  return needle === '' || row.id.toLowerCase().includes(needle) || row.package.toLowerCase().includes(needle);
}

function entryOf(row: PluginStatusRow, attention: AttentionItem[]): ListEntry {
  const flaggedItems = attention.filter((item) => item.pluginId === row.id && item.level !== 'note');
  return { row, group: groupOf(row, flaggedItems.length), worst: flaggedItems[0]?.level, flagged: flaggedItems.length };
}

const ENTRY_CLASS = 'h-auto w-full flex-col items-stretch gap-0.5 px-3 py-2 text-left font-normal';

export function PluginList({
  rows,
  layers,
  attention,
  selectedId,
  onSelect,
}: {
  rows: PluginStatusRow[];
  layers: PluginConfigLayer[];
  /** Sorted worst first, so the first item of a plugin holds its worst level. */
  attention: AttentionItem[];
  selectedId: string | undefined;
  onSelect: (pluginId: string | undefined) => void;
}) {
  const [text, setText] = useState('');
  const headingId = useId();
  const entries = rows.filter((row) => matchesText(row, text)).map((row) => entryOf(row, attention));

  return (
    <nav aria-label="Plugins" className="border-border rounded-lg border">
      <div className="border-border border-b p-2">
        <Input
          aria-label="Filter plugins"
          placeholder="Filter by id or package"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </div>
      <div className="p-1">
        <Button
          variant={selectedId === undefined ? 'secondary' : 'ghost'}
          className={cn(ENTRY_CLASS, 'font-medium')}
          aria-current={selectedId === undefined ? 'page' : undefined}
          onClick={() => onSelect(undefined)}
        >
          Overview
        </Button>
      </div>
      {GROUPS.map((group) => {
        const shown = entries.filter((entry) => entry.group === group.id);
        if (shown.length === 0) return null;
        const groupHeadingId = `${headingId}-${group.id}`;
        return (
          <section key={group.id} aria-label={group.label}>
            <h3 id={groupHeadingId} className="text-text-muted px-3 pt-3 pb-1 text-xs tracking-wider uppercase">
              {`${group.label} · ${shown.length}`}
            </h3>
            <ul className="p-1">
              {shown.map(({ row, worst, flagged }) => (
                <li key={row.id}>
                  <Button
                    variant={row.id === selectedId ? 'secondary' : 'ghost'}
                    className={ENTRY_CLASS}
                    aria-current={row.id === selectedId ? 'page' : undefined}
                    onClick={() => onSelect(row.id)}
                  >
                    <span className="flex items-center gap-2">
                      <span className={cn('min-w-0 flex-1 truncate font-medium', !row.enabled && 'text-text-muted')}>
                        {row.id}
                      </span>
                      {worst !== undefined && (
                        <Badge variant={LEVEL_BADGE[worst]} size="sm">
                          {flagged}
                        </Badge>
                      )}
                    </span>
                    {!row.enabled && (
                      <span className="text-text-muted block truncate text-xs">{pluginWhy(row, layers)}</span>
                    )}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {entries.length === 0 && <p className="text-text-muted p-3 text-sm">No plugin matches the filter.</p>}
    </nav>
  );
}
