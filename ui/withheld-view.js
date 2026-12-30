// What the popup's detail view shows when the provider answered but served no usage numbers
// (Claude Free since 2026-08-22, #1391 / #4757): the empty chart goes away and the ChatGPT/Gemini
// access banner moves under the gauge, introduced by one sentence saying why it is the next step.
//
// The banner is MOVED, not copied: popup.js checkProviderPermissions stays its only writer, so the
// grant, "I don't use it" and GA paths are the same ones as in its usual place.
//
// Two limits (Codex R1): the banner moves only while NOTHING else is collected — with another service
// already on screen it is an ordinary ask, not the way out of an empty popup — and the chart goes only
// when it has nothing to draw, so an account that went Pro → Free keeps its past trend.
//
// `withheld` is always usageWithheldForDisplay()'s answer for the org on screen — never a plan check.
export function applyWithheldView(withheld, { orgs = [], history = [] } = {}) {
  const chartEmpty = !history.some((p) => p.h5 != null || p.d7 != null);
  document.body.classList.toggle('ct-withheld-no-chart', !!withheld && chartEmpty);
  const askHere = !!withheld && !orgs.some((o) => (o.provider || 'claude') !== 'claude');
  const box = document.getElementById('withheld-next');
  const banner = document.getElementById('perm-banner');
  const home = document.getElementById('prov-err-banner'); // the banner's usual next sibling
  if (!box || !banner || !home) return;
  if (askHere) {
    if (banner.parentNode !== box) box.appendChild(banner);
  } else if (banner.parentNode === box) {
    home.parentNode.insertBefore(banner, home);
  }
}
