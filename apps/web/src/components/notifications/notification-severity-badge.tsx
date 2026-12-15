import type { NotificationAlertSeverity } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';

export function NotificationSeverityBadge({ severity }: { severity: NotificationAlertSeverity | null | undefined }) {
  if (!severity) return null;
  switch (severity) {
    case 'error':
      return (
        <Badge variant="destructive" size="sm" className="relative -top-px align-middle leading-4 whitespace-nowrap">
          Error
        </Badge>
      );
    case 'warning':
      return (
        <Badge variant="warning" size="sm" className="relative -top-px align-middle leading-4 whitespace-nowrap">
          Warning
        </Badge>
      );
    default: {
      const _exhaustive: never = severity;
      return _exhaustive;
    }
  }
}
