// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const resolve = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFileSync(resolve(path), 'utf8');
const SIBLING_SPAS = ['../../admin-web'].filter((root) => existsSync(resolve(root)));
const GUARD_SOURCE = read('../public/boot-guard.js');
const ENTRY_SRC = `${window.location.origin}/assets/index-abc123.js`;

interface GuardedPage {
  fetch: Mock;
  reload: Mock;
  close: () => void;
}

type Listener = [string, EventListenerOrEventListenerObject, boolean];

// jsdom's location.reload cannot be stubbed, so the guard runs against a window whose location and fetch
// are spies while its events, document and storage are jsdom's. Each call is one page load in the same tab.
function loadPage({
  fetch = vi.fn().mockResolvedValue(undefined),
  sessionStorage = window.sessionStorage,
}: { fetch?: Mock; sessionStorage?: Pick<Storage, 'getItem' | 'setItem'> } = {}): GuardedPage {
  const listeners: Listener[] = [];
  const reload = vi.fn();
  const page = {
    document,
    sessionStorage,
    fetch,
    location: { href: window.location.href, origin: window.location.origin, reload },
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject, capture: boolean) => {
      listeners.push([type, listener, capture]);
      window.addEventListener(type, listener, capture);
    },
  };
  new Function('window', GUARD_SOURCE)(page);
  return {
    fetch,
    reload,
    close: () => listeners.forEach(([type, listener, capture]) => window.removeEventListener(type, listener, capture)),
  };
}

function failToLoad(tag: 'script' | 'img', attributes: Record<string, string>) {
  const el = document.createElement(tag);
  Object.entries(attributes).forEach(([name, value]) => el.setAttribute(name, value));
  document.head.appendChild(el);
  el.dispatchEvent(new Event('error'));
}

