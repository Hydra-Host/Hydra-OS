export type TeeBeliefColumns = {
  teeEnabled?: boolean | null;
  teeEnabledObservedAt?: Date | null;
};

export type TeeBelief =
  | { readonly source: 'observed'; readonly enabled: boolean; readonly observedAt: Date }
  | { readonly source: 'legacy'; readonly enabled: boolean; readonly observedAt: null };

// without an observedAt no live readback set teeEnabled, so the value is display-only, never evidence
export function resolveTeeBelief(server: TeeBeliefColumns | null | undefined): TeeBelief {
  const enabled = server?.teeEnabled ?? false;
  const observedAt = server?.teeEnabledObservedAt ?? null;
  return observedAt ? { source: 'observed', enabled, observedAt } : { source: 'legacy', enabled, observedAt: null };
}
