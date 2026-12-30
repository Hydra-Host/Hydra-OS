import { zodResolver } from '@hookform/resolvers/zod';
import { LiveOsSlugSchema, type LiveOsOption, type ZoneLiveOs } from '@repo/api-client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Skeleton } from '@repo/ui/components/skeleton';
import { FormSelect } from '@repo/ui/form/form-select';
import { FormSubmitButton } from '@repo/ui/form/form-submit-button';
import { Disc } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import { isForbiddenError } from '../hooks/api-errors';
import { QueryError } from './query-error';

const liveOsFormSchema = z.object({ liveOs: z.union([z.literal(''), LiveOsSlugSchema]) });
type LiveOsFormData = z.infer<typeof liveOsFormSchema>;

type LiveOsSlug = NonNullable<ZoneLiveOs['liveOs']>;

export interface LiveOsSetting {
  /** The level's own live OS; null falls back. */
  current: LiveOsSlug | null;
  /** Live OS the fallback resolves to. */
  fallback: LiveOsSlug;
  options: LiveOsOption[];
}

interface LiveOsCardProps {
  setting: LiveOsSetting | null;
  isPending: boolean;
  /** The failed read, so a refusal is not shown as a load failure. */
  error?: unknown;
  label: string;
  /** Names the fallback in the empty select, e.g. "Platform default". */
  fallbackLabel: string;
  description: ReactNode;
  fieldDescription?: string;
  canEdit?: boolean;
  onSave: (liveOs: LiveOsSlug | null) => Promise<void>;
}

/** A live OS select for one level (platform or zone); the app supplies the read and the save. */
export function LiveOsCard({
  setting,
  isPending,
  error,
  label,
  fallbackLabel,
  description,
  fieldDescription,
  canEdit = true,
  onSave,
}: LiveOsCardProps) {
  const { control, handleSubmit, reset } = useForm<LiveOsFormData>({
    resolver: zodResolver(liveOsFormSchema),
    defaultValues: { liveOs: '' },
  });

  useEffect(() => {
    if (setting) reset({ liveOs: setting.current ?? '' });
  }, [setting, reset]);

  if (isPending) return <Skeleton className="h-40" />;

  if (isForbiddenError(error)) return <QueryError error={error} resource="the live OS setting" />;

  if (!setting) {
    return (
      <Card>
        <CardContent className="py-8 text-center">
          <p className="text-destructive">Failed to load the live OS setting. Try refreshing the page.</p>
        </CardContent>
      </Card>
    );
  }

  const fallbackName = setting.options.find((option) => option.slug === setting.fallback)?.name ?? setting.fallback;
  const options = setting.options.map((option) => ({ label: option.name, value: option.slug }));

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Disc className="h-5 w-5" />
          Live OS
        </CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={handleSubmit((values) => onSave(values.liveOs === '' ? null : values.liveOs))}
          className="space-y-6"
        >
          <FormSelect
            control={control}
            name="liveOs"
            label={label}
            options={options}
            clearable
            disabled={!canEdit}
            placeholder={`${fallbackLabel} (${fallbackName})`}
            description={fieldDescription}
          />
          {canEdit && (
            <div className="flex justify-end">
              <FormSubmitButton control={control}>Save Live OS</FormSubmitButton>
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

export const ZONE_LIVE_OS_COPY = {
  label: 'Default live OS',
  fallbackLabel: 'Platform default',
  description:
    "The image this zone's servers boot for commissioning, discovery, provisioning, wipes and rescue when they have no live OS of their own. Unknown machines that PXE-boot here use it too.",
  fieldDescription: 'Saving republishes the boot records of the servers that use this default.',
} as const;

export function zoneLiveOsSetting(zone: ZoneLiveOs | undefined): LiveOsSetting | null {
  return zone ? { current: zone.liveOs, fallback: zone.platformDefault, options: zone.options } : null;
}