const failEntry = () => failToLoad('script', { type: 'module', crossorigin: '', src: '/assets/index-abc123.js' });
// Dispatched the way Vite's preload helper does when a lazy chunk fails.
const failChunk = () => {
  const event = new Event('vite:preloadError', { cancelable: true });
  window.dispatchEvent(event);
  return event;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const root = () => document.getElementById('root');

describe('boot-guard.js', () => {
  let pages: GuardedPage[] = [];
  const open = (options?: Parameters<typeof loadPage>[0]) => {
    const page = loadPage(options);
    pages.push(page);
    return page;
  };

  beforeEach(() => {
    sessionStorage.clear();
    document.head.innerHTML = '';
    document.body.innerHTML = '<div id="root"></div>';
  });

  afterEach(() => {
    pages.forEach((page) => page.close());
    pages = [];
  });

  it('does nothing on a normal load', async () => {
    const page = open();

    window.dispatchEvent(new Event('DOMContentLoaded'));
    window.dispatchEvent(new Event('load'));
    await settle();

    expect(page.fetch).not.toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
    expect(root()?.innerHTML).toBe('');
  });

  it('refetches a failed entry past the cache, then reloads once', async () => {
    const page = open();

    failEntry();
    failEntry();
    await settle();

    expect(page.fetch).toHaveBeenCalledTimes(1);
    expect(page.fetch).toHaveBeenCalledWith(ENTRY_SRC, { cache: 'reload' });
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(page.fetch.mock.invocationCallOrder[0]).toBeLessThan(page.reload.mock.invocationCallOrder[0]);
    expect(root()?.innerHTML).toBe('');
  });

  it('does not loop: a second failure in the tab shows the reload prompt instead', async () => {
    const first = open();
    failEntry();
    await settle();
    first.close();

    const reloaded = open();
    failEntry();
    await settle();

    expect(reloaded.fetch).not.toHaveBeenCalled();
    expect(reloaded.reload).not.toHaveBeenCalled();
    expect(root()?.querySelector('[role="alert"]')?.textContent).toContain('A new version is available.');

    root()?.querySelector('button')?.click();
    await settle();

    expect(reloaded.fetch).toHaveBeenCalledWith(ENTRY_SRC, { cache: 'reload' });
    expect(reloaded.reload).toHaveBeenCalledTimes(1);
  });

  it('shows the reload prompt when the refetch fails', async () => {
    const page = open({ fetch: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) });

    failEntry();
    await settle();

    expect(page.reload).not.toHaveBeenCalled();
    const button = root()?.querySelector('button');
    expect(button?.textContent).toBe('Reload');
    expect(root()?.textContent).toContain('A new version is available.');
  });

  it('shows the reload prompt when session storage is unavailable, since it cannot guard a loop', async () => {
    const blocked = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    const page = open({ sessionStorage: { getItem: blocked, setItem: blocked } });

    failEntry();
    await settle();

    expect(page.fetch).not.toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
    expect(root()?.textContent).toContain('A new version is available.');
  });

  it.each([
    ['a classic script', () => failToLoad('script', { src: '/assets/legacy-abc123.js' })],
    [
      'a cross-origin module',
      () => failToLoad('script', { type: 'module', src: 'https://cdn.example.test/assets/x.js' }),
    ],
    ['a module outside /assets/', () => failToLoad('script', { type: 'module', src: '/src/main.tsx' })],
    ['an image under /assets/', () => failToLoad('img', { src: '/assets/logo-abc123.png' })],
    ['a runtime error', () => window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }))],
  ])('ignores %s', async (_label, fail) => {
    const page = open();

    fail();
    await settle();

    expect(page.fetch).not.toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
    expect(root()?.innerHTML).toBe('');
  });

  it('reloads on the first lazy chunk failure and lets the error reach the route', async () => {
    const page = open();

    const event = failChunk();
    await settle();

    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
    expect(page.fetch).not.toHaveBeenCalled();
    expect(root()?.innerHTML).toBe('');
  });

  it('does not loop on chunk failures: later ones in the tab, before or after the reload, leave the page alone', async () => {
    const first = open();
    failChunk();
    failChunk();
    first.close();

    const reloaded = open();
    const event = failChunk();
    await settle();

    expect(first.reload).toHaveBeenCalledTimes(1);
    expect(reloaded.reload).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(root()?.innerHTML).toBe('');
  });

  it('never reloads for a chunk failure when session storage is unavailable', async () => {
    const blocked = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    const page = open({ sessionStorage: { getItem: blocked, setItem: blocked } });

    failChunk();
    await settle();

    expect(page.reload).not.toHaveBeenCalled();
  });

  it('a boot reload leaves the chunk reload for the tab', async () => {
    const first = open();
    failEntry();
    await settle();
    first.close();

    const reloaded = open();
    failChunk();
    await settle();

    expect(first.reload).toHaveBeenCalledTimes(1);
    expect(reloaded.reload).toHaveBeenCalledTimes(1);
  });

  it('a chunk reload leaves the boot reload for the tab', async () => {
    const first = open();
    failChunk();
    first.close();

    const reloaded = open();
    failEntry();
    await settle();

    expect(first.reload).toHaveBeenCalledTimes(1);
    expect(reloaded.fetch).toHaveBeenCalledWith(ENTRY_SRC, { cache: 'reload' });
    expect(reloaded.reload).toHaveBeenCalledTimes(1);
  });
});

describe('boot-guard wiring', () => {
  it.each(SIBLING_SPAS)('%s ships the same guard', (root) => {
    expect(read(`${root}/public/boot-guard.js`)).toBe(GUARD_SOURCE);
  });

  it.each(['..', ...SIBLING_SPAS])('%s/index.html loads it as a classic script before the entry', (root) => {
    const html = read(`${root}/index.html`);
    const scripts = [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('script')];
    const guard = scripts.findIndex((script) => script.getAttribute('src') === '/boot-guard.js');
    const entry = scripts.findIndex((script) => script.type === 'module');

    expect(guard).toBeGreaterThanOrEqual(0);
    expect(scripts[guard].type).toBe('');
    expect(scripts[guard].parentElement?.tagName).toBe('HEAD');
    expect(guard).toBeLessThan(entry);
  });
});
