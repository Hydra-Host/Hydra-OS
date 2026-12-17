import { isForbiddenError } from '@repo/domain-ui/hooks/api-errors';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { ClickToCopyString } from '@repo/ui/components/click-to-copy-string';
import { SummaryRow } from '@repo/ui/components/detail-section';
import { Skeleton } from '@repo/ui/components/skeleton';
import { formatShortDateTime, unwrapErrorMessage } from '@repo/utils';
import { ShieldCheck } from 'lucide-react';

import { tsr } from '~/lib/api';

export function ZoneEnrollmentCard({ zoneId }: { zoneId: string }) {
  const { data, isPending, error } = tsr.getZoneEnrollment.useQuery({
    queryKey: ['zone', zoneId, 'enrollment'],
    queryData: { params: { zoneId } },
    retry: false,
  });
  const enrollment = data?.status === 200 ? data.body.enrollment : null;

  return (
    <Card>
      <CardHeader className="space-y-1">
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5" />
          Enrollment
        </CardTitle>
        <CardDescription>
          The key this zone&apos;s zone controller enrolled with. Compare the fingerprint with the one the zone
          controller reports.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isPending ? (
          <Skeleton className="h-12 w-full" />
        ) : error ? (
          <p className="text-muted-foreground text-sm">
            {isForbiddenError(error)
              ? 'You do not have permission to view enrollment.'
              : unwrapErrorMessage(error, 'Failed to load enrollment.')}
          </p>
        ) : !enrollment ? (
          <p className="text-sm">Not enrolled</p>
        ) : (
          <div>
            <SummaryRow label="Key fingerprint">
              <ClickToCopyString value={enrollment.zonePubFingerprint} truncate className="font-mono text-xs" />
            </SummaryRow>
            <SummaryRow label="Generation">{enrollment.generation}</SummaryRow>
            <SummaryRow label="Enrolled">{formatShortDateTime(enrollment.enrolledAt)}</SummaryRow>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
