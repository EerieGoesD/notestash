import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./android.css";

// The desktop's typefaces. The Google Play build uses the phone's own font
// and asks the internet for nothing.
if (!document.documentElement.classList.contains("android")) {
  const fonts = document.createElement("link");
  fonts.rel = "stylesheet";
  fonts.href =
    "https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap";
  document.head.appendChild(fonts);
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
