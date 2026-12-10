import { lazy, type ComponentType } from 'react';

type Loader = () => Promise<Record<string, unknown>>;

const RELOAD_KEY = 'saadawy.chunkReload';

/**
 * After an update the old file names are gone, so a tab that stayed open asks for a chunk that no longer
 * exists. Reload once to pick up the new build; if it still fails, let the error surface.
 */
function load(loader: Loader) {
  return loader().then(
    (mod) => {
      sessionStorage.removeItem(RELOAD_KEY);
      return mod;
    },
    (err: unknown) => {
      if (!sessionStorage.getItem(RELOAD_KEY)) {
        sessionStorage.setItem(RELOAD_KEY, '1');
        location.reload();
        return new Promise<never>(() => {});
      }
      throw err;
    },
  );
}

/** A lazily loaded named export. Several pages from one file share one chunk. */
export function page<P extends object>(loader: Loader, name: string) {
  return lazy(() => load(loader).then((mod) => ({ default: mod[name] as ComponentType<P> })));
}

let prefetched = false;

/** Warm the most used pages once the browser is idle, so opening them later is instant. */
export function prefetchPages(loaders: Loader[]) {
  if (prefetched) return;
  prefetched = true;
  const run = () => loaders.reduce((p, l) => p.then(() => l().catch(() => undefined)), Promise.resolve<unknown>(undefined));
  if ('requestIdleCallback' in window) window.requestIdleCallback(() => void run(), { timeout: 5000 });
  else setTimeout(() => void run(), 2000);
}
