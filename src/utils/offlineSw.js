/**
 * offlineSw.js — production-only Service Worker registration and update
 * notification bridge for the non-intrusive "Yeni sürüm hazır → Yenile" banner.
 */

const listeners = new Set();
let pendingApply = null;

/** Subscribe to available Service Worker updates. Returns an unsubscribe function. */
export function subscribeSwUpdate(fn) {
  listeners.add(fn);
  if (pendingApply) fn(pendingApply);
  return () => { listeners.delete(fn); };
}

/**
 * Pure, testable registration logic.
 *
 * Only activates in production when a Service Worker container is available.
 * Never triggers `onUpdate` on the initial install (when `controller` is null),
 * and only triggers `onReload` after the user explicitly calls `applyUpdate()`.
 */
export function registerOfflineSw({ isProd, swContainer, onUpdate, onReload } = {}) {
  if (!isProd || !swContainer || typeof swContainer.register !== 'function') {
    return null;
  }

  let pendingTrigger = false;
  let reloading = false;

  if (typeof swContainer.addEventListener === 'function') {
    swContainer.addEventListener('controllerchange', () => {
      if (!pendingTrigger || reloading) return;
      reloading = true;
      if (typeof onReload === 'function') onReload();
    });
  }

  const notify = (worker) => {
    if (!worker || typeof worker.postMessage !== 'function') return;
    const applyUpdate = () => {
      pendingTrigger = true;
      worker.postMessage({ type: 'SKIP_WAITING' });
    };
    if (typeof onUpdate === 'function') onUpdate(applyUpdate);
  };

  return Promise.resolve(swContainer.register('/sw.js'))
    .then((reg) => {
      if (!reg) return null;
      if (reg.waiting && swContainer.controller) {
        notify(reg.waiting);
      }
      if (typeof reg.addEventListener === 'function') {
        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing || typeof installing.addEventListener !== 'function') return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && swContainer.controller) {
              notify(installing);
            }
          });
        });
      }
      return reg;
    })
    .catch(() => null);
}

/** Register `/sw.js` in production browser builds after the page loads. */
export function initOfflineSw() {
  if (!import.meta.env.PROD) return;
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return;
  if (!('serviceWorker' in navigator)) return;

  const start = () => {
    registerOfflineSw({
      isProd: true,
      swContainer: navigator.serviceWorker,
      onUpdate: (apply) => {
        pendingApply = apply;
        listeners.forEach((fn) => fn(apply));
      },
      onReload: () => {
        window.location.reload();
      },
    });
  };

  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}
