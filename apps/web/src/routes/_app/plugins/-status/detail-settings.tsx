import { SummaryRow } from '@repo/ui/components/detail-section';

export function DetailSettings({
  settings,
  ignored,
}: {
  settings: { key: string; source: string }[];
  ignored: string[];
}) {
  if (settings.length === 0 && ignored.length === 0)
    return <p className="text-text-muted py-1.5 text-sm">No settings.</p>;

  return (
    <div>
      {settings.map(({ key, source }) => (
        <SummaryRow key={key} label={key}>
          {source}
        </SummaryRow>
      ))}
      {ignored.length > 0 && <SummaryRow label="Not read by the plugin">{ignored.join(', ')}</SummaryRow>}
    </div>
  );
}
