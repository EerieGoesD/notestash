// The App Store's 7-day free trial and one-time purchase, on the Mac and on
// iPhone and iPad. The layout is
// app-related/apple/paywall_layout.txt and every string is from
// free_trial_model.txt, PAYWALL WORDING. Windows has no purchase at all:
// nothing here shows there and nothing is locked.
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

// Drawn, not typed: the iPhone's web view shows ✓ and ✕ as a box.
const TICK = (
  <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
);
const CROSS = (
  <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
    <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
  </svg>
);

export const isMac =
  /Macintosh|Mac OS X/.test(navigator.userAgent) && !(navigator.maxTouchPoints > 1);
// iPhone and iPad (public/platform.js sets the class before the first render).
export const isIOS = document.documentElement.classList.contains("ios");

import { APP_NAME } from "./brand";
// Must match TRIAL_MS in licensing.rs.
const TRIAL_DAYS = 7;
const DAY_MS = 86400000;
// Kept identical to TRIAL_ENDED and STORE_UNREACHABLE in licensing.rs.
export const TRIAL_ENDED = `Your free trial has ended. Buy ${APP_NAME} to keep using it.`;
const STORE_UNREACHABLE =
  "Can't connect to the App Store. Check your internet connection and try again.";
const NO_PURCHASE = "No purchase found for this Apple ID.";
const RESTORED = "Purchase restored.";
const CANCEL_NOTE = "Purchase canceled.";
const WHAT_STOPS = "adding and editing notes";
const APP_LINE = isIOS
  ? "A fast, private note board for your iPhone and iPad."
  : "A fast, private note board for your Mac.";
const BENEFITS = [
  "Boards and columns you drag around",
  "Search every note on every board",
  "Images, PDFs and colored labels",
  "The same boards on all your devices",
];

// The dev preview of the screens: "start", "trial", "expired", "owned" or
// "silent" (the store not answering), with ":noprice" for no price. Read only
// in development builds.
const DEV_KEY = "notestash_dev_license";
const DEV_PRICE = "4,99 €";
const devPreview = import.meta.env.DEV ? localStorage.getItem(DEV_KEY) || "" : "";

export const storeBuild = isMac || isIOS || !!devPreview;

type Lic = {
  owned: boolean;
  trialStartMs: number;
  storeLive: boolean;
  price: string;
  clockAhead: number;
};
type Status = { owned: boolean; trialStartMs: number; storeReady: boolean; nowMs: number };
export type PageKind = "" | "start" | "paywall" | "offer";
// A message belongs to the page it was given on, so a new page starts empty.
type Msg = { text: string; note: boolean; kind: PageKind };

const isUserCancel = (e: unknown) => /cancel/i.test(String(e || ""));
function friendlyStoreError(e: unknown) {
  const t = String((e as Error)?.message || e || "");
  if (t.includes("App Store version of")) return t;
  return STORE_UNREACHABLE;
}

const msLeftOf = (l: Lic) => l.trialStartMs + TRIAL_DAYS * DAY_MS - (Date.now() + l.clockAhead);

function pageKind(l: Lic, offerOpen: boolean): PageKind {
  if (!storeBuild || l.owned) return "";
  if (l.storeLive && !l.trialStartMs) return "start";
  if (l.storeLive && msLeftOf(l) <= 0) return "paywall";
  return offerOpen ? "offer" : "";
}

function previewLic(v: string): Lic {
  const [state, opt] = v.split(":");
  return {
    owned: state === "owned",
    storeLive: state !== "silent",
    price: opt === "noprice" ? "" : DEV_PRICE,
    trialStartMs:
      state === "trial"
        ? Date.now() - 2 * DAY_MS
        : state === "expired"
          ? Date.now() - (TRIAL_DAYS + 1) * DAY_MS
          : 0,
    clockAhead: 0,
  };
}

