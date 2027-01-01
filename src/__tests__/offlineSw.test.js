/**
 * offlineSw.test.js — offline PWA service worker generation and safe
 * user-confirmed update flow.
 */
import { describe, it, expect, vi } from 'vitest';
import { buildServiceWorkerSource, STATIC_SHELL } from '../build/offlineSwPlugin.js';
import { registerOfflineSw } from '../utils/offlineSw.js';

function makeEventTarget() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, []);
      map.get(type).push(fn);
    },
    emit(type, event) {
      for (const fn of map.get(type) || []) fn(event);
    },
  };
}

describe('buildServiceWorkerSource', () => {
  it('emits syntactically valid JS with filtered precache and safe update/caching rules', () => {
    const src = buildServiceWorkerSource(
      [...STATIC_SHELL, '/assets/index-abc123.js', '/assets/index-abc123.css', '/assets/index-abc123.js', '/sw.js', '/assets/index-abc123.js.map'],
      'deadbeef',
    );

    // Must parse cleanly as JavaScript
    expect(() => new Function(src)).not.toThrow();

    // Cache version
    expect(src).toContain("const CACHE_NAME = CACHE_PREFIX + \"deadbeef\";");

    // Precache includes shell and hashed assets, excludes sw.js and .map, deduplicates
    expect(src).toContain('"/index.html"');
    expect(src).toContain('"/manifest.webmanifest"');
    expect(src).toContain('"/assets/index-abc123.js"');
    expect(src).toContain('"/assets/index-abc123.css"');
    expect(src.match(/"\/assets\/index-abc123\.js"/g)).toHaveLength(1);
    const precacheBlock = src.slice(src.indexOf('const PRECACHE ='), src.indexOf('];') + 2);
    expect(precacheBlock).not.toContain('/sw.js');
    expect(precacheBlock).not.toContain('.map');

    // Same-origin guard, HTTP(S) protocol guard, basic response check, network-first navigation, cache-first /assets/, explicit SKIP_WAITING
    expect(src).toContain("url.protocol !== 'http:' && url.protocol !== 'https:'");
    expect(src).toContain('url.origin !== self.location.origin');
    expect(src.match(/res\.type === 'basic'/g)).toHaveLength(3);
    expect(src).toContain("req.mode === 'navigate'");
    expect(src).toContain("caches.match('/index.html')");
    expect(src).toContain("url.pathname.startsWith('/assets/')");
    expect(src).toContain("event.data.type === 'SKIP_WAITING'");
    expect(src).toContain('self.skipWaiting()');
    // Does not auto-skipWaiting during install
    const installBlock = src.slice(src.indexOf("addEventListener('install'"), src.indexOf("addEventListener('message'"));
    expect(installBlock).not.toContain('skipWaiting');
  });
});

describe('registerOfflineSw', () => {
  it('does not register outside production', () => {
    const swContainer = { register: vi.fn(), addEventListener: vi.fn(), controller: {} };
    const result = registerOfflineSw({ isProd: false, swContainer, onUpdate: vi.fn(), onReload: vi.fn() });
    expect(result).toBeNull();
    expect(swContainer.register).not.toHaveBeenCalled();
  });

  it('does not fire onUpdate on initial install when controller is null', async () => {
    const regTarget = makeEventTarget();
    const installing = Object.assign(makeEventTarget(), { state: 'installing', postMessage: vi.fn() });
    const reg = { ...regTarget, waiting: null, installing };
    const swContainer = { ...makeEventTarget(), controller: null, register: vi.fn().mockResolvedValue(reg) };
    const onUpdate = vi.fn();
    const onReload = vi.fn();

    await registerOfflineSw({ isProd: true, swContainer, onUpdate, onReload });
    expect(swContainer.register).toHaveBeenCalledWith('/sw.js');

    regTarget.emit('updatefound');
    installing.state = 'installed';
    installing.emit('statechange');

    expect(onUpdate).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();
  });

  it('notifies on updatefound → installed with active controller and reloads only after user confirms', async () => {
    const regTarget = makeEventTarget();
    const swTarget = makeEventTarget();
    const installing = Object.assign(makeEventTarget(), { state: 'installing', postMessage: vi.fn() });
    const reg = { ...regTarget, waiting: null, installing };
    const swContainer = { ...swTarget, controller: { state: 'activated' }, register: vi.fn().mockResolvedValue(reg) };
    let triggerUpdate = null;
    const onUpdate = vi.fn((fn) => { triggerUpdate = fn; });
    const onReload = vi.fn();

    await registerOfflineSw({ isProd: true, swContainer, onUpdate, onReload });

    // Unrelated controllerchange before user confirmation must not reload
    swTarget.emit('controllerchange');
    expect(onReload).not.toHaveBeenCalled();

    regTarget.emit('updatefound');
    installing.state = 'installed';
    installing.emit('statechange');

    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(installing.postMessage).not.toHaveBeenCalled();

    triggerUpdate();
    expect(installing.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });

    swTarget.emit('controllerchange');
    expect(onReload).toHaveBeenCalledTimes(1);
    // Repeated controllerchange only reloads once
    swTarget.emit('controllerchange');
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('notifies immediately when reg.waiting already exists with an active controller', async () => {
    const swTarget = makeEventTarget();
    const waiting = { postMessage: vi.fn() };
    const reg = { ...makeEventTarget(), waiting, installing: null };
    const swContainer = { ...swTarget, controller: { state: 'activated' }, register: vi.fn().mockResolvedValue(reg) };
    let triggerUpdate = null;
    const onUpdate = vi.fn((fn) => { triggerUpdate = fn; });
    const onReload = vi.fn();

    await registerOfflineSw({ isProd: true, swContainer, onUpdate, onReload });

    expect(onUpdate).toHaveBeenCalledTimes(1);
    triggerUpdate();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    swTarget.emit('controllerchange');
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});
