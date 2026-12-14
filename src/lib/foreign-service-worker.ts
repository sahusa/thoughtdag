// Dev server only. localhost:5173 is every Vite project's default address, and
// a service worker another project registered there stays installed for the
// origin: it then answers this app's requests too, and one written to deny
// other hosts makes every call to the proxy end in "Failed to fetch".
// ThoughtDAG registers no service worker, so any found here is a leftover.
// Only the registration goes; IndexedDB (the canvases) and caches stay.
export async function removeForeignServiceWorkers(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const found = await navigator.serviceWorker.getRegistrations();
  if (!found.length) return;
  const removed = await Promise.all(found.map((r) => r.unregister()));
  console.warn(`[thoughtdag] removed ${removed.filter(Boolean).length} service worker(s) left on ${location.origin} by another project`);
  // A page already under its control stays so until it loads again. Reload
  // only when every removal worked, so a refusal can never loop.
  if (navigator.serviceWorker.controller && removed.every(Boolean)) location.reload();
}
