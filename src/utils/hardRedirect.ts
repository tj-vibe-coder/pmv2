/**
 * Leave for the login screen with a full page load.
 *
 * A normal in-app navigation keeps everything already loaded in this tab's
 * memory — projects, quotations, clients, the whiteboard and any other cached
 * list — so the next person to sign in on the same tab would see the previous
 * person's data. Loading the page again throws all of it away. `replace` keeps
 * the signed-out page out of the back-button history.
 *
 * Call this only after the saved session has been cleared from storage, or
 * the fresh page would sign the same person straight back in.
 */
export function hardRedirectToLogin(): void {
  try {
    window.location.replace('/login');
  } catch {
    /* navigation blocked: the login screen still shows through the router */
  }
}
