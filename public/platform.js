// Runs before the first render: marks the phone and tablet builds so their
// layout is in place from the first frame, and sets the saved theme so the
// page never flashes the other one.
//   android  the Google Play and AppGallery builds (phones, tablets, Chromebooks)
//   ios      the App Store build on iPhone and iPad (an iPad asks for the
//            desktop site, so it reads as a Mac with a touch screen)
//   phone    both of them: the one-column layout in android.css
(function () {
  var d = document.documentElement;
  var ua = navigator.userAgent;
  var android = /Android/i.test(ua);
  var ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (!android && !ios) return;
  d.classList.add(android ? "android" : "ios", "phone");
  try {
    var t = localStorage.getItem("notestash.theme");
    if (t === "light" || t === "dark") d.setAttribute("data-theme", t);
  } catch (e) {}
  var v = document.querySelector('meta[name="viewport"]');
  if (v)
    v.setAttribute(
      "content",
      "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" +
        (ios ? ", viewport-fit=cover" : "")
    );
})();