export function usePurchase() {
  const [lic, setLic] = useState<Lic>(() =>
    devPreview
      ? previewLic(devPreview)
      : { owned: false, trialStartMs: 0, storeLive: false, price: "", clockAhead: 0 }
  );
  const [offerOpen, setOfferOpen] = useState(false);
  const [msg, setMsg] = useState<Msg>({ text: "", note: false, kind: "" });
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Moves once a minute so the days left go down and the paywall comes up.
  const [, setTick] = useState(0);

  // Nothing is believed from a store that did not answer, so a missing answer
  // never reads as bought (Guideline 2.1(b)).
  const takeStatus = (prev: Lic, s: Status | null): Lic => {
    const next = { ...prev, storeLive: !!s?.storeReady };
    next.clockAhead = Math.max(0, (s?.nowMs || 0) - Date.now());
    if (next.storeLive && s) {
      next.owned = !!s.owned;
      next.trialStartMs = s.trialStartMs || 0;
    }
    return next;
  };

  const askStore = useCallback(async () => {
    let s: Status | null = null;
    let price = "";
    try {
      s = await invoke<Status>("iap_status");
    } catch {}
    try {
      price = (await invoke<string>("iap_price")) || "";
    } catch {}
    setLic((prev) => ({ ...takeStatus(prev, s), price }));
  }, []);

  useEffect(() => {
    if (!storeBuild || devPreview) return;
    void askStore();
  }, [askStore]);

  useEffect(() => {
    if (!storeBuild) return;
    const t = setInterval(() => setTick((n) => n + 1), 60000);
    // The app refused a save because the trial ran out while it was open.
    const onOver = () => {
      if (!devPreview) void askStore();
    };
    window.addEventListener("notestash-trial-over", onOver);
    return () => {
      clearInterval(t);
      window.removeEventListener("notestash-trial-over", onOver);
    };
  }, [askStore]);

  const msLeft = msLeftOf(lic);
  const kind = pageKind(lic, offerOpen);

  // Nothing behind the page keeps the keyboard.
  useEffect(() => {
    if (kind) (document.activeElement as HTMLElement | null)?.blur?.();
  }, [kind]);
  useEffect(() => {
    if (lic.owned) setOfferOpen(false);
  }, [lic.owned]);

  // From the page (answers in its message line) or from the trial bar and
  // Settings (no message line of their own, so they answer in a pop-up).
  const say = (fromPage: boolean, text: string, note: boolean, onPage: PageKind = kind) =>
    fromPage ? setMsg({ text, note, kind: onPage }) : setAlert(text);
  const clearMsg = () => setMsg({ text: "", note: false, kind: "" });

  const startTrial = async () => {
    clearMsg();
    setBusy(true);
    try {
      if (devPreview) {
        setLic((l) => ({ ...l, trialStartMs: Date.now() }));
      } else {
        const start = await invoke<number>("iap_start_trial");
        setLic((l) => ({ ...l, trialStartMs: start, storeLive: true }));
      }
    } catch (e) {
      if (isUserCancel(e)) say(true, CANCEL_NOTE, true);
      else say(true, friendlyStoreError(e), false);
    } finally {
      setBusy(false);
    }
  };

  const buyUnlock = async (fromPage: boolean) => {
    if (fromPage) clearMsg();
    setBusy(true);
    try {
      const owned = devPreview ? true : await invoke<boolean>("iap_buy");
      if (owned) setLic((l) => ({ ...l, owned: true }));
    } catch (e) {
      if (isUserCancel(e)) say(fromPage, CANCEL_NOTE, true);
      else say(fromPage, friendlyStoreError(e), false);
    } finally {
      setBusy(false);
    }
  };

  const restore = async (fromPage: boolean) => {
    if (fromPage) clearMsg();
    setBusy(true);
    try {
      if (devPreview) {
        say(fromPage, lic.owned ? RESTORED : NO_PURCHASE, true);
        return;
      }
      await invoke("iap_restore");
      const s = await invoke<Status>("iap_status");
      // A store that did not answer only has the copy on this Mac to give,
      // which proves nothing.
      if (!s || !s.storeReady) {
        say(fromPage, STORE_UNREACHABLE, false);
        return;
      }
      const next = takeStatus(lic, s);
      setLic(next);
      say(fromPage, next.owned ? RESTORED : NO_PURCHASE, true, pageKind(next, offerOpen));
    } catch (e) {
      if (isUserCancel(e)) say(fromPage, CANCEL_NOTE, true);
      else say(fromPage, friendlyStoreError(e), false);
    } finally {
      setBusy(false);
    }
  };

  // The bar's "Buy NoteStash" while the store has not answered: asks the store
  // again, then shows the page with a way out.
  const openOffer = async () => {
    if (!devPreview) await askStore();
    setOfferOpen(true);
  };
  const closeOffer = () => setOfferOpen(false);

  // Escape: the pop-up first, then the offer. The start page and the paywall
  // have no way out.
  useEffect(() => {
    if (!storeBuild) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (alert !== null) {
        e.stopImmediatePropagation();
        setAlert(null);
      } else if (kind) {
        e.stopImmediatePropagation();
        if (kind === "offer") setOfferOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [alert, kind]);

  const barText =
    lic.storeLive && lic.trialStartMs
      ? (() => {
          const days = Math.max(1, Math.ceil(msLeft / DAY_MS));
          return days === 1 ? "1 day left in your free trial" : `${days} days left in your free trial`;
        })()
      : `${APP_NAME} is a one-time purchase`;
  const barTrial = lic.storeLive && !!lic.trialStartMs;
  const barButton = barTrial ? (lic.price ? `Buy for ${lic.price}` : "Buy") : `Buy ${APP_NAME}`;

  return {
    kind,
    lic,
    msg: msg.kind === kind ? msg : { text: "", note: false, kind },
    busy,
    alert,
    closeAlert: () => setAlert(null),
    // The one place to buy while the app is open and not bought.
    bar: {
      visible: storeBuild && !lic.owned && kind !== "start" && kind !== "paywall",
      text: barText,
      button: barButton,
      onClick: barTrial ? () => void buyUnlock(false) : () => void openOffer(),
    },
    startTrial,
    buyUnlock,
    restore,
    closeOffer,
  };
}

export type Purchase = ReturnType<typeof usePurchase>;

// The app's mark (the box of index cards with one lifted), drawn in white.
function Mark() {
  return (
    <svg viewBox="0 0 88 88" aria-hidden="true">
      <g fill="none" stroke="#fff" strokeWidth="3.2" strokeLinejoin="round" strokeLinecap="round">
        <path d="M31 22.5l23.5-4 3 17.5-23.5 4z" />
        <path d="M31 22.5l23.5-4 1 5.8-23.5 4z" fill="#fff" />
        <path d="M21.5 40h9.5v6M37.5 40h13v6M57 40h9.5v6" />
        <rect x="16" y="46" width="56" height="24" rx="4" />
        <path d="M34.7 46v24M53.3 46v24" />
      </g>
    </svg>
  );
}

export function TrialBar({ p }: { p: Purchase }) {
  if (!p.bar.visible) return null;
  return (
    <div className="trial-bar">
      <span className="trial-bar-text">{p.bar.text}</span>
      <button className="btn btn-accent" disabled={p.busy} onClick={p.bar.onClick}>
        {p.bar.button}
      </button>
    </div>
  );
}

export function BuyPage({ p }: { p: Purchase }) {
  const { kind, lic, msg, busy } = p;
  if (!kind) return null;
  const price = lic.price;
  const title =
    kind === "start" ? APP_NAME : kind === "paywall" ? "Your free trial has ended" : `Buy ${APP_NAME}`;
  let line = kind === "start" ? APP_LINE : `Buy ${APP_NAME} to keep ${WHAT_STOPS}.`;
  if (!price) line += " You pay once.";
  const stops = WHAT_STOPS.charAt(0).toUpperCase() + WHAT_STOPS.slice(1);
  const label = kind === "start" ? "Start Free Trial" : price ? `Buy for ${price}` : `Buy ${APP_NAME}`;

  const intro = (
    <>
      <div className="buy-page-icon">
        <Mark />
      </div>
      <h2 className="buy-page-title">{title}</h2>
      <p className="buy-page-line">{line}</p>
    </>
  );
  const benefits = (
    <ul className="buy-page-benefits">
      {BENEFITS.map((b) => (
        <li key={b}>
          <span className="buy-page-tick">{TICK}</span>
          {b}
        </li>
      ))}
    </ul>
  );
  const priceBox = price ? (
    <div className="buy-page-price">
      <span className="buy-page-plan">Lifetime</span>
      <strong>{price}</strong>
      <span className="buy-page-paid">Paid once. Not a subscription.</span>
    </div>
  ) : null;
  const steps =
    kind === "start" ? (
      <ol className="buy-page-steps">
        <li>
          <strong>Today</strong>
          <span>Every feature, free for {TRIAL_DAYS} days.</span>
        </li>
        <li>
          <strong>Day {TRIAL_DAYS}</strong>
          <span>The free trial ends. Nothing is charged.</span>
        </li>
        <li>
          <strong>After that</strong>
          <span>
            {stops} stop until you buy {APP_NAME}.
          </span>
        </li>
      </ol>
    ) : null;
  const message = (
    <p className={"buy-page-msg" + (msg.note ? " note" : "")} aria-live="polite">
      {msg.text}
    </p>
  );
  const main = (
    <button
      className="buy-page-main"
      type="button"
      disabled={busy}
      onClick={() => (kind === "start" ? void p.startTrial() : void p.buyUnlock(true))}
    >
      {label}
    </button>
  );
  const small = kind === "start" ? <p className="buy-page-small">Nothing is charged automatically.</p> : null;
  const restoreBtn = (
    <button className="buy-page-restore" type="button" disabled={busy} onClick={() => void p.restore(true)}>
      Restore Purchases
    </button>
  );

  // iPhone and iPad: one column, the top part scrolls and the button is
  // pinned at the bottom (paywall_layout.txt sections 4 and 5).
  if (isIOS) {
    return (
      <div className="buy-page" role="dialog" aria-modal="true">
        <div className={"buy-page-top" + (kind === "offer" ? " with-close" : "")}>
          {kind === "offer" && (
            <button className="buy-page-close" type="button" aria-label="Not Now" onClick={p.closeOffer}>
              {CROSS}
            </button>
          )}
        </div>
        <div className="buy-page-scroll">
          <div className="buy-page-col">
            {intro}
            {priceBox}
            {steps}
            {benefits}
          </div>
        </div>
        <div className="buy-page-bottom">
          <div className="buy-page-col">
            {message}
            {main}
            {small}
            {restoreBtn}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="buy-page mac" role="dialog" aria-modal="true">
      {kind === "offer" && (
        <button className="buy-page-close" type="button" aria-label="Not Now" onClick={p.closeOffer}>
          {CROSS}
        </button>
      )}
      <div className="buy-mac">
        <div className="buy-mac-left">
          <div className="buy-page-icon">
            <Mark />
          </div>
          <h2 className="buy-page-title">{title}</h2>
          <p className="buy-page-line">{line}</p>
          <ul className="buy-page-benefits">
            {BENEFITS.map((b) => (
              <li key={b}>
                <span className="buy-page-tick">{TICK}</span>
                {b}
              </li>
            ))}
          </ul>
        </div>
        <div className="buy-mac-right">
          {price && (
            <div className="buy-page-price">
              <span className="buy-page-plan">Lifetime</span>
              <strong>{price}</strong>
              <span className="buy-page-paid">Paid once. Not a subscription.</span>
            </div>
          )}
          {kind === "start" && (
            <ol className="buy-page-steps">
              <li>
                <strong>Today</strong>
                <span>Every feature, free for {TRIAL_DAYS} days.</span>
              </li>
              <li>
                <strong>Day {TRIAL_DAYS}</strong>
                <span>The free trial ends. Nothing is charged.</span>
              </li>
              <li>
                <strong>After that</strong>
                <span>
                  {stops} stop until you buy {APP_NAME}.
                </span>
              </li>
            </ol>
          )}
          <button
            className="buy-page-main"
            type="button"
            disabled={busy}
            onClick={() => (kind === "start" ? void p.startTrial() : void p.buyUnlock(true))}
          >
            {label}
          </button>
          {kind === "start" && <p className="buy-page-small">Nothing is charged automatically.</p>}
          <button
            className="buy-page-restore"
            type="button"
            disabled={busy}
            onClick={() => void p.restore(true)}
          >
            Restore Purchases
          </button>
          <p className={"buy-page-msg" + (msg.note ? " note" : "")} aria-live="polite">
            {msg.text}
          </p>
        </div>
      </div>
    </div>
  );
}

// The answer to Restore Purchases in Settings and to the trial bar's Buy,
// which have no message line: the message and OK, on top of everything.
export function PurchaseAlert({ p }: { p: Purchase }) {
  if (p.alert === null) return null;
  return (
    <div className="modal-overlay purchase-alert" onClick={p.closeAlert}>
      <div className="confirm-modal" onClick={(e) => e.stopPropagation()}>
        <p className="confirm-message">{p.alert}</p>
        <div className="modal-actions">
          <div className="spacer" />
          <button className="btn btn-accent" autoFocus onClick={p.closeAlert}>
            OK
          </button>
        </div>
      </div>
    </div>
  );
}
