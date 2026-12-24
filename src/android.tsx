// The Google Play build: what only the phone layout needs. The 15-day free
// trial and the one-time unlock (src-tauri/src/licensing_android.rs,
// app_related/android/google_app_billing_models.txt), the full-screen purchase
// pages, and the icons the phone screens share. The desktop never shows any of
// it: everything here is used only when IS_ANDROID is true.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { onBackButtonPress } from "@tauri-apps/api/app";
import appIcon from "../src-tauri/icons/128x128@2x.png";

// Set by public/platform.js before the first render (phones, tablets and
// Chromebooks running the Play build).
export const IS_ANDROID = document.documentElement.classList.contains("android");
// The App Store build on iPhone and iPad.
export const IS_IOS = document.documentElement.classList.contains("ios");
// Either of them: the one-column layout (android.css, under html.phone).
export const IS_PHONE = IS_ANDROID || IS_IOS;

// ── The phone's Back button ──
// Whatever opened last closes first. The listener is registered only while
// something is open: with nothing open, Back leaves the app as Android means it
// to (android_user-experience.txt, BACK).
const backStack: { run: () => void }[] = [];
let backListener: ReturnType<typeof onBackButtonPress> | null = null;
let backTimer: number | undefined;
// One thing handing over to the next (a sheet closing as its question opens)
// empties the stack for a moment. The listener is kept through that moment:
// taken away and put back, a Back press landing in between is Android's own
// and closes the app (android_ui.txt, THE BACK GESTURE).
function syncBack() {
  if (!isTauri()) return;
  if (backStack.length > 0) {
    window.clearTimeout(backTimer);
    backTimer = undefined;
    if (!backListener) {
      backListener = onBackButtonPress(() => backStack[backStack.length - 1]?.run());
    }
  } else if (backListener && backTimer === undefined) {
    backTimer = window.setTimeout(() => {
      backTimer = undefined;
      if (backStack.length > 0 || !backListener) return;
      const l = backListener;
      backListener = null;
      void l.then((x) => x.unregister()).catch(() => {});
    }, 300);
  }
}
export function useBack(open: boolean, close: () => void) {
  const run = useRef(close);
  run.current = close;
  useEffect(() => {
    if (!IS_ANDROID || !open) return;
    const entry = { run: () => run.current() };
    backStack.push(entry);
    syncBack();
    return () => {
      const i = backStack.indexOf(entry);
      if (i >= 0) backStack.splice(i, 1);
      syncBack();
    };
  }, [open]);
}

// The AppGallery build: the Huawei plugin sets this before the page runs
// (licensing_android.rs, mod huawei). Its trial is 7 days and its store is
// AppGallery; everything else is the same as the Google Play build.
export const IS_HUAWEI =
  IS_ANDROID && (window as unknown as { __NS_STORE__?: string }).__NS_STORE__ === "huawei";
// The Amazon Appstore build (Fire tablets), also 7 days.
export const IS_AMAZON =
  IS_ANDROID && (window as unknown as { __NS_STORE__?: string }).__NS_STORE__ === "amazon";
// AppGallery asks for a way to reach the developer inside an app that sells
// anything (Settings > Support > Contact Support).
export const SUPPORT_EMAIL = "eeriegoesd@gmail.com";
export const PRIVACY_URL = "https://eeriegoesd.com/privacy-policy/notestash/";
export const TERMS_URL = "https://eeriegoesd.com/terms/notestash/";

const APP_NAME = "NoteStash";
// MUST match TRIAL_MS in src-tauri/src/licensing_android.rs.
const TRIAL_DAYS = IS_HUAWEI || IS_AMAZON ? 7 : 15;
const DAY_MS = 86400000;
const STORE_NAME = IS_HUAWEI ? "AppGallery" : IS_AMAZON ? "the Amazon Appstore" : "Google Play";
// The same string is defined in licensing_android.rs; keep the two identical.
const STORE_UNREACHABLE = `Can't connect to ${STORE_NAME}. Check your internet connection and try again.`;
const CANCEL_NOTE = "Purchase canceled.";
const PENDING_NOTE = `Your purchase is waiting for ${STORE_NAME}.`;
const WHAT_STOPS = "adding and editing notes";
const BENEFITS = [
  "Boards and columns you drag around",
  "Search every note on every board",
  "Images, PDFs and colored labels",
  "The same boards on all your devices",
];
// The dev preview of the purchase screens: "start", "trial", "expired",
// "owned" or "setup", with ":noprice" for no price. Development builds only.
const DEV_KEY = "notestash_dev_license";

