// What a second launch of the app does (main.js): the app is one window's
// worth of corkboard, so a Start-menu launch, which carries no URL, brings
// the running window forward instead of opening another one that would
// sit on whatever it showed when it opened (an onboarding page with an
// expired code, say). A launch that names a page of this app's own bridge
// opens it in a window of its own, as it always did; and the day plan's
// app (--one) never opens a second.
//
// → "focus": bring windows[0] forward; "open": a window for url, or the
// home page when url is undefined.
export function secondLaunch({ one, url, sameOrigin, windows }) {
  if (windows < 1) return { do: "open", url: url && sameOrigin(url) ? url : undefined };
  if (one || !url) return { do: "focus" };
  return { do: "open", url: sameOrigin(url) ? url : undefined };
}
