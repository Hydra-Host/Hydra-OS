import { CircleAlert, CircleCheck, Info, type LucideIcon, TriangleAlert } from 'lucide-react';
import type { AriaRole, ComponentProps, ReactNode } from 'react';

import { Alert, AlertDescription } from './alert';

type CalloutTone = 'danger' | 'success' | 'info' | 'warning';

const TONES: Record<
  CalloutTone,
  { variant: ComponentProps<typeof Alert>['variant']; Icon: LucideIcon; role?: AriaRole }
> = {
  danger: { variant: 'destructive', Icon: CircleAlert, role: 'alert' },
  success: { variant: 'success', Icon: CircleCheck, role: 'status' },
  warning: { variant: 'warning', Icon: TriangleAlert, role: 'status' },
  info: { variant: 'default', Icon: Info },
};

/** One-line message in a page or form. Danger interrupts screen readers; info stays silent unless given a role. */
export function Callout({
  tone = 'danger',
  icon = true,
  role,
  className,
  children,
}: {
  tone?: CalloutTone;
  icon?: boolean;
  role?: AriaRole;
  className?: string;
  children: ReactNode;
}) {
  const { variant, Icon, role: toneRole } = TONES[tone];
  return (
    // An explicit undefined role replaces Alert's default role="alert", so info stays silent.
    <Alert variant={variant} role={role ?? toneRole} className={className}>
      {icon ? <Icon size={15} /> : null}
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}
