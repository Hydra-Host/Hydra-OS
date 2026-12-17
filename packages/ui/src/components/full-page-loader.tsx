import { LoaderCircle } from 'lucide-react';

import { cn } from './utils';

export function FullPageLoader({ label, className }: { label: string; className?: string }) {
  return (
    <div
      role="status"
      className={cn(
        'bg-background text-text-muted flex min-h-svh items-center justify-center gap-3 font-mono text-sm',
        className,
      )}
    >
      <LoaderCircle className="animate-spin" size={24} aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
