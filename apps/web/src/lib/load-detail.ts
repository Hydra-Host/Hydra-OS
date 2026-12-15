import { isOk } from '@repo/domain-ui/hooks/api-errors';
import type { QueryClient } from '@tanstack/react-query';

type ContractResponse = { status: number; body: unknown };

/** Detail-route loader: primes the cache entry the detail hook reads. A 404 resolves to null, since a
 * loader throw swaps the not-found copy and the delete dialog for the error page; other failures throw. */
export async function loadDetailItem<R extends ContractResponse>(
  queryClient: QueryClient,
  label: string,
  options: { queryKey: readonly unknown[]; queryFn: () => Promise<R> },
): Promise<Extract<R, { status: 200 }>['body'] | null> {
  const response = await queryClient.fetchQuery(options);
  if (isOk(response)) return response.body;
  if (response.status === 404) return null;
  throw new Error(`Failed to load ${label}`);
}
