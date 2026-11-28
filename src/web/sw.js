/**
 * A service worker that exists so the app can be installed, and does nothing else.
 *
 * Chrome on Android will not offer "Install" without one: its criteria include "the page has a
 * service worker with a `fetch` handler". A manifest and icons are enough for iOS and for
 * desktop, which is why this went unnoticed -- the page installed everywhere except the one
 * platform it was most wanted on, and said only "This app cannot be installed".
 *
 * **It caches nothing, deliberately.** An installed pane is the same conversation as Chat, so it
 * is worth nothing offline: no history to page, no message to submit, no model to answer. A cache
 * would therefore buy an empty shell, while adding the one part of this front end that can go
 * stale behind a version check the page already performs (`api/environment` -> `pageVersion`,
 * which reloads the page when the server has moved).
 *
 * The `fetch` listener takes no action: a request the worker does not answer is left to the
 * network, exactly as it would be without a worker at all. It is here to satisfy the check, and
 * the comment says so rather than implying an offline story that does not exist.
 *
 * If offline support is ever wanted, this is the file to grow -- and the thing to be careful
 * about is that version check, which is the reason there is nothing to cache today.
 */

self.addEventListener("install", () => {
  // Take over as soon as possible: there is no cache to populate, so there is nothing to wait
  // for, and delaying would leave the first install offering a shortcut where an app is wanted.
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  // Claim open pages too, so a tab that was already loaded becomes installable without a reload.
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", () => {
  // Intentionally empty: not answering means no interception, and the network answers.
});