interface StoreStatus {
  owned: boolean;
  pending: boolean;
  trialStartMs: number;
  nowMs: number;
  storeReady: boolean;
  setup: boolean;
}

interface Lic {
  // The Play build, running as an app.
  store: boolean;
  // False until the first answer, so the start screen never flashes for
  // someone who has bought.
  known: boolean;
  ready: boolean;
  setup: boolean;
  owned: boolean;
  pending: boolean;
  trialStartMs: number;
  // The Worker's clock minus the phone's.
  clockAhead: number;
  price: string;
  preview: boolean;
}

export type BuyKind = "start" | "offer" | "paywall";

const isUserCancel = (e: unknown) => /cancel/i.test(String(e ?? ""));
function errText(e: unknown): string {
  return typeof e === "string" ? e : ((e as Error)?.message ?? String(e));
}
function friendlyStoreError(e: unknown): string {
  return /free trial has ended/i.test(errText(e)) ? errText(e) : STORE_UNREACHABLE;
}

const LIC0: Lic = {
  store: IS_ANDROID && isTauri(),
  known: false,
  ready: false,
  setup: false,
  owned: false,
  pending: false,
  trialStartMs: 0,
  clockAhead: 0,
  price: "",
  preview: false,
};

// say: a short note at the bottom of the screen, over everything.
export function useGooglePlay(say: (text: string, bad?: boolean) => void) {
  const [lic, setLicState] = useState<Lic>(LIC0);
  const licRef = useRef(lic);
  const setLic = (patch: Partial<Lic>) => {
    const next = { ...licRef.current, ...patch };
    licRef.current = next;
    setLicState(next);
  };
  const [offerOpen, setOfferOpen] = useState(false);
  // The buy page opens by itself once per launch, never twice.
  const offerShown = useRef(false);
  const [msg, setMsg] = useState<{ text: string; note: boolean }>({ text: "", note: true });
  const [busy, setBusy] = useState(false);
  // Judged again every minute, so the paywall shows the moment the trial ends.
  const [, setMinute] = useState(0);

  const applyStatus = (s: StoreStatus | null) => {
    // Offline, Rust judges from the answers it kept, so those count too.
    setLic({
      clockAhead: Math.max(0, Number(s?.nowMs || 0) - Date.now()),
      known: true,
      ready: !!s?.storeReady,
      setup: !!s?.setup,
      owned: !!s?.owned,
      pending: !!s?.pending,
      trialStartMs: Number(s?.trialStartMs) || 0,
    });
  };
  const refreshStore = async () => {
    try {
      applyStatus(await invoke<StoreStatus>("iap_status"));
    } catch {
      // the last answer stands
    }
    try {
      setLic({ price: (await invoke<string>("iap_price")) || "" });
    } catch {
      // no price: the pages say "Buy NoteStash"
    }
  };

  useEffect(() => {
    if (!IS_ANDROID) return;
    if (import.meta.env.DEV) {
      let mode: string | null = null;
      try {
        mode = localStorage.getItem(DEV_KEY);
      } catch {
        // ignore
      }
      if (mode) {
        const [kind, flag] = mode.split(":");
        setLic({
          store: true,
          preview: true,
          known: true,
          ready: kind !== "setup",
          setup: kind === "setup",
          price: flag === "noprice" ? "" : IS_HUAWEI ? "€2.49" : "$2.99",
          owned: kind === "owned",
          trialStartMs:
            kind === "trial"
              ? Date.now() - 2 * DAY_MS
              : kind === "expired"
                ? Date.now() - (TRIAL_DAYS + 1) * DAY_MS
                : 0,
        });
        return;
      }
    }
    if (!LIC0.store) return;
    const timers: number[] = [];
    void refreshStore();
    // Until Play has answered, ask again at 2 and 6 seconds.
    for (const wait of [2000, 6000]) {
      timers.push(
        window.setTimeout(() => {
          const l = licRef.current;
          if (!l.ready && !l.setup) void refreshStore();
        }, wait)
      );
    }
    // Back in front: a purchase that was waiting may have gone through.
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        setBusy(false);
        void refreshStore();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    const minute = window.setInterval(() => setMinute((n) => n + 1), 60000);
    // A save was refused because the trial ran out while the app was open.
    const onOver = () => void refreshStore();
    window.addEventListener("notestash-trial-over", onOver);
    return () => {
      timers.forEach((t) => clearTimeout(t));
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("notestash-trial-over", onOver);
      clearInterval(minute);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const trialLeftMs = lic.trialStartMs + TRIAL_DAYS * DAY_MS - (Date.now() + lic.clockAhead);
  const unbought = lic.store && lic.known && !lic.owned;
  // The start screen and the paywall cannot be closed, and win over the offer.
  const forced: BuyKind | null =
    unbought && !lic.setup
      ? lic.trialStartMs === 0
        ? "start"
        : trialLeftMs <= 0
          ? "paywall"
          : null
      : null;
  const screen: BuyKind | null = !unbought ? null : (forced ?? (offerOpen ? "offer" : null));
  const daysLeft =
    lic.trialStartMs > 0 && !lic.setup && trialLeftMs > 0
      ? Math.max(1, Math.ceil(trialLeftMs / DAY_MS))
      : 0;

  useEffect(() => {
    if (unbought && !forced && !offerShown.current) {
      offerShown.current = true;
      setMsg({ text: "", note: true });
      setOfferOpen(true);
    }
  }, [unbought, forced]);

  useBack(screen === "offer", () => setOfferOpen(false));

  // Nothing behind a purchase page keeps the keyboard.
  useEffect(() => {
    if (screen) (document.activeElement as HTMLElement | null)?.blur?.();
  }, [screen]);

  const startTrial = async () => {
    setBusy(true);
    setMsg({ text: "", note: true });
    // The buy page does not open by itself again in this launch.
    offerShown.current = true;
    try {
      if (licRef.current.preview) setLic({ trialStartMs: Date.now() });
      else {
        await invoke("iap_start_trial");
        await refreshStore();
      }
    } catch (e) {
      setMsg({ text: friendlyStoreError(e), note: false });
    } finally {
      setBusy(false);
    }
  };

  // fromPage: the words go on the purchase page's own line; from Settings
  // they go in the note at the bottom, over everything.
  const buy = async (fromPage: boolean) => {
    const tell = (text: string, note: boolean) =>
      fromPage ? setMsg({ text, note }) : say(text, !note);
    setBusy(true);
    if (fromPage) setMsg({ text: "", note: true });
    try {
      if (licRef.current.preview) setLic({ owned: true });
      else {
        await invoke("iap_buy");
        await refreshStore();
      }
    } catch (e) {
      if (isUserCancel(e)) tell(CANCEL_NOTE, true);
      else tell(friendlyStoreError(e), false);
    } finally {
      setBusy(false);
    }
  };

  const restore = async (fromPage: boolean) => {
    const tell = (text: string, note: boolean) =>
      fromPage && !licRef.current.owned ? setMsg({ text, note }) : say(text, !note);
    try {
      if (!licRef.current.preview) {
        await invoke("iap_restore");
        const s = await invoke<StoreStatus>("iap_status");
        if (!s || !s.storeReady) {
          tell(STORE_UNREACHABLE, false);
          return;
        }
        applyStatus(s);
      }
      tell(
        licRef.current.owned
          ? "Purchase restored."
          : IS_HUAWEI
            ? "No purchase found for this HUAWEI ID."
            : IS_AMAZON
            ? "No purchase found for this Amazon account."
            : "No purchase found for this Google account.",
        true
      );
    } catch (e) {
      if (isUserCancel(e)) tell(CANCEL_NOTE, true);
      else tell(friendlyStoreError(e), false);
    }
  };

  return {
    // The Play build: Settings shows the Purchase section.
    store: lic.store,
    // Not bought: Settings shows the purchase card.
    unbought,
    owned: lic.owned,
    screen,
    daysLeft,
    price: lic.price,
    pending: lic.pending,
    msg,
    busy,
    // What the card in Settings says.
    cardLine:
      daysLeft > 0
        ? daysLeft === 1
          ? "1 day left in your free trial"
          : `${daysLeft} days left in your free trial`
        : `${APP_NAME} is a one-time purchase`,
    startTrial,
    buy,
    restore,
    closeOffer: () => setOfferOpen(false),
  };
}

export type GooglePlay = ReturnType<typeof useGooglePlay>;

// ── Icons, drawn to the shapes in tauri2/tauri_ui.txt (24 box, round ends) ──
const svg = (size: number, stroke: number, children: ReactNode) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    aria-hidden="true"
    fill="none"
    stroke="currentColor"
    strokeWidth={stroke}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </svg>
);

export const AI = {
  sidebar: svg(21, 1.8, (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="M9.5 4.5v15" />
    </>
  )),
  search: svg(20, 2, (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" />
    </>
  )),
  sun: (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="4.5" fill="currentColor" />
      <g stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <path d="M12 2.5v2.6M12 18.9v2.6M2.5 12h2.6M18.9 12h2.6M5.22 5.22l1.84 1.84M16.94 16.94l1.84 1.84M18.78 5.22l-1.84 1.84M7.06 16.94l-1.84 1.84" />
      </g>
    </svg>
  ),
  moon: (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M20.5 14.2A8.6 8.6 0 0 1 9.8 3.5a8.6 8.6 0 1 0 10.7 10.7z" fill="currentColor" />
    </svg>
  ),
  gear: svg(21, 1.7, (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </>
  )),
  plus: (
    <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  ),
  plusSmall: (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  ),
  close: svg(18, 2.5, <path d="M7 7l10 10M17 7L7 17" />),
  // Small ones for the desktop window's tight rows (the column header, the board list).
  closeTiny: svg(13, 2.4, <path d="M7 7l10 10M17 7L7 17" />),
  copyTiny: svg(14, 2, (
    <>
      <rect x="8" y="8" width="12" height="12" rx="2.5" />
      <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
    </>
  )),
  tickTiny: svg(14, 2.4, <path d="M5 12.5l4.5 4.5L19 7.5" />),
  crop: svg(20, 1.9, <path d="M6 2.5V16a2 2 0 0 0 2 2h13.5M2.5 6H16a2 2 0 0 1 2 2v13.5" />),
  leftTiny: svg(14, 2.4, <path d="M14.5 6L8.5 12l6 6" />),
  rightTiny: svg(14, 2.4, <path d="M9.5 6l6 6-6 6" />),
  archiveSmall: svg(16, 1.9, (
    <>
      <rect x="3" y="4" width="18" height="5" rx="1.5" />
      <path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4" />
    </>
  )),
  warnSmall: svg(16, 1.9, (
    <>
      <path d="M10.3 4.2L2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z" />
      <path d="M12 9.5v4.5M12 17.5h.01" />
    </>
  )),
  back: svg(20, 2.2, <path d="M14.5 5.5L8 12l6.5 6.5" />),
  sliders: svg(20, 1.9, (
    <>
      <path d="M4 7.5h9.5M17.5 7.5H20M4 16.5h2.5M10.5 16.5H20" />
      <circle cx="15.5" cy="7.5" r="2" />
      <circle cx="8.5" cy="16.5" r="2" />
    </>
  )),
  edit: svg(20, 1.9, (
    <>
      <path d="M16.2 4.3a2.1 2.1 0 0 1 3 3L8.4 18.1 4 19.5l1.4-4.4z" />
      <path d="M14.3 6.2l3 3" />
    </>
  )),
  trash: svg(20, 1.9, (
    <>
      <path d="M4.5 6.5h15" />
      <path d="M9.2 6.5V4.9c0-.8.6-1.4 1.4-1.4h2.8c.8 0 1.4.6 1.4 1.4v1.6" />
      <path d="M6.4 6.5l.9 12.2a1.9 1.9 0 0 0 1.9 1.8h5.6a1.9 1.9 0 0 0 1.9-1.8l.9-12.2" />
      <path d="M10.1 10.5v6M13.9 10.5v6" />
    </>
  )),
  sort: svg(20, 1.9, <path d="M7 5v14M7 19l-3-3M7 19l3-3M17 19V5M17 5l-3 3M17 5l3 3" />),
  archive: svg(20, 1.9, (
    <>
      <rect x="3.5" y="4.5" width="17" height="4.5" rx="1.5" />
      <path d="M5.2 9v8.6a1.9 1.9 0 0 0 1.9 1.9h9.8a1.9 1.9 0 0 0 1.9-1.9V9M10 13h4" />
    </>
  )),
  warn: svg(20, 1.9, (
    <>
      <path d="M12 4.2L3.4 19h17.2z" />
      <path d="M12 10v4.2M12 16.9v.1" />
    </>
  )),
  tickSmall: svg(14, 3, <path d="M5 12.6l4.4 4.4L19 7.4" />),
  image: svg(20, 1.9, (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="3" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="M4.5 17l4.6-4.2 3.4 3 2.6-2.2 4.4 3.6" />
    </>
  )),
  clip: svg(20, 1.9, (
    <path d="M19 11.5l-7.2 7.2a4.4 4.4 0 0 1-6.2-6.2l7.6-7.6a3 3 0 0 1 4.2 4.2l-7.4 7.4a1.5 1.5 0 0 1-2.2-2.2l6.6-6.6" />
  )),
  chevron: svg(16, 2.2, <path d="M9 6l6 6-6 6" />),
  chevronDown: svg(14, 2.2, <path d="M6 9l6 6 6-6" />),
  rotateLeft: svg(18, 2, <path d="M4 12a8 8 0 1 0 2.3-5.6M4 4v4.5h4.5" />),
  rotateRight: svg(18, 2, <path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v4.5h-4.5" />),
};

// ── The purchase pages: start, the offer once per launch, the paywall.
//    Full screen (android_user-experience.txt, THE PURCHASE SCREENS). ──
export function GpPage({ gp }: { gp: GooglePlay }) {
  const kind = gp.screen;
  if (!kind) return null;
  const { price, daysLeft, msg } = gp;
  const title =
    kind === "start"
      ? `Try ${APP_NAME} free for ${TRIAL_DAYS} days`
      : kind === "paywall"
        ? "Your free trial has ended"
        : daysLeft > 0
          ? daysLeft === 1
            ? "1 day left in your free trial"
            : `${daysLeft} days left in your free trial`
          : `Buy ${APP_NAME}`;
  const line =
    kind === "start"
      ? "Every feature included. No card, no ads."
      : kind === "paywall"
        ? `Unlock ${APP_NAME} to keep ${WHAT_STOPS}. Your notes are right where you left them.`
        : `Unlock it now and keep ${WHAT_STOPS} for good.`;
  const mainLabel =
    kind === "start" ? "Start Free Trial" : price ? `Unlock for ${price}` : `Buy ${APP_NAME}`;
  const small =
    kind === "start"
      ? "Nothing is charged automatically."
      : `One payment through ${STORE_NAME}. No subscription.`;
  const shown = msg.text || (gp.pending && kind !== "start" ? PENDING_NOTE : "");
  return (
    <div className="gp-page" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`gp-page-top${kind === "offer" ? " with-close" : ""}`}>
        {kind === "offer" && (
          <button className="gp-page-close" type="button" aria-label="Not Now" onClick={gp.closeOffer}>
            {AI.close}
          </button>
        )}
      </div>
      <div className="gp-page-scroll">
        <div className="gp-page-col">
          <img className="gp-page-icon" src={appIcon} alt="" />
          <h2 className="gp-page-title">{title}</h2>
          <p className="gp-page-line">{line}</p>
          <ul className="gp-page-benefits">
            {BENEFITS.map((b) => (
              <li key={b}>
                <span className="gp-page-tick">{AI.tickSmall}</span>
                {b}
              </li>
            ))}
          </ul>
          {kind === "start" ? (
            <ol className="gp-page-steps">
              <li>
                <strong>Today</strong>
                <span>Every feature, free.</span>
              </li>
              <li>
                <strong>{`Day ${TRIAL_DAYS}`}</strong>
                <span>The free trial ends. Nothing is charged.</span>
              </li>
              <li>
                <strong>After that</strong>
                <span>{`${price ? `${price} once` : "One payment"} to keep ${WHAT_STOPS}. Not a subscription.`}</span>
              </li>
            </ol>
          ) : price ? (
            <div className="gp-plan">
              <div className="gp-plan-words">
                <span className="gp-plan-name">Lifetime</span>
                <span className="gp-plan-note">Pay once. Yours for good.</span>
              </div>
              <strong className="gp-plan-price">{price}</strong>
            </div>
          ) : null}
        </div>
      </div>
      <div className="gp-page-bottom">
        <div className="gp-page-col">
          <p className={`gp-page-msg${msg.text && !msg.note ? "" : " note"}`} aria-live="polite">
            {shown}
          </p>
          <button
            className="gp-page-main"
            type="button"
            disabled={gp.busy}
            onClick={() => (kind === "start" ? void gp.startTrial() : void gp.buy(true))}
          >
            {mainLabel}
          </button>
          <p className="gp-page-small">{small}</p>
          <button className="gp-page-restore" type="button" onClick={() => void gp.restore(true)}>
            Restore Purchases
          </button>
        </div>
      </div>
    </div>
  );
}

// The first thing in Settings until the app is bought.
export function GpCard({ gp }: { gp: GooglePlay }) {
  if (!gp.unbought) return null;
  return (
    <div className="gp-card">
      <div className="gp-card-top">
        <img className="gp-card-mark" src={appIcon} alt="" />
        <div>
          <div className="gp-card-title">{APP_NAME}</div>
          <div className="gp-card-text">{gp.cardLine}</div>
        </div>
      </div>
      <button className="gp-card-btn" type="button" disabled={gp.busy} onClick={() => void gp.buy(false)}>
        Buy {APP_NAME}
      </button>
    </div>
  );
}
