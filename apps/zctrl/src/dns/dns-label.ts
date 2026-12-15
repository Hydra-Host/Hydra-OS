export function toDnsLabel(hostname: string): string {
  if (!hostname) return '';
  const dot = hostname.indexOf('.');
  const leftmost = dot === -1 ? hostname : hostname.slice(0, dot);
  return leftmost.toLowerCase().replace(/_/g, '-');
}
