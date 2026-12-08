/**
 * Android browsers open an app far more reliably from an intent:// link than from the bare app link, and it carries
 * its own "app not installed" page. null → use the app link as it is: not Android, not an app link, no Play Store
 * package to name, or an in-app WebView ("; wv)"), which doesn't understand intent://.
 */
export function androidIntent(url: string, fallback: string, userAgent: string): string | null {
  const link = /^([a-z][a-z0-9+.-]*):\/\/([^#]+)$/i.exec(url);
  const pkg = /[?&]id=([\w.]+)/.exec(fallback)?.[1];
  if (!link || /^https?$/i.test(link[1]) || !pkg || !/Android/i.test(userAgent) || /; wv\)/.test(userAgent)) return null;
  return `intent://${link[2]}#Intent;scheme=${link[1]};package=${pkg};S.browser_fallback_url=${encodeURIComponent(fallback)};end`;
}
