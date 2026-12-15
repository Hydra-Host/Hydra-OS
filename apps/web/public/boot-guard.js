// Recovers a page whose entry bundle or a lazy chunk fails to load: during a rolling deploy index.html can
// name a hashed /assets/ file the answering build does not have. Every copy of this file stays identical.
(function () {
  // Separate keys, so a boot reload and a chunk reload do not spend each other's one reload.
  const BOOT_RELOAD_KEY = 'brokkr:boot-reload';
  const CHUNK_RELOAD_KEY = 'brokkr:chunk-reload';
  let recovering = false;

  function isEntryScript(el) {
    if (!el || el.tagName !== 'SCRIPT' || el.type !== 'module' || !el.src) return false;
    const url = new URL(el.src, window.location.href);
    return url.origin === window.location.origin && url.pathname.indexOf('/assets/') === 0;
  }

  // The tab reloads on its own once per key; after that the user decides, so a build that never loads
  // cannot loop. Storage that throws cannot hold the guard, so the tab never reloads on its own.
  function claimReload(key) {
    try {
      if (window.sessionStorage.getItem(key)) return false;
      window.sessionStorage.setItem(key, '1');
      return true;
    } catch {
      return false;
    }
  }

  // A cache-bypassing fetch overwrites a cached 404 for the entry before the page asks for it again.
  function refetchAndReload(src) {
    return window.fetch(src, { cache: 'reload' }).then(function () {
      window.location.reload();
    });
  }

  function showReloadPrompt(src) {
    const doc = window.document;
    const root = doc.getElementById('root') || doc.body;
    const box = doc.createElement('div');
    box.setAttribute('role', 'alert');
    box.style.cssText = 'padding:48px 16px;text-align:center;font:16px/1.5 system-ui,sans-serif';
    const message = doc.createElement('p');
    message.textContent = 'A new version is available.';
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = 'Reload';
    button.style.cssText = 'margin-top:12px;padding:8px 16px;font:inherit;cursor:pointer';
    button.addEventListener('click', function () {
      button.disabled = true;
      refetchAndReload(src).catch(function () {
        window.location.reload();
      });
    });
    box.appendChild(message);
    box.appendChild(button);
    root.textContent = '';
    root.appendChild(box);
  }

  // Script load errors do not bubble, so listen in the capture phase.
  window.addEventListener(
    'error',
    function (event) {
      if (recovering || !isEntryScript(event.target)) return;
      recovering = true;
      const src = event.target.src;
      if (!claimReload(BOOT_RELOAD_KEY)) {
        showReloadPrompt(src);
        return;
      }
      refetchAndReload(src).catch(function () {
        showReloadPrompt(src);
      });
    },
    true,
  );

  // Vite's preload helper dispatches this on window when a lazy route or plugin chunk fails to load. No
  // preventDefault, so once the reload is spent the error still reaches the route's error UI.
  window.addEventListener('vite:preloadError', function () {
    if (claimReload(CHUNK_RELOAD_KEY)) window.location.reload();
  });
})();
