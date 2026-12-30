import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import * as React from 'react';

import { cn } from './utils';

interface TooltipA11yContextValue {
  tooltipId: string;
  open: boolean;
}

const TooltipA11yContext = React.createContext<TooltipA11yContextValue | null>(null);

/** Base UI Tooltip.Provider; `delayDuration` is a Radix-style alias for `delay`. */
const TooltipProvider = ({
  children,
  delay,
  delayDuration,
}: {
  children: React.ReactNode;
  delay?: number;
  delayDuration?: number;
}) => {
  return <BaseTooltip.Provider delay={delay ?? delayDuration}>{children}</BaseTooltip.Provider>;
};

const Tooltip = ({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof BaseTooltip.Root>) => {
  const tooltipId = React.useId();
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const open = controlledOpen ?? uncontrolledOpen;

  const handleOpenChange: typeof onOpenChange = (nextOpen, eventDetails) => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(nextOpen);
    }
    onOpenChange?.(nextOpen, eventDetails);
  };

  const a11yValue = React.useMemo(() => ({ tooltipId, open }), [tooltipId, open]);

  return (
    <TooltipA11yContext.Provider value={a11yValue}>
      <BaseTooltip.Root open={controlledOpen} defaultOpen={defaultOpen} onOpenChange={handleOpenChange} {...props} />
    </TooltipA11yContext.Provider>
  );
};

interface TooltipTriggerProps extends Omit<React.ComponentPropsWithoutRef<typeof BaseTooltip.Trigger>, 'render'> {
  asChild?: boolean;
}

const TooltipTrigger = React.forwardRef<HTMLButtonElement, TooltipTriggerProps>(
  ({ className, asChild, children, 'aria-describedby': ariaDescribedBy, ...props }, ref) => {
    const a11y = React.useContext(TooltipA11yContext);
    const childDescribedBy =
      asChild && React.isValidElement<{ 'aria-describedby'?: string }>(children)
        ? children.props['aria-describedby']
        : undefined;
    const describedByParts = [childDescribedBy, ariaDescribedBy, a11y?.open ? a11y.tooltipId : undefined].filter(
      (part): part is string => Boolean(part),
    );
    const mergedDescribedBy = describedByParts.length > 0 ? [...new Set(describedByParts)].join(' ') : undefined;

    if (asChild && React.isValidElement<{ 'aria-describedby'?: string }>(children)) {
      const renderChild =
        mergedDescribedBy !== undefined
          ? React.cloneElement(children, { 'aria-describedby': mergedDescribedBy })
          : children;
      return (
        <BaseTooltip.Trigger
          ref={ref}
          className={cn('cursor-pointer', className)}
          aria-describedby={mergedDescribedBy}
          render={renderChild}
          {...props}
        />
      );
    }
    return (
      <BaseTooltip.Trigger
        ref={ref}
        className={cn('cursor-pointer', className)}
        aria-describedby={mergedDescribedBy}
        {...props}
      >
        {children}
      </BaseTooltip.Trigger>
    );
  },
);
TooltipTrigger.displayName = 'TooltipTrigger';

const TooltipArrow = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof BaseTooltip.Arrow>>(
  ({ className, ...props }, ref) => (
    <BaseTooltip.Arrow ref={ref} className={cn('fill-bg-secondary', className)} {...props} />
  ),
);
TooltipArrow.displayName = 'TooltipArrow';

interface TooltipContentProps extends React.ComponentPropsWithoutRef<typeof BaseTooltip.Popup> {
  sideOffset?: number;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
}

const TooltipContent = React.forwardRef<HTMLDivElement, TooltipContentProps>(
  ({ className, sideOffset = 4, side = 'top', align = 'center', id, role = 'tooltip', children, ...props }, ref) => {
    const a11y = React.useContext(TooltipA11yContext);
    return (
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner
          sideOffset={sideOffset}
          side={side}
          align={align}
          className="!z-[9999]"
          style={{ zIndex: 9999 }}
        >
          <BaseTooltip.Popup
            ref={ref}
            id={id ?? a11y?.tooltipId}
            role={role}
            className={cn(
              'bg-bg-secondary text-text-primary border-border z-[9999] overflow-hidden rounded-sm border px-3 py-1.5 font-mono text-sm shadow-md',
              'animate-in fade-in-0 zoom-in-95',
              'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
              className,
            )}
            style={{ zIndex: 9999 }}
            {...props}
          >
            {children}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    );
  },
);
TooltipContent.displayName = 'TooltipContent';

export { Tooltip, TooltipArrow, TooltipContent, TooltipProvider, TooltipTrigger };
