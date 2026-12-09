// Runs before the first render: marks the Google Play build (phones, tablets
// and Chromebooks) so its layout is in place from the first frame, and sets
// the saved theme so the page never flashes the other one.
(function () {
  var d = document.documentElement;
  if (/Android/i.test(navigator.userAgent)) {
    d.classList.add("android");
    try {
      var t = localStorage.getItem("notestash.theme");
      if (t === "light" || t === "dark") d.setAttribute("data-theme", t);
    } catch (e) {}
    var v = document.querySelector('meta[name="viewport"]');
    if (v) v.setAttribute("content", "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no");
  }
})();
