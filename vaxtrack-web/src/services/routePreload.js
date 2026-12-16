import { createElement, lazy, useState } from "react";

// Each page is its own file, fetched on first visit. Once a role's shell is up,
// its other pages are fetched quietly in the background, so a sidebar click
// doesn't have to wait for the network.

const START_DELAY_MS = 1500;
const loadersByRole = new Map();

/**
 * A code-split page of a role, like lazy(), that also joins the role's preload
 * list. A page already fetched renders at once: lazy() would still suspend the
 * first time, and React then keeps the loading sign up for at least 300 ms.
 */
export function rolePage(role, load) {
  let Loaded = null;
  const fetchPage = async () => {
    const module = await load();
    Loaded = module.default;
    return module;
  };
  const LazyPage = lazy(fetchPage);

  if (!loadersByRole.has(role)) loadersByRole.set(role, []);
  loadersByRole.get(role).push(fetchPage);

  return function RolePage(props) {
    // Chosen once per visit: swapping later would remount the page and lose
    // what the user had typed.
    const [Page] = useState(() => Loaded ?? LazyPage);
    return createElement(Page, props);
  };
}

/**
 * Fetch the role's pages one at a time, so they never compete with the page in
 * use. Skipped when the browser asks to save data. A failed fetch is ignored:
 * opening that page asks for it again. Returns a function that stops it.
 */
export function preloadRolePages(role, { delayMs = START_DELAY_MS, connection = globalThis.navigator?.connection } = {}) {
  if (connection?.saveData) return () => {};
  let stopped = false;
  const timer = setTimeout(async () => {
    for (const load of loadersByRole.get(role) ?? []) {
      if (stopped) return;
      try {
        await load();
      } catch {
        // The page's own visit retries and reports.
      }
    }
  }, delayMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
