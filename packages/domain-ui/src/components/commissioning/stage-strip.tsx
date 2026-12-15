import { Button } from '@repo/ui/components/button';

import { STAGE_IDS, STAGE_LABELS, type StageId } from './search';

export function StageStrip({
  counts,
  active,
  onToggle,
}: {
  counts: Record<StageId, number>;
  active: StageId | undefined;
  onToggle: (stage: StageId) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {STAGE_IDS.map((stage) => {
        const pressed = active === stage;
        return (
          <Button
            key={stage}
            type="button"
            size="sm"
            variant={pressed ? 'default' : 'outline'}
            aria-pressed={pressed}
            aria-label={`${pressed ? 'Show every device' : `Show only ${STAGE_LABELS[stage].toLowerCase()} devices`}`}
            onClick={() => onToggle(stage)}
            className="h-7 gap-1.5 px-2"
          >
            {STAGE_LABELS[stage]}
            <span className="tabular-nums">{counts[stage]}</span>
          </Button>
        );
      })}
    </div>
  );
}
