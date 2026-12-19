// The App Store name. App Store Connect refused "NoteStash" (another developer
// holds it), so the Mac, iPhone and iPad builds are called Notecrate; Windows
// and Android keep NoteStash. public/platform.js sets the "ios" class before
// this runs.
const apple =
  /Macintosh|Mac OS X/.test(navigator.userAgent) ||
  document.documentElement.classList.contains("ios");
export const APP_NAME = apple ? "Notecrate" : "NoteStash";
// The support pages for that name (support.eeriegoesd.com/<slug>/).
export const SUPPORT_SLUG = apple ? "notecrate" : "notestash";
