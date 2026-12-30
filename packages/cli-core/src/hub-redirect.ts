const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

export interface HubRequest<TBody> {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: TBody;
}

interface HubAnswer {
  readonly status: number;
  readonly headers: Headers;
}

export class HubRedirectError extends Error {
  override readonly name = 'HubRedirectError';
}

function omitHeaders(headers: Record<string, string>, drop: (name: string) => boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !drop(name.toLowerCase())));
}

function staysOnHub(from: URL, to: URL): boolean {
  if (from.origin === to.origin) return true;
  const defaultPorts = from.port === '' && to.port === '';
  return defaultPorts && from.hostname === to.hostname && from.protocol === 'http:' && to.protocol === 'https:';
}

// Names the scheme, host and port only: a path or query of the target can hold a token.
function addressOf(url: URL): string {
  return url.origin === 'null' ? url.protocol : url.origin;
}

function nextRequest<TBody>(request: HubRequest<TBody>, answer: HubAnswer, hub: string): HubRequest<TBody> | null {
  const location = answer.headers.get('location');
  if (!REDIRECT_STATUSES.has(answer.status) || location === null) return null;
  const from = new URL(request.url);
  const to = new URL(location, from);
  if (!staysOnHub(from, to)) {
    throw new HubRedirectError(
      `The hub at ${hub}, or something in front of it, redirected to another address (${addressOf(to)}); the request was not sent there`,
    );
  }
  const method = request.method.toUpperCase();
  const becomesGet =
    (answer.status === 303 && method !== 'GET' && method !== 'HEAD') ||
    ((answer.status === 301 || answer.status === 302) && method === 'POST');
  if (!becomesGet) return { ...request, url: to.href };
  return { url: to.href, method: 'GET', headers: omitHeaders(request.headers, (name) => name.startsWith('content-')) };
}

export async function followHubRedirects<TBody, TAnswer extends HubAnswer>(
  request: HubRequest<TBody>,
  send: (request: HubRequest<TBody>) => Promise<TAnswer>,
): Promise<TAnswer> {
  const hub = new URL(request.url).origin;
  let current = request;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const answer = await send(current);
    const next = nextRequest(current, answer, hub);
    if (next === null) return answer;
    current = next;
  }
  throw new HubRedirectError(`Too many redirects from ${hub}`);
}

export function hubFetch(request: HubRequest<string>): Promise<Response> {
  return followHubRedirects(request, ({ url, method, headers, body }) =>
    fetch(url, { method, headers, body, redirect: 'manual' }),
  );
}

interface FetcherArgs {
  readonly path: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
  readonly fetchOptions?: { readonly redirect?: RequestInit['redirect'] };
}

export function withHubRedirects<TArgs extends FetcherArgs, TAnswer extends HubAnswer>(
  fetcher: (args: TArgs) => Promise<TAnswer>,
): (args: TArgs) => Promise<TAnswer> {
  return (args) => {
    const mode = args.fetchOptions?.redirect ?? 'follow';
    if (mode !== 'follow') return fetcher(args);
    return followHubRedirects<TArgs['body'], TAnswer>(
      { url: args.path, method: args.method, headers: args.headers, body: args.body },
      ({ url, method, headers, body }) =>
        fetcher({
          ...args,
          path: url,
          method,
          headers,
          body,
          fetchOptions: { ...args.fetchOptions, redirect: 'manual' },
        }),
    );
  };
}
