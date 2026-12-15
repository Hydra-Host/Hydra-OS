import type { AttentionItem, AttentionLevel } from '@repo/api-client';
import { Badge, type BadgeProps } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';

export const LEVEL_BADGE: Record<AttentionLevel, NonNullable<BadgeProps['variant']>> = {
  error: 'destructive',
  warning: 'warning',
  note: 'info',
};

function itemKey(item: AttentionItem): string {
  return [item.kind, item.pluginId, item.contract, item.code, item.message].join(':');
}

export function AttentionList({ items, onOpen }: { items: AttentionItem[]; onOpen?: (pluginId: string) => void }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Needs attention</CardTitle>
        <CardDescription>What the hub found at boot, worst first.</CardDescription>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <p className="text-text-muted text-sm">Nothing needs attention.</p>
        ) : (
          <ul className="divide-border divide-y">
            {items.map((item) => (
              <li key={itemKey(item)} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <Badge variant={LEVEL_BADGE[item.level]}>{item.level}</Badge>
                <span className="min-w-0 flex-1">
                  {item.code !== undefined && <span className="text-text-muted mr-2">{item.code}</span>}
                  {item.message}
                </span>
                {item.pluginId !== undefined && onOpen && (
                  <Button variant="link" size="sm" onClick={() => onOpen(item.pluginId ?? '')}>
                    {`Open ${item.pluginId}`}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
