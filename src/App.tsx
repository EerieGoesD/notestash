import {
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { save, open } from "@tauri-apps/plugin-dialog";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import { addRow, emptyCopy, idOf, joinCopies, rowsIn } from "./joinCopies";
import type { Copy } from "./joinCopies";
import "./App.css";
import { APP_NAME as BRAND, SUPPORT_SLUG } from "./brand";
import { BuyPage, isMac, PurchaseAlert, storeBuild, TRIAL_ENDED, TrialBar, usePurchase } from "./purchase";
import {
  AI, GpCard, GpPage, IS_ANDROID, IS_IOS, IS_PHONE, IS_HUAWEI, IS_AMAZON, PRIVACY_URL, SUPPORT_EMAIL, TERMS_URL, useBack, useGooglePlay,
} from "./android";

// ── Account sync ────────────────────────────────────────────────────
// One shared service for all the apps; the name in the address keeps this
// app's data apart from the others. Only the board's text travels: images and
// PDFs stay on the device they were added on.
const SYNC_URL = "https://eerie-apps-sync.eeriegoesd.workers.dev/data/notestash";
const ACCOUNT_URL = "https://eerie-apps-sync.eeriegoesd.workers.dev/account";

/**
 * Turns the password into the key that actually travels. THE PASSWORD ITSELF
 * NEVER LEAVES THIS MACHINE. Slow on purpose: the service cannot do this work,
 * so this is the whole defence for a password someone could guess. The address
 * is the salt, so the same password on two accounts gives two different keys.
 */
async function passwordKey(email: string, password: string): Promise<string> {
  const enc = new TextEncoder();
  const material = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: enc.encode("eerie-account|" + email.trim().toLowerCase()),
      iterations: 600000,
    },
    material,
    256
  );
  let raw = "";
  for (const b of new Uint8Array(bits)) raw += String.fromCharCode(b);
  return btoa(raw);
}

// The app name goes on every account route, so it is added here rather than at
// the six call sites: written by hand, some get left out and the server answers
// "bad app".
const APP_NAME = "notestash";

/** What the app's own files take up, split by what they are. Bytes. */
type CacheSize = {
  total: number;
  notes: number;
  images: number;
  pdfs: number;
  other: number;
};

/** One image waiting to be compressed: the smaller version, ready to write. */
type CompressItem = { fileName: string; origSize: number; newSize: number; blob: Blob };

/** Bytes as a short human figure, the same shape used across the apps. */
function formatBytes(n: number): string {
  if (!n) return "0 KB";
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

async function accountCall(
  action: string,
  body: Record<string, unknown>
): Promise<{ code?: string }> {
  const res = await fetch(`${ACCOUNT_URL}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app: APP_NAME, ...body }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    code?: string;
    error?: string;
    needsVerify?: boolean;
  };
  if (!res.ok) {
    const err = new Error(data.error || "Could not reach the sync service");
    if (data.needsVerify) (err as Error & { needsVerify?: boolean }).needsVerify = true;
    throw err;
  }
  return data;
}

// ── Data model ──────────────────────────────────────────────────────
// An attached PDF: `name` is the file stored in the app's files folder,
// `label` is the name it had when it was picked.
type NoteFile = { name: string; label: string };
// An iPad (or an iPhone on its side) 900 wide or more: the boards stand beside
// the notes (app_related/apple/ipadOS/user-experience.txt, AT 900 AND WIDER).
const sideBeside = () => IS_IOS && window.innerWidth >= 900;

type Card = {
  id: string;
  title: string;
  body: string;
  label: string;
  files?: NoteFile[]; // attached PDFs
  images: string[]; // images[0] is the card thumbnail (cover)
  imageMeta?: Record<string, { orig: number; size: number }>; // per-image byte sizes
  view?: "details" | "titles"; // per-note override of the global titles/details view
  coverX: number; // cover image focal point, 0-100 (object-position)
  coverY: number;
  coverZoom: number; // cover image scale, 1 = fit
  createdAt: number;
};
type Column = { id: string; title: string; cards: Card[] };
type Board = {
  id: string;
  title: string;
  columns: Column[];
  createdAt: number;
  updatedAt: number; // bumped whenever anything on the board changes
};
// An archived (binned) note keeps where it came from so it can be restored.
type ArchivedCard = { card: Card; boardId: string; colId: string; archivedAt: number };
// `labels` maps a color key to the name the user gave it (Trello-style).
type Workspace = {
  version: number;
  boards: Board[];
  activeBoardId: string;
  labels: Record<string, string>;
  archived: ArchivedCard[];
};

// Fixed color palette. The value is the swatch color; the name lives in workspace.labels.
const LABEL_COLORS: Record<string, string> = {
  red: "#ef4444",
  orange: "#f97316",
  yellow: "#eab308",
  green: "#22c55e",
  blue: "#3b82f6",
  purple: "#a855f7",
};
// Readable text color to sit on top of each label color.
const LABEL_TEXT: Record<string, string> = {
  red: "#fff",
  orange: "#fff",
  yellow: "#3a2e00",
  green: "#06310f",
  blue: "#fff",
  purple: "#fff",
};
const LABELS = Object.keys(LABEL_COLORS);

// ── Image helpers (pasted images are stored as files, referenced by name) ──
function extFromMime(mime: string): string {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/gif") return "gif";
  if (mime === "image/webp") return "webp";
  if (mime === "image/bmp") return "bmp";
  return "png";
}
function mimeFromName(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  if (ext === "bmp") return "image/bmp";
  return "image/png";
}
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}
// Downscale + re-encode an image to a smaller JPEG (for the "compress" option).
async function compressImage(file: Blob, maxDim = 1600, quality = 0.8): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  let width = bitmap.width;
  let height = bitmap.height;
  const longest = Math.max(width, height);
  if (longest > maxDim) {
    const scale = maxDim / longest;
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    return file;
  }
  ctx.fillStyle = "#ffffff"; // flatten any transparency (JPEG has none)
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return new Promise<Blob>((resolve) => {
    canvas.toBlob((b) => resolve(b ?? file), "image/jpeg", quality);
  });
}
// Rotate an image blob by +90 or -90 degrees, keeping a lossless format where possible.
async function rotateBlob(file: Blob, degrees: 90 | -90, mime: string): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const w = bitmap.width;
  const h = bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = h; // a quarter turn swaps width and height
  canvas.height = w;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    return file;
  }
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((degrees * Math.PI) / 180);
  ctx.drawImage(bitmap, -w / 2, -h / 2);
  bitmap.close();
  const outMime = mime === "image/jpeg" ? "image/jpeg" : "image/png";
  return new Promise<Blob>((resolve) => {
    canvas.toBlob((b) => resolve(b ?? file), outMime, outMime === "image/jpeg" ? 0.92 : undefined);
  });
}
// Cache loaded image data URLs by file name so cards don't re-read from disk.
const imageUrlCache = new Map<string, string>();

// The object-position + scale that frames a card's cover image.
function coverStyle(card: Card): CSSProperties {
  return {
    objectPosition: `${card.coverX}% ${card.coverY}%`,
    transform: `scale(${card.coverZoom})`,
    transformOrigin: `${card.coverX}% ${card.coverY}%`,
  };
}

// Loads a stored image by file name and renders it (cached across the app).
function NoteImage({
  fileName,
  className,
  style,
}: {
  fileName: string;
  className?: string;
  style?: CSSProperties;
}) {
  const [src, setSrc] = useState<string | null>(() => imageUrlCache.get(fileName) ?? null);
  useEffect(() => {
    const cached = imageUrlCache.get(fileName);
    if (cached) {
      setSrc(cached);
      return;
    }
    let alive = true;
    invoke<string>("load_image", { fileName })
      .then((b64) => {
        const url = `data:${mimeFromName(fileName)};base64,${b64}`;
        imageUrlCache.set(fileName, url);
        if (alive) setSrc(url);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [fileName]);
  if (!src) return <div className={"note-image-loading" + (className ? " " + className : "")} />;
  return <img className={className} src={src} alt="" draggable={false} style={style} />;
}

// ── Pulling the text out of a PDF ──
// pdf.js is loaded only when someone actually asks for the text, so the app
// starts no slower for people who never attach one.
async function loadPdfjs() {
  // A phone's built-in browser can be years old: it gets the build made for
  // older browsers, or reading the PDF never finishes.
  const pdfjs = IS_PHONE ? await import("pdfjs-dist/legacy/build/pdf.mjs") : await import("pdfjs-dist");
  const worker = IS_PHONE
    ? await import("pdfjs-dist/legacy/build/pdf.worker.mjs?url")
    : await import("pdfjs-dist/build/pdf.worker.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

function base64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function pdfToText(base64: string): Promise<string> {
  const pdfjs = await loadPdfjs();
  const bytes = base64Bytes(base64);

  const task = pdfjs.getDocument({ data: bytes });
  const doc = await task.promise;
  const pages: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    // Join the pieces, and start a new line whenever the text moves down.
    let text = "";
    let lastY: number | null = null;
    for (const item of content.items as Array<{ str?: string; transform?: number[] }>) {
      if (typeof item.str !== "string") continue;
      const y = item.transform?.[5] ?? null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) text += "\n";
      text += item.str;
      lastY = y;
    }
    pages.push(text.trim());
  }
  await task.destroy();
  return pages.filter(Boolean).join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ── Note bodies ──
// A body is stored as HTML. Notes written before rich text are plain text, so
// everything that reads a body goes through these.
const looksLikeHtml = (s: string) =>
  /<(br|div|p|ul|ol|li|pre|strong|b|em|i|s|strike|code|span|a)\b[^>]*>/i.test(s);

// A web address sitting in ordinary text. The last character class stops a full
// stop or a closing bracket at the end of a sentence joining the link.
const URL_IN_TEXT = /\b(?:https?:\/\/|www\.)[^\s<>"']*[^\s<>"'.,;:!?)\]}]/gi;

/** http and https only. Anything else (javascript:, data:) is not a link. */
function safeHref(raw: string): string | null {
  const url = raw.trim();
  if (!url) return null;
  const full = /^https?:\/\//i.test(url) ? url : `https://${url.replace(/^\/+/, "")}`;
  try {
    const parsed = new URL(full);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * Turns bare web addresses into links, so a note written before this existed
 * and one written today both end up clickable. Works on the HTML string
 * outside of tags, and leaves anything already inside a link or a code block
 * exactly as it is.
 */
function linkify(html: string): string {
  if (!html || !/(?:https?:\/\/|www\.)/i.test(html)) return html;
  let out = "";
  let depth = 0;
  for (const piece of html.split(/(<[^>]*>)/)) {
    if (piece.startsWith("<")) {
      const tag = piece.toLowerCase();
      if (/^<(a|pre)\b/.test(tag)) depth += 1;
      else if (/^<\/(a|pre)>/.test(tag)) depth = Math.max(0, depth - 1);
      out += piece;
    } else if (depth > 0 || !piece) {
      out += piece;
    } else {
      out += piece.replace(URL_IN_TEXT, (match) => {
        const href = safeHref(match);
        return href
          ? `<a href="${href.replace(/"/g, "&quot;")}" rel="noreferrer">${match}</a>`
          : match;
      });
    }
  }
  return out;
}

function bodyToHtml(body: string): string {
  if (!body) return "";
  if (looksLikeHtml(body)) return linkify(body);
  return linkify(
    body
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\n/g, "<br>")
  );
}

// Plain text version, for search, the clipboard and the board dump.
function bodyToText(body: string): string {
  if (!body) return "";
  if (!looksLikeHtml(body)) return body;
  return body
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(div|p|li|pre|ul|ol|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Cheap check so an empty editor (which leaves stray tags behind) shows nothing.
function bodyIsEmpty(body: string): boolean {
  if (!body) return true;
  return !body.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();
}

// The inner visual of a card (cover, label, title, body). Shared by the real
// card and the floating drag ghost so they always match.
function CardContent({
  card,
  labels,
  cardView,
}: {
  card: Card;
  labels: Record<string, string>;
  cardView: CardView;
}) {
  // A note can override the global titles/details setting for itself.
  const view = card.view ?? cardView;
  return (
    <>
      {card.images.length > 0 && (
        <div className="card-cover-wrap clickable" title="Click to reposition the image">
          <NoteImage fileName={card.images[0]} className="card-cover" style={coverStyle(card)} />
        </div>
      )}
      {card.label &&
        (labels[card.label] ? (
          <span
            className="card-chip"
            style={{ background: LABEL_COLORS[card.label], color: LABEL_TEXT[card.label] }}
          >
            {labels[card.label]}
          </span>
        ) : (
          <div className="card-label" style={{ background: LABEL_COLORS[card.label] }} />
        ))}
      <div className="card-title">{card.title || "Untitled note"}</div>
      {view === "details" && !bodyIsEmpty(card.body) && (
        <div className="card-body" dangerouslySetInnerHTML={{ __html: bodyToHtml(card.body) }} />
      )}
      {!!card.files?.length && (
        <div className="card-files">
          <span className="pdf-tag">PDF</span>
          {card.files.length === 1 ? card.files[0].label : `${card.files.length} files`}
        </div>
      )}
    </>
  );
}

const uid = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);

function makeDefaultLabels(): Record<string, string> {
  return Object.fromEntries(LABELS.map((c) => [c, ""]));
}

function makeFirstBoard(): Board {
  return {
    id: uid(),
    title: "My Board",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    columns: [
      {
        id: uid(),
        title: "Inbox",
        cards: [
          {
            id: uid(),
            title: `Welcome to ${BRAND}`,
            body: IS_PHONE
              ? "Tap the + button to add a note. Hold a note and drag it to move it, and swipe sideways to change column. Open your boards from the button at the top left, search every board with the magnifying glass, and open a note to give it a colored label, an image or a PDF."
              : `Type a quick note below, hit Add, then drag cards between columns. Add more boards in the sidebar on the left, search every board from the box up top, ${isMac ? "Control-click" : "right-click"} a note to give it a colored label, and paste an image into an open note to attach it.`,
            label: "",
            images: [],
            coverX: 50,
            coverY: 50,
            coverZoom: 1,
            createdAt: Date.now(),
          },
        ],
      },
      { id: uid(), title: "To Do", cards: [] },
      { id: uid(), title: "Ideas", cards: [] },
      { id: uid(), title: "Done", cards: [] },
    ],
  };
}

// `withDefaultColumns` off means a blank board (settings tickbox).
function makeNewBoard(title: string, withDefaultColumns = true): Board {
  return {
    id: uid(),
    title,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    columns: withDefaultColumns
      ? [
          { id: uid(), title: "To Do", cards: [] },
          { id: uid(), title: "Doing", cards: [] },
          { id: uid(), title: "Done", cards: [] },
        ]
      : [],
  };
}

function makeDefaultWorkspace(): Workspace {
  const b = makeFirstBoard();
  return { version: 2, boards: [b], activeBoardId: b.id, labels: makeDefaultLabels(), archived: [] };
}

function normalizeImageMeta(raw: any): Record<string, { orig: number; size: number }> {
  const out: Record<string, { orig: number; size: number }> = {};
  if (raw && typeof raw === "object") {
    for (const k of Object.keys(raw)) {
      const v = raw[k];
      if (v && typeof v.orig === "number" && typeof v.size === "number") {
        out[k] = { orig: v.orig, size: v.size };
      }
    }
  }
  return out;
}

// ── Defensive coercion (handles old single-board / unlabeled saves too) ──
function normalizeCard(raw: any): Card {
  return {
    id: typeof raw?.id === "string" ? raw.id : uid(),
    title: typeof raw?.title === "string" ? raw.title : "",
    body: typeof raw?.body === "string" ? raw.body : "",
    label: typeof raw?.label === "string" && raw.label in LABEL_COLORS ? raw.label : "",
    images: Array.isArray(raw?.images) ? raw.images.filter((s: any) => typeof s === "string") : [],
    files: Array.isArray(raw?.files)
      ? raw.files
          .filter((f: any) => f && typeof f.name === "string")
          .map((f: any) => ({
            name: f.name,
            label: typeof f.label === "string" && f.label ? f.label : f.name,
          }))
      : [],
    imageMeta: normalizeImageMeta(raw?.imageMeta),
    view: raw?.view === "details" || raw?.view === "titles" ? raw.view : undefined,
    coverX: typeof raw?.coverX === "number" ? raw.coverX : 50,
    coverY: typeof raw?.coverY === "number" ? raw.coverY : 50,
    coverZoom: typeof raw?.coverZoom === "number" && raw.coverZoom >= 1 ? raw.coverZoom : 1,
    createdAt: typeof raw?.createdAt === "number" ? raw.createdAt : Date.now(),
  };
}

function normalizeColumn(raw: any): Column {
  return {
    id: typeof raw?.id === "string" ? raw.id : uid(),
    title: typeof raw?.title === "string" ? raw.title : "Untitled",
    cards: Array.isArray(raw?.cards) ? raw.cards.map(normalizeCard) : [],
  };
}

function normalizeBoard(raw: any): Board {
  const now = Date.now();
  const createdAt = typeof raw?.createdAt === "number" ? raw.createdAt : now;
  return {
    id: typeof raw?.id === "string" ? raw.id : uid(),
    title: typeof raw?.title === "string" ? raw.title : "My Board",
    createdAt,
    updatedAt: typeof raw?.updatedAt === "number" ? raw.updatedAt : createdAt,
    columns: Array.isArray(raw?.columns) ? raw.columns.map(normalizeColumn) : [],
  };
}

function normalizeLabels(raw: any): Record<string, string> {
  const out = makeDefaultLabels();
  if (raw && typeof raw === "object") {
    for (const c of LABELS) if (typeof raw[c] === "string") out[c] = raw[c];
  }
  return out;
}

function normalizeArchived(raw: any): ArchivedCard[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((a: any) => ({
    card: normalizeCard(a?.card),
    boardId: typeof a?.boardId === "string" ? a.boardId : "",
    colId: typeof a?.colId === "string" ? a.colId : "",
    archivedAt: typeof a?.archivedAt === "number" ? a.archivedAt : Date.now(),
  }));
}

function normalizeWorkspace(raw: any): Workspace {
  const labels = normalizeLabels(raw?.labels);
  const archived = normalizeArchived(raw?.archived);
  // New format: { boards: [...] }
  if (Array.isArray(raw?.boards) && raw.boards.length) {
    const boards = raw.boards.map(normalizeBoard);
    const activeBoardId =
      typeof raw?.activeBoardId === "string" && boards.some((b: Board) => b.id === raw.activeBoardId)
        ? raw.activeBoardId
        : boards[0].id;
    return { version: 2, boards, activeBoardId, labels, archived };
  }
  // Old single-board format: { columns: [...] } -> wrap into one board
  if (Array.isArray(raw?.columns)) {
    const b = normalizeBoard({ ...raw, title: "My Board" });
    return { version: 2, boards: [b], activeBoardId: b.id, labels, archived };
  }
  return makeDefaultWorkspace();
}

// ── Joining the copies of two devices ──
// Every board, column and note as a row, so a note that was moved, archived or
// edited on one device is matched with itself wherever it now is.
function workspaceRows(ws: Workspace): Copy {
  const copy = emptyCopy();
  for (const { id, columns, ...board } of ws.boards) {
    const boardKey = addRow(copy, id, board, { under: "#boards" });
    for (const { id, cards, ...column } of columns) {
      const colKey = addRow(copy, id, column, { under: boardKey });
      for (const { id, ...card } of cards) addRow(copy, id, card, { under: colKey });
    }
  }
  for (const { card, ...from } of ws.archived) {
    const { id, ...rest } = card;
    addRow(copy, id, rest, { under: "#archived", ...from });
  }
  return copy;
}

/** A first board nobody has touched yet: every install starts with its own. */
function untouchedFirstBoard(board: Board): boolean {
  const plain = (b: Board) =>
    JSON.stringify([
      b.title,
      b.columns.map((c) => [c.title, c.cards.map((n) => [n.title, n.body, n.label, n.images.length])]),
    ]);
  return plain(board) === plain(makeFirstBoard());
}

/**
 * Two devices' workspaces in one. `base` is the one both started from, null
 * when that is not known, which keeps everything either side has.
 */
function joinWorkspaces(
  base: Workspace | null,
  mine: Workspace,
  theirs: Workspace,
  mineWins: boolean
): { workspace: Workspace; clashes: number } {
  let ours = mine;
  if (!base) {
    const known = new Set(theirs.boards.map((b) => b.id));
    ours = { ...mine, boards: mine.boards.filter((b) => known.has(b.id) || !untouchedFirstBoard(b)) };
  }
  const { copy, clashes } = joinCopies(
    base && workspaceRows(base),
    workspaceRows(ours),
    workspaceRows(theirs),
    {
      mineWins,
      quiet: ["coverX", "coverY", "coverZoom", "imageMeta", "orig", "size", "view", "createdAt"],
      latest: ["updatedAt"],
    }
  );
  const boards = rowsIn(copy, "#boards").map(([boardKey, board]) => ({
    id: idOf(boardKey),
    ...board.data,
    columns: rowsIn(copy, boardKey).map(([colKey, column]) => ({
      id: idOf(colKey),
      ...column.data,
      cards: rowsIn(copy, colKey).map(([key, card]) => ({ id: idOf(key), ...card.data })),
    })),
  }));
  const archived = rowsIn(copy, "#archived").map(([key, { data, place }]) => {
    const { under: _, ...from } = place;
    return { card: { id: idOf(key), ...data }, ...from };
  });
  const labels = { ...theirs.labels };
  for (const color of Object.keys(mine.labels)) {
    const changedThere = base && theirs.labels[color] !== base.labels[color];
    const changedHere = base ? mine.labels[color] !== base.labels[color] : mineWins;
    if (changedHere && (!changedThere || mineWins)) labels[color] = mine.labels[color];
  }
  const joined = { ...theirs, boards, archived, labels, activeBoardId: mine.activeBoardId };
  return { workspace: normalizeWorkspace(boards.length ? joined : theirs), clashes };
}

/**
 * A workspace written out the same way every time, to tell whether two copies
 * differ. Which board is open is each device's own business and left out.
 */
const canonText = (ws: Workspace) => JSON.stringify({ ...normalizeWorkspace(ws), activeBoardId: "" });

function parseWorkspace(text: string): Workspace | null {
  try {
    const raw = JSON.parse(text);
    return raw && typeof raw === "object" ? normalizeWorkspace(raw) : null;
  } catch {
    return null;
  }
}

type DragCard = { cardId: string; fromColId: string };
type DropTarget = { colId: string; beforeCardId: string | null };
// Live column drag: `from`/`to` are indices, `delta` is the lifted column's
// pixel offset, `slot` is one column-plus-gap width, `dropping` enables the
// settle transition on release.
type ColDrag = { from: number; to: number; delta: number; slot: number; dropping: boolean };
type CardView = "details" | "titles";
type CardMenu = { colId: string; card: Card; x: number; y: number };

export default function App() {
  const [workspace, setWorkspace] = useState<Workspace>(() => makeDefaultWorkspace());
  const [cardView, setCardView] = useState<CardView>(() =>
    localStorage.getItem("notestash.cardView") === "titles" ? "titles" : "details"
  );
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    localStorage.getItem("notestash.theme") === "light" ? "light" : "dark"
  );
  // Card whose copy button was just used, so it can show a tick briefly.
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyMenu, setCopyMenu] = useState<
    { card?: Card; col?: Column; x: number; y: number } | null
  >(null);
  // On an iPad 900 wide or more the boards stand beside the notes, as on the
  // Mac; narrower, and on every iPhone, they are a drawer over the notes.
  const [wideSide, setWideSide] = useState(sideBeside);
  const drawer = IS_PHONE && !wideSide;
  const [sidebarOpen, setSidebarOpen] = useState(
    () => (!IS_PHONE || sideBeside()) && localStorage.getItem("notestash.sidebar") !== "closed"
  );
  const [view, setView] = useState<"board" | "archive" | "danger">("board");
  const [showSettings, setShowSettings] = useState(false);
  const [showUsage, setShowUsage] = useState(
    () =>
      IS_PHONE
        ? localStorage.getItem("notestash.showUsage") === "1"
        : localStorage.getItem("notestash.showUsage") !== "0"
  );
  const [defaultColumns, setDefaultColumns] = useState(
    () => localStorage.getItem("notestash.defaultColumns") !== "0"
  );
  const [usage, setUsage] = useState<{ cpu: string; ram: string }>({ cpu: "", ram: "" });
  // What this app's own files take up. Not polled: it only moves when something
  // is written, so it is read at startup and after each save.
  const [cache, setCache] = useState<CacheSize | null>(null);
  // Every image that has never been compressed, already shrunk in memory so
  // Settings can say how much room it would give back before anything is
  // written. Worked out fresh each time Settings opens.
  const [compressPlan, setCompressPlan] = useState<
    "working" | { items: CompressItem[]; saved: number } | null
  >(null);
  const [compressing, setCompressing] = useState(false);
  const compressRun = useRef(0);
  const [showCache, setShowCache] = useState(false);
  const [sortMenu, setSortMenu] = useState(false);
  // Filters the sidebar's board list by name.
  const [boardQuery, setBoardQuery] = useState("");
  const [exportMenu, setExportMenu] = useState<{ x: number; y: number } | null>(null);
  const [dragBoardId, setDragBoardId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [editingBoardId, setEditingBoardId] = useState<string | null>(null);
  const [editingCard, setEditingCard] = useState<{ colId: string; card: Card } | null>(null);
  const [editingColId, setEditingColId] = useState<string | null>(null);
  const [adjustingCover, setAdjustingCover] = useState<{ colId: string; card: Card } | null>(null);
  const [cardMenu, setCardMenu] = useState<CardMenu | null>(null);
  const [confirmState, setConfirmState] = useState<
    { message: string; okLabel: string; resolve: (v: boolean) => void } | null
  >(null);
  const [dragCard, setDragCard] = useState<DragCard | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [dragGhost, setDragGhost] = useState<{ x: number; y: number; width: number } | null>(null);
  const [colDrag, setColDrag] = useState<ColDrag | null>(null);
  const [status, setStatus] = useState<string>("");
  const [statusBad, setStatusBad] = useState(false);
  // The Mac App Store's free trial and purchase (purchase.tsx).
  const purchase = usePurchase();

  // ── Account sync ──
  const [syncCode, setSyncCode] = useState("");
  const [syncEmail, setSyncEmail] = useState("");
  const [syncState, setSyncState] = useState<"off" | "idle" | "busy" | "failed">("off");
  const [accountBusy, setAccountBusy] = useState(false);
  // Shown once, the first time the app is opened, so nobody puts a month of
  // work in believing it is following them to their other machines.
  const [welcome, setWelcome] = useState(
    () => localStorage.getItem("notestash.seenWelcome") !== "1"
  );

  const loadedRef = useRef(false);
  // The same, as state: syncing waits for the saved boards to be on screen.
  const [loaded, setLoaded] = useState(false);
  // True once the saved boards were really read. A missing or damaged file is a
  // fresh start, never a sign that everything was deleted here.
  const hadFileRef = useRef(false);
  // What the board file holds (canonText), and the saves still on their way.
  const diskRef = useRef("");
  const writeChain = useRef<Promise<unknown>>(Promise.resolve());
  // When something was last changed here, to settle a field changed on both sides.
  const editedRef = useRef(0);
  // The server's own write time for the copy this device last saw.
  const serverStampRef = useRef(0);
  // The workspace both sides last agreed on (canonText), empty when not known.
  const lastSyncedRef = useRef("");
  // One upload or download at a time.
  const syncChain = useRef<Promise<void>>(Promise.resolve());
  const syncCodeRef = useRef("");
  syncCodeRef.current = syncCode;
  const workspaceRef = useRef<Workspace | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const colDragRef = useRef<ColDrag | null>(null);
  const colGeomRef = useRef<{ centers: number[]; slot: number; startX: number } | null>(null);
  const dropTargetRef = useRef<DropTarget | null>(null);
  const dragCardIdRef = useRef<string | null>(null);
  const cardPointerRef = useRef<{ x: number; y: number } | null>(null);
  const cardScrollRafRef = useRef<number | null>(null);
  // The floating card under the pointer. It is moved straight on the page every
  // pointer move; going through React state redrew the whole app each time,
  // which is what made it trail behind the mouse.
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const boardDraggedRef = useRef(false);

  const activeBoard =
    workspace.boards.find((b) => b.id === workspace.activeBoardId) ?? workspace.boards[0];
  const labels = workspace.labels;
  const archived = workspace.archived;

  // ── Load saved workspace on startup ──
  useEffect(() => {
    (async () => {
      try {
        const raw = await invoke<string>("load_board");
        if (raw && raw.trim()) {
          const saved = normalizeWorkspace(JSON.parse(raw));
          hadFileRef.current = true;
          diskRef.current = canonText(saved);
          workspaceRef.current = saved;
          setWorkspace(saved);
        }
      } catch {
        // not running under Tauri, or nothing saved yet — keep default
      } finally {
        loadedRef.current = true;
        setLoaded(true);
      }
    })();
  }, []);

  // ── How much room this app's own data takes ──
  const refreshCache = useCallback(() => {
    invoke<CacheSize>("cache_size")
      .then(setCache)
      .catch(() => {});
  }, []);
  useEffect(refreshCache, [refreshCache]);
  useEffect(() => {
    if (!showSettings) return;
    refreshCache();
    void planCompression();
  }, [showSettings, refreshCache]);

  // Write the boards out, one save at a time and in order. Answers whether they
  // reached the disk.
  const writeBoard = useCallback((ws: Workspace): Promise<boolean> => {
    const job = writeChain.current.then(async () => {
      try {
        await invoke("save_board", { data: JSON.stringify(ws) });
        diskRef.current = canonText(ws);
        return true;
      } catch (e) {
        if (String(e).includes(TRIAL_ENDED)) {
          window.dispatchEvent(new Event("notestash-trial-over"));
        }
        return false;
      }
    });
    writeChain.current = job;
    return job;
  }, []);

  // ── Autosave (debounced) whenever the workspace changes ──
  useEffect(() => {
    if (!loadedRef.current) return;
    const t = setTimeout(() => {
      // Images and PDFs are written elsewhere, but attaching one also changes
      // the board, so this one place covers every write.
      void writeBoard(workspace).then((ok) => ok && refreshCache());
    }, 300);
    return () => clearTimeout(t);
  }, [workspace, refreshCache, writeBoard]);

  // ── Remember small UI preferences across restarts ──
  useEffect(() => {
    localStorage.setItem("notestash.cardView", cardView);
  }, [cardView]);
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("notestash.theme", theme);
    // The Mac's title bar follows the app's theme, not the system's.
    if (isMac || IS_PHONE) invoke("set_window_theme", { theme }).catch(() => {});
  }, [theme]);

  // Going full screen on the Mac can leave the newly shown area unpainted
  // until something forces a redraw, so one is forced on every resize.
  useEffect(() => {
    if (!isMac) return;
    let queued = false;
    const onResize = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        const root = document.getElementById("root");
        if (root) {
          root.style.display = "none";
          void root.offsetHeight;
          root.style.display = "";
        }
        queued = false;
      });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    if (!drawer) localStorage.setItem("notestash.sidebar", sidebarOpen ? "open" : "closed");
  }, [sidebarOpen, drawer]);
  useEffect(() => {
    if (!IS_IOS) return;
    const onResize = () => {
      const wide = sideBeside();
      setWideSide((was) => {
        if (was !== wide) setSidebarOpen(wide && localStorage.getItem("notestash.sidebar") !== "closed");
        return wide;
      });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    localStorage.setItem("notestash.showUsage", showUsage ? "1" : "0");
  }, [showUsage]);
  useEffect(() => {
    localStorage.setItem("notestash.defaultColumns", defaultColumns ? "1" : "0");
  }, [defaultColumns]);

  // ── Live CPU / memory readout (only polled while it is on screen) ──
  useEffect(() => {
    if (!showUsage) {
      setUsage({ cpu: "", ram: "" });
      return;
    }
    let alive = true;
    const read = async () => {
      try {
        const [cpu, ram] = await invoke<[string, string]>("usage");
        if (alive) setUsage({ cpu, ram });
      } catch {
        if (alive) setUsage({ cpu: "n/a", ram: "n/a" });
      }
    };
    read();
    const t = setInterval(read, 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [showUsage]);

  // ── Close the card context menu on Escape ──
  useEffect(() => {
    if (!cardMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCardMenu(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cardMenu]);

  // Second argument marks a failure, which is shown in red with a cross rather
  // than green with a tick. Failures stay up longer: they are worth reading.
  const flash = useCallback((msg: string, bad = false) => {
    setStatus(msg);
    setStatusBad(bad);
    window.setTimeout(() => setStatus(""), bad ? 6000 : 2200);
  }, []);

  // ── Sync: push and pull the board's text ──
  workspaceRef.current = workspace;

  // Read the saved code and address back on startup.
  useEffect(() => {
    invoke<string>("sync_code").then(setSyncCode).catch(() => {});
    invoke<string>("sync_email").then(setSyncEmail).catch(() => {});
  }, []);

  const queueSync = useCallback((job: () => Promise<void>) => {
    syncChain.current = syncChain.current.then(job, job);
    return syncChain.current;
  }, []);

  /**
   * Note which workspace this device and the server last agreed on. It is kept
   * on disk, so that after a restart, or days offline, a change made here can
   * still be told from one made on another device. Only stored once the board
   * file holds this device's side: a newer note next to an older file would make
   * the missing part look deleted.
   */
  const rememberSync = useCallback(async (text: string, stamp: number, stored: boolean) => {
    serverStampRef.current = stamp;
    lastSyncedRef.current = text;
    if (!stored) return;
    await invoke("set_sync_base", { code: syncCodeRef.current, text, stamp }).catch(() => {});
  }, []);

  /**
   * Join the server's workspace with the one on screen. Whatever either device
   * added, changed, moved or deleted since they last agreed is kept. Only a
   * field changed on both has to lose one side; this device's copy is then
   * parked as a conflict file first. Returns true when this device had something
   * of its own to add.
   */
  const takeServerWorkspace = useCallback(
    async (theirs: Workspace, stamp: number): Promise<boolean> => {
      const mine = workspaceRef.current ?? theirs;
      const base = lastSyncedRef.current ? parseWorkspace(lastSyncedRef.current) : null;
      const { workspace: next, clashes } = joinWorkspaces(
        base,
        mine,
        theirs,
        editedRef.current > stamp
      );
      workspaceRef.current = next;
      setWorkspace(next);
      if (clashes > 0) {
        await invoke("park_conflict", { data: JSON.stringify(mine) }).catch(() => {});
      }
      const theirText = canonText(theirs);
      await rememberSync(theirText, stamp, await writeBoard(next));
      return canonText(next) !== theirText;
    },
    [rememberSync, writeBoard]
  );

  /** Fetch the boards from the server and join in whatever changed there. */
  const pullWorkspace = useCallback(
    (announce: boolean) =>
      queueSync(async () => {
        const code = syncCodeRef.current;
        if (!code) return;
        setSyncState("busy");
        try {
          const res = await fetch(`${SYNC_URL}?code=${code}`);
          if (res.status === 404) {
            // Nothing up there yet; the next save puts this device's board online.
            serverStampRef.current = 0;
            lastSyncedRef.current = "";
            await invoke("clear_sync_base").catch(() => {});
            setSyncState("idle");
            return;
          }
          if (!res.ok) throw new Error(String(res.status));
          const body = (await res.json()) as { data: string; updatedAt: number };
          if (code !== syncCodeRef.current) return;
          if (body.updatedAt !== serverStampRef.current) {
            const theirs = parseWorkspace(body.data);
            if (!theirs) throw new Error("unreadable");
            const theirText = canonText(theirs);
            const mine = workspaceRef.current ? canonText(workspaceRef.current) : "";
            if (theirText === lastSyncedRef.current || theirText === mine) {
              await writeChain.current;
              await rememberSync(theirText, body.updatedAt, diskRef.current === mine);
            } else {
              const added = await takeServerWorkspace(theirs, body.updatedAt);
              if (added) flash("Joined with the changes from your other device");
              else if (announce) flash("Brought down from your other device");
            }
          }
          setSyncState("idle");
        } catch {
          setSyncState("failed");
        }
      }),
    [queueSync, rememberSync, takeServerWorkspace, flash]
  );

  /**
   * Send the boards up when they differ from what the server last had. A refusal
   * means another device got there first: its boards are joined with these, and
   * the two together go up.
   */
  const pushWorkspace = useCallback(
    () =>
      queueSync(async () => {
        const code = syncCodeRef.current;
        if (!code || !loadedRef.current) return;
        for (let attempt = 0; attempt < 4; attempt++) {
          const data = workspaceRef.current;
          if (!data) return;
          const mine = canonText(data);
          if (mine === lastSyncedRef.current) {
            setSyncState("idle");
            return;
          }
          setSyncState("busy");
          try {
            // Whether the file already holds what is about to go up.
            await writeChain.current;
            const stored = diskRef.current === mine;
            const res = await fetch(SYNC_URL, {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                code,
                data: JSON.stringify(data),
                base: serverStampRef.current,
              }),
            });
            if (code !== syncCodeRef.current) return;
            if (res.status === 409) {
              const body = (await res.json()) as { data: string; updatedAt: number };
              const theirs = parseWorkspace(body.data);
              if (!theirs) throw new Error("unreadable");
              const theirText = canonText(theirs);
              if (theirText === mine) {
                // The server already has exactly this.
                await rememberSync(theirText, body.updatedAt, stored);
              } else if (theirText === lastSyncedRef.current) {
                // Only the write time moved; nothing else changed there.
                serverStampRef.current = body.updatedAt;
              } else {
                const added = await takeServerWorkspace(theirs, body.updatedAt);
                flash(
                  added
                    ? "Joined with the changes from your other device"
                    : "Brought down from your other device"
                );
              }
              continue;
            }
            if (!res.ok) throw new Error(String(res.status));
            const body = (await res.json()) as { updatedAt: number };
            await rememberSync(mine, body.updatedAt, stored);
            setSyncState("idle");
            return;
          } catch {
            // Offline, or the service is down. The board is safe on this device
            // and goes up the next time something changes.
            setSyncState("failed");
            return;
          }
        }
        // Another device kept saving in between; the next change tries again.
        setSyncState("failed");
      }),
    [queueSync, rememberSync, takeServerWorkspace, flash]
  );

  // Signing in, or opening the app already signed in, starts by joining
  // whatever the other devices have done. The copy both sides last agreed on
  // comes off the disk first: without it a change made here while the app was
  // closed or offline looks the same as one the server has not got rid of.
  useEffect(() => {
    if (!syncCode || !loaded) {
      if (!syncCode) setSyncState("off");
      return;
    }
    void queueSync(async () => {
      serverStampRef.current = 0;
      lastSyncedRef.current = "";
      if (!hadFileRef.current) return;
      const base = await invoke<{ text: string; stamp: number; edited: number }>("sync_base", {
        code: syncCode,
      }).catch(() => null);
      if (!base) return;
      editedRef.current = Math.max(editedRef.current, base.edited);
      const agreed = base.text ? parseWorkspace(base.text) : null;
      if (!agreed) return;
      serverStampRef.current = base.stamp;
      lastSyncedRef.current = canonText(agreed);
    });
    pullWorkspace(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncCode, loaded]);

  // Uploading waits longer than saving to disk, so a burst of typing becomes
  // one upload rather than dozens.
  useEffect(() => {
    if (!loadedRef.current || !syncCode) return;
    if (canonText(workspace) !== lastSyncedRef.current) editedRef.current = Date.now();
    const id = window.setTimeout(pushWorkspace, 4000);
    return () => window.clearTimeout(id);
  }, [workspace, syncCode, pushWorkspace]);

  // Send up when the window loses focus or closes, take down when it returns.
  useEffect(() => {
    if (!syncCode) return;
    const onBlur = () => {
      pushWorkspace();
    };
    const onFocus = () => pullWorkspace(true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener("beforeunload", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("beforeunload", onBlur);
    };
  }, [syncCode, pushWorkspace, pullWorkspace]);

  // Apply an update to whichever board is currently active.
  const updateActiveBoard = (updater: (b: Board) => Board) =>
    setWorkspace((ws) => ({
      ...ws,
      boards: ws.boards.map((b) =>
        b.id === ws.activeBoardId ? { ...updater(b), updatedAt: Date.now() } : b
      ),
    }));

  // ── Account: sign up, sign in, confirm, reset, sign out, delete ──
  const useAccount = async (
    action: "signup" | "login",
    email: string,
    password: string
  ): Promise<boolean | "verify"> => {
    const address = email.trim().toLowerCase();
    if (!address.includes("@") || !address.includes(".")) {
      flash("That email address does not look right", true);
      return false;
    }
    if (password.length < 8) {
      flash("Use at least 8 characters for the password", true);
      return false;
    }
    setAccountBusy(true);
    try {
      const { code } = await accountCall(action, {
        email: address,
        key: await passwordKey(address, password),
      });
      if (action === "signup") {
        flash("Check your email for a code to confirm this address");
        return "verify";
      }
      if (!code) throw new Error("The service sent nothing back");
      await invoke("set_sync_code", { code });
      await invoke("set_sync_email", { email: address });
      setSyncCode(code);
      setSyncEmail(address);
      flash("Signed in, fetching your boards");
      return true;
    } catch (e) {
      if ((e as Error & { needsVerify?: boolean }).needsVerify) {
        flash(e instanceof Error ? e.message : "Verify the address first", true);
        return "verify";
      }
      flash(e instanceof Error ? e.message : "Could not reach the sync service", true);
      return false;
    } finally {
      setAccountBusy(false);
    }
  };

  const verifyAccount = async (email: string, token: string) => {
    const address = email.trim().toLowerCase();
    if (!/^[0-9]{6}$/.test(token.trim())) {
      flash("The code from the email is six digits", true);
      return false;
    }
    setAccountBusy(true);
    try {
      const { code } = await accountCall("verify", {
        email: address,
        token: token.trim(),
      });
      if (!code) throw new Error("The service sent nothing back");
      await invoke("set_sync_code", { code });
      await invoke("set_sync_email", { email: address });
      setSyncCode(code);
      setSyncEmail(address);
      flash("Address confirmed, sync on");
      return true;
    } catch (e) {
      flash(e instanceof Error ? e.message : "Could not reach the sync service", true);
      return false;
    } finally {
      setAccountBusy(false);
    }
  };

  // Sends another confirmation code. The service answers the same whether the
  // address is waiting, already confirmed or unknown, so the wording here has
  // to be just as careful.
  const resendCode = async (email: string) => {
    const address = email.trim().toLowerCase();
    if (!address.includes("@") || !address.includes(".")) {
      flash("That email address does not look right", true);
      return false;
    }
    setAccountBusy(true);
    try {
      await accountCall("resend", { email: address });
      return true;
    } catch (e) {
      flash(e instanceof Error ? e.message : "Could not reach the sync service", true);
      return false;
    } finally {
      setAccountBusy(false);
    }
  };

  const forgotPassword = async (email: string) => {
    const address = email.trim().toLowerCase();
    if (!address.includes("@")) {
      flash("That email address does not look right", true);
      return false;
    }
    setAccountBusy(true);
    try {
      await accountCall("forgot", { email: address });
      flash("If that address has an account, a code is on its way");
      return true;
    } catch (e) {
      flash(e instanceof Error ? e.message : "Could not reach the sync service", true);
      return false;
    } finally {
      setAccountBusy(false);
    }
  };

  const resetPassword = async (email: string, token: string, password: string) => {
    const address = email.trim().toLowerCase();
    if (!/^[0-9]{6}$/.test(token.trim())) {
      flash("The code from the email is six digits", true);
      return false;
    }
    if (password.length < 8) {
      flash("Use at least 8 characters for the password", true);
      return false;
    }
    setAccountBusy(true);
    try {
      const { code } = await accountCall("reset", {
        email: address,
        token: token.trim(),
        key: await passwordKey(address, password),
      });
      if (!code) throw new Error("The service sent nothing back");
      await invoke("set_sync_code", { code });
      await invoke("set_sync_email", { email: address });
      setSyncCode(code);
      setSyncEmail(address);
      flash("Password set, sync on");
      return true;
    } catch (e) {
      flash(e instanceof Error ? e.message : "Could not reach the sync service", true);
      return false;
    } finally {
      setAccountBusy(false);
    }
  };

  const signOut = async () => {
    if (
      !(await confirmDelete(
        "Sign out on this device? Your boards and notes stay here, and the copy on the server is left alone so your other devices keep working. Sign in again to pick it back up.",
        "Sign out"
      ))
    )
      return;
    await invoke("set_sync_code", { code: "" }).catch(() => {});
    await invoke("set_sync_email", { email: "" }).catch(() => {});
    setSyncCode("");
    setSyncEmail("");
    await invoke("clear_sync_base").catch(() => {});
    serverStampRef.current = 0;
    lastSyncedRef.current = "";
    flash("Signed out on this device");
  };

  // Fire and forget: the confirm dialog's Cancel path never runs the action, so
  // wrapping this in a promise would leak one every time somebody backs out.
  const deleteAccount = (password: string) => {
    if (!syncEmail) return;
    if (password.length < 8) {
      flash("Type your password to confirm", true);
      return;
    }
    void (async () => {
      if (
        !(await confirmDelete(
          `Delete the account for ${syncEmail}? The copy of your boards kept for it is deleted from the server, and your other devices stop syncing. Your boards and notes stay on this ${IS_PHONE ? "device" : "computer"}. This cannot be undone.`,
          "Delete account"
        ))
      )
        return;
      setAccountBusy(true);
      try {
        await accountCall("delete", {
          email: syncEmail,
          key: await passwordKey(syncEmail, password),
        });
        await invoke("set_sync_code", { code: "" }).catch(() => {});
        await invoke("set_sync_email", { email: "" }).catch(() => {});
        setSyncCode("");
        setSyncEmail("");
        await invoke("clear_sync_base").catch(() => {});
        serverStampRef.current = 0;
        lastSyncedRef.current = "";
        flash("Account deleted");
      } catch (e) {
        flash(e instanceof Error ? e.message : "Could not reach the sync service", true);
      } finally {
        setAccountBusy(false);
      }
    })();
  };

  const dismissWelcome = () => {
    localStorage.setItem("notestash.seenWelcome", "1");
    setWelcome(false);
  };

  // ── The Google Play build's phone layout (android.tsx, android.css) ──
  // The store's notes (Restore Purchases and the rest) go only in the note at
  // the bottom: the shared status line is also the account box's message,
  // where "Can't connect to Google Play" would sit under Sign in.
  const [storeNote, setStoreNote] = useState<{ text: string; bad: boolean } | null>(null);
  const storeSay = useCallback((text: string, bad = false) => {
    setStoreNote({ text, bad });
    window.setTimeout(() => setStoreNote((n) => (n && n.text === text ? null : n)), bad ? 6000 : 2200);
  }, []);
  const gp = useGooglePlay(storeSay);
  // The column on screen: one column to a page, swiped sideways.
  const [aCol, setACol] = useState(0);
  const [aSheet, setASheet] = useState<null | "options" | "add" | "search">(null);
  // Naming a column: a new one (colId null) or one being renamed.
  const [aName, setAName] = useState<{ colId: string | null; value: string } | null>(null);
  const [aNew, setANew] = useState({ title: "", body: "" });
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const aSwipe = useRef<{ x: number; y: number } | null>(null);
  const aPageTurnRef = useRef(0);
  const aGoTo = (i: number, smooth = true) => {
    const board = boardRef.current;
    if (!board) return;
    board.scrollTo({ left: i * board.clientWidth, behavior: smooth ? "smooth" : "auto" });
  };
  const aOnScroll = () => {
    const board = boardRef.current;
    if (!board || board.clientWidth === 0) return;
    const i = Math.round(board.scrollLeft / board.clientWidth);
    setACol((cur) => (cur === i ? cur : i));
  };
  // The open column's tab stays in view.
  useEffect(() => {
    const strip = tabsRef.current;
    const tab = strip?.children[aCol] as HTMLElement | undefined;
    if (!strip || !tab) return;
    const left = tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2;
    strip.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
  }, [aCol]);
  // Another board opens on its first column.
  useEffect(() => {
    if (!IS_PHONE) return;
    setACol(0);
    boardRef.current?.scrollTo({ left: 0 });
  }, [workspace.activeBoardId, view]);
  // Back closes what is open, whatever opened last first.
  useBack(drawer && sidebarOpen, () => setSidebarOpen(false));
  useBack(view !== "board", () => setView("board"));
  useBack(aSheet !== null, () => {
    if (aSheet === "search") setQuery("");
    setASheet(null);
  });
  useBack(aName !== null, () => setAName(null));
  useBack(showSettings, () => setShowSettings(false));
  useBack(showCache, () => setShowCache(false));
  useBack(sortMenu, () => setSortMenu(false));
  useBack(welcome, dismissWelcome);

  // ── Label definitions (shared across all boards) ──
  const renameLabel = (color: string, name: string) =>
    setWorkspace((ws) => ({ ...ws, labels: { ...ws.labels, [color]: name } }));

  // ── Board operations (sidebar) ──
  const aSaveName = () => {
    if (!aName) return;
    const title = aName.value.trim() || "Untitled";
    if (aName.colId) renameColumn(aName.colId, title);
    else {
      revealRef.current = "end";
      updateActiveBoard((b) => ({
        ...b,
        columns: [...b.columns, { id: uid(), title, cards: [] }],
      }));
    }
    setAName(null);
  };

  const addBoard = () => {
    const b = makeNewBoard("New Board", defaultColumns);
    setWorkspace((ws) => ({ ...ws, boards: [...ws.boards, b], activeBoardId: b.id }));
    setEditingBoardId(b.id);
    setView("board");
  };

  const renameBoard = (id: string, title: string) =>
    setWorkspace((ws) => ({
      ...ws,
      boards: ws.boards.map((b) => (b.id === id ? { ...b, title, updatedAt: Date.now() } : b)),
    }));

  // Reorder the sidebar list by dropping one board onto another's slot.
  const moveBoardOnto = (dragId: string, overId: string) =>
    setWorkspace((ws) => {
      const from = ws.boards.findIndex((b) => b.id === dragId);
      const to = ws.boards.findIndex((b) => b.id === overId);
      if (from < 0 || to < 0 || from === to) return ws;
      const boards = [...ws.boards];
      const [moved] = boards.splice(from, 1);
      boards.splice(to, 0, moved);
      return { ...ws, boards };
    });

  const sortBoards = (by: "name" | "created" | "changed") =>
    setWorkspace((ws) => ({
      ...ws,
      boards: [...ws.boards].sort((a, b) =>
        by === "name"
          ? a.title.localeCompare(b.title, undefined, { sensitivity: "base" })
          : by === "created"
            ? a.createdAt - b.createdAt
            : b.updatedAt - a.updatedAt
      ),
    }));

  // Hold a board and move it; a plain click still selects it.
  const startBoardDrag = (e: ReactPointerEvent, id: string) => {
    if (e.button !== 0) return;
    boardDraggedRef.current = false;
    if ((e.target as HTMLElement).closest("button, input")) return;
    const startY = e.clientY;
    let started = false;

    const onMove = (ev: PointerEvent) => {
      if (!started) {
        if (Math.abs(ev.clientY - startY) < 5) return;
        started = true;
        boardDraggedRef.current = true;
        setDragBoardId(id);
      }
      const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const overId = el?.closest<HTMLElement>("[data-board-id]")?.getAttribute("data-board-id");
      if (overId && overId !== id) moveBoardOnto(id, overId);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDragBoardId(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // In-app themed confirmation. Returns a promise that resolves when the user
  // picks an option (window.confirm and the native dialog don't fit the theme).
  const confirmDelete = (message: string, okLabel = "Delete") =>
    new Promise<boolean>((resolve) => setConfirmState({ message, okLabel, resolve }));

  const deleteBoard = async (id: string) => {
    if (workspace.boards.length <= 1) {
      flash("Can't delete your only board", true);
      return;
    }
    const b = workspace.boards.find((x) => x.id === id);
    if (!b) return;
    if (!(await confirmDelete(`Delete board "${b.title}" and all its notes?`))) return;
    setWorkspace((ws) => {
      const boards = ws.boards.filter((x) => x.id !== id);
      const activeBoardId = ws.activeBoardId === id ? boards[0].id : ws.activeBoardId;
      return { ...ws, boards, activeBoardId };
    });
  };

  const selectBoard = (id: string) => {
    setWorkspace((ws) => ({ ...ws, activeBoardId: id }));
    setView("board");
    if (drawer) setSidebarOpen(false);
  };

  // ── Column operations (on the active board) ──
  // What to bring into view once the board has redrawn: a column just added
  // sits off to the right, a note just added sits at the bottom of its column.
  const revealRef = useRef<"end" | { colId: string } | null>(null);
  useEffect(() => {
    const want = revealRef.current;
    if (!want) return;
    revealRef.current = null;
    // A frame later, so the composer has folded back up and the column is its
    // final height before measuring how far down to go.
    requestAnimationFrame(() => {
      const board = boardRef.current;
      if (!board) return;
      if (want === "end") {
        board.scrollTo({ left: board.scrollWidth, behavior: "smooth" });
        return;
      }
      const cards = board.querySelector<HTMLElement>(
        `.column[data-col-id="${CSS.escape(want.colId)}"] .cards`
      );
      cards?.scrollTo({ top: cards.scrollHeight, behavior: "smooth" });
    });
  }, [workspace]);

  const addColumn = () => {
    revealRef.current = "end";
    updateActiveBoard((b) => ({
      ...b,
      columns: [...b.columns, { id: uid(), title: "New column", cards: [] }],
    }));
  };

  const renameColumn = (colId: string, title: string) =>
    updateActiveBoard((b) => ({
      ...b,
      columns: b.columns.map((c) => (c.id === colId ? { ...c, title } : c)),
    }));

  const deleteColumn = async (colId: string) => {
    const col = activeBoard.columns.find((c) => c.id === colId);
    if (col && col.cards.length > 0) {
      if (!(await confirmDelete(`Delete "${col.title}" and its ${col.cards.length} note(s)?`))) return;
    }
    updateActiveBoard((b) => ({ ...b, columns: b.columns.filter((c) => c.id !== colId) }));
  };

  const moveColumnIndex = (from: number, to: number) =>
    updateActiveBoard((b) => {
      if (from === to) return b;
      const cols = [...b.columns];
      const [moved] = cols.splice(from, 1);
      cols.splice(to, 0, moved);
      return { ...b, columns: cols };
    });

  // Animate an arrow-button reorder with the same slide as a drag.
  const animateColMove = (from: number, to: number) => {
    if (colDrag) return; // a move is already animating
    const boardEl = boardRef.current;
    if (!boardEl || to < 0) return;
    const cols = Array.from(boardEl.querySelectorAll<HTMLElement>(".column"));
    if (to >= cols.length) return;
    const centers = cols.map((c) => {
      const r = c.getBoundingClientRect();
      return r.left + r.width / 2;
    });
    const slot =
      centers.length > 1
        ? (centers[centers.length - 1] - centers[0]) / (centers.length - 1)
        : cols[0].getBoundingClientRect().width + 14;
    setColDrag({ from, to, delta: centers[to] - centers[from], slot, dropping: true });
    window.setTimeout(() => {
      moveColumnIndex(from, to);
      setColDrag(null);
    }, 190);
  };

  // ── Live column drag: the grabbed column lifts and follows the cursor,
  //    the others slide aside as it crosses their midpoints. ──
  const startColDrag = (e: ReactPointerEvent, from: number, colId: string) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest("button, input")) return; // header buttons / rename
    const titleClick = !!target.closest(".column-title");
    const boardEl = boardRef.current;
    if (!boardEl) return;
    const cols = Array.from(boardEl.querySelectorAll<HTMLElement>(".column"));
    if (cols.length === 0) return;
    const centers = cols.map((c) => {
      const r = c.getBoundingClientRect();
      return r.left + r.width / 2;
    });
    const slot =
      centers.length > 1
        ? (centers[centers.length - 1] - centers[0]) / (centers.length - 1)
        : cols[0].getBoundingClientRect().width + 14;
    colGeomRef.current = { centers, slot, startX: e.clientX };

    let started = false;
    const onMove = (ev: PointerEvent) => {
      const g = colGeomRef.current;
      if (!g) return;
      const delta = ev.clientX - g.startX;
      if (!started) {
        if (Math.abs(delta) < 4) return; // ignore a plain click
        started = true;
      }
      const draggedCenter = g.centers[from] + delta;
      let to = Math.round((draggedCenter - g.centers[0]) / g.slot);
      to = Math.max(0, Math.min(g.centers.length - 1, to));
      const next: ColDrag = { from, to, delta, slot: g.slot, dropping: false };
      colDragRef.current = next;
      setColDrag(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      const g = colGeomRef.current;
      const cur = colDragRef.current;
      if (!started || !g || !cur) {
        setColDrag(null);
        colDragRef.current = null;
        colGeomRef.current = null;
        if (!started && titleClick) setEditingColId(colId); // plain click on title = rename
        return;
      }
      // Glide the lifted column into its target slot, then commit the reorder.
      const restDelta = g.centers[cur.to] - g.centers[from];
      setColDrag({ ...cur, delta: restDelta, dropping: true });
      window.setTimeout(() => {
        moveColumnIndex(cur.from, cur.to);
        setColDrag(null);
        colDragRef.current = null;
        colGeomRef.current = null;
      }, 190);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };

  // Transform applied to each column while a column drag is in progress.
  const columnStyle = (i: number): CSSProperties | undefined => {
    if (!colDrag) return undefined;
    const { from, to, delta, slot, dropping } = colDrag;
    if (i === from) {
      return {
        transform: `translateX(${delta}px)`,
        transition: dropping ? "transform 170ms ease" : "none",
        zIndex: 50,
        position: "relative",
      };
    }
    let shift = 0;
    if (to > from && i > from && i <= to) shift = -slot;
    else if (to < from && i >= to && i < from) shift = slot;
    return { transform: `translateX(${shift}px)`, transition: "transform 170ms ease" };
  };

  // Click-and-hold any empty area of the board to scroll it left/right.
  const onPanStart = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    const el = e.target as HTMLElement;
    if (el.closest(".card, .column-head, button, input, textarea, a")) return;
    const boardEl = boardRef.current;
    if (!boardEl) return;
    const startX = e.clientX;
    const startScroll = boardEl.scrollLeft;
    boardEl.classList.add("is-panning");
    const onMove = (ev: MouseEvent) => {
      boardEl.scrollLeft = startScroll - (ev.clientX - startX);
    };
    const onUp = () => {
      boardEl.classList.remove("is-panning");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  // ── Card operations (on the active board) ──
  const addCard = (colId: string, title: string, body: string) => {
    const t = title.trim();
    if (!t) return;
    revealRef.current = { colId };
    const card: Card = {
      id: uid(),
      title: t,
      body: body.trim(),
      label: "",
      images: [],
      coverX: 50,
      coverY: 50,
      coverZoom: 1,
      createdAt: Date.now(),
    };
    updateActiveBoard((b) => ({
      ...b,
      columns: b.columns.map((c) => (c.id === colId ? { ...c, cards: [...c.cards, card] } : c)),
    }));
  };

  const saveCard = (colId: string, updated: Card) =>
    updateActiveBoard((b) => ({
      ...b,
      columns: b.columns.map((c) =>
        c.id === colId
          ? { ...c, cards: c.cards.map((cd) => (cd.id === updated.id ? updated : cd)) }
          : c
      ),
    }));

  const setCardLabel = (colId: string, card: Card, color: string) =>
    saveCard(colId, { ...card, label: color });

  const setCardNoteView = (colId: string, card: Card, view: CardView) =>
    saveCard(colId, { ...card, view });

  // Copy a note's text to the clipboard: the title alone, or title + details.
  const copyCardToClipboard = async (card: Card, mode: "title" | "both") => {
    const text =
      mode === "title"
        ? card.title.trim()
        : [card.title, bodyToText(card.body)].map((s) => s.trim()).filter(Boolean).join("\n\n");
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for webviews where the async clipboard API is unavailable.
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch {
        // nothing else to try
      }
      document.body.removeChild(ta);
    }
    setCopiedId(card.id);
    window.setTimeout(() => setCopiedId((id) => (id === card.id ? null : id)), 1200);
  };

  const deleteCard = (colId: string, cardId: string) => {
    const card = activeBoard.columns.find((c) => c.id === colId)?.cards.find((cd) => cd.id === cardId);
    card?.images.forEach((f) => invoke("delete_image", { fileName: f }).catch(() => {}));
    card?.files?.forEach((f) => invoke("delete_file", { fileName: f.name }).catch(() => {}));
    updateActiveBoard((b) => ({
      ...b,
      columns: b.columns.map((c) =>
        c.id === colId ? { ...c, cards: c.cards.filter((cd) => cd.id !== cardId) } : c
      ),
    }));
  };

  // ── Archive (soft delete): move a note off the board into the bin ──
  const archiveCard = (colId: string, card: Card) =>
    setWorkspace((ws) => {
      const boards = ws.boards.map((b) =>
        b.id === ws.activeBoardId
          ? {
              ...b,
              columns: b.columns.map((c) =>
                c.id === colId ? { ...c, cards: c.cards.filter((cd) => cd.id !== card.id) } : c
              ),
            }
          : b
      );
      const entry: ArchivedCard = { card, boardId: ws.activeBoardId, colId, archivedAt: Date.now() };
      return { ...ws, boards, archived: [entry, ...ws.archived] };
    });

  // Restore a note to its original board/column (or the first one if that's gone).
  const restoreCard = (cardId: string) =>
    setWorkspace((ws) => {
      const entry = ws.archived.find((a) => a.card.id === cardId);
      if (!entry) return ws;
      const archivedRest = ws.archived.filter((a) => a.card.id !== cardId);
      const boards = ws.boards.map((b) => ({
        ...b,
        columns: b.columns.map((c) => ({ ...c, cards: [...c.cards] })),
      }));
      const board = boards.find((b) => b.id === entry.boardId) ?? boards[0];
      if (!board || board.columns.length === 0) return { ...ws, archived: archivedRest };
      const col = board.columns.find((c) => c.id === entry.colId) ?? board.columns[0];
      col.cards.push(entry.card);
      return { ...ws, boards, archived: archivedRest };
    });

  const deleteArchived = async (cardId: string, title: string) => {
    if (!(await confirmDelete(`Permanently delete ${title ? `"${title}"` : "this note"}? This can't be undone.`)))
      return;
    const entry = workspace.archived.find((a) => a.card.id === cardId);
    entry?.card.images.forEach((f) => invoke("delete_image", { fileName: f }).catch(() => {}));
    entry?.card.files?.forEach((f) => invoke("delete_file", { fileName: f.name }).catch(() => {}));
    setWorkspace((ws) => ({ ...ws, archived: ws.archived.filter((a) => a.card.id !== cardId) }));
  };

  // ── Danger Zone ──
  const allImageNames = (): string[] => {
    const names: string[] = [];
    for (const b of workspace.boards)
      for (const c of b.columns) for (const cd of c.cards) names.push(...cd.images);
    for (const a of workspace.archived) names.push(...a.card.images);
    return names;
  };

  const deleteAllImages = async () => {
    const n = allImageNames().length;
    if (n === 0) {
      flash("No images to delete");
      return;
    }
    if (
      !(await confirmDelete(
        `Delete all ${n} image${n === 1 ? "" : "s"} from every note on every board? The notes themselves stay. This can't be undone.`,
        "Delete images"
      ))
    )
      return;
    allImageNames().forEach((f) => invoke("delete_image", { fileName: f }).catch(() => {}));
    imageUrlCache.clear();
    const stripImages = (cd: Card): Card => ({
      ...cd,
      images: [],
      coverX: 50,
      coverY: 50,
      coverZoom: 1,
    });
    setWorkspace((ws) => ({
      ...ws,
      boards: ws.boards.map((b) => ({
        ...b,
        columns: b.columns.map((c) => ({ ...c, cards: c.cards.map(stripImages) })),
      })),
      archived: ws.archived.map((a) => ({ ...a, card: stripImages(a.card) })),
    }));
    flash("All images deleted");
  };

  // Which images have never been compressed, and what compressing them would
  // save. Each one is actually shrunk here, in memory, since that is the only
  // way to know the real figure; the result is kept so the button is instant.
  const planCompression = async () => {
    const run = ++compressRun.current;
    const cards: Card[] = [];
    for (const b of workspace.boards) for (const c of b.columns) cards.push(...c.cards);
    for (const a of workspace.archived) cards.push(a.card);
    const todo: string[] = [];
    for (const cd of cards) {
      for (const f of cd.images) {
        const m = cd.imageMeta?.[f];
        if (m && m.size < m.orig) continue; // shrunk already
        todo.push(f);
      }
    }
    if (todo.length === 0) {
      setCompressPlan({ items: [], saved: 0 });
      return;
    }
    setCompressPlan("working");
    const items: CompressItem[] = [];
    for (const fileName of todo) {
      try {
        const b64 = await invoke<string>("load_image", { fileName });
        const blob = await (await fetch(`data:${mimeFromName(fileName)};base64,${b64}`)).blob();
        const small = await compressImage(blob);
        if (small.size < blob.size) {
          items.push({ fileName, origSize: blob.size, newSize: small.size, blob: small });
        }
      } catch {
        // an unreadable file is simply left out
      }
      if (run !== compressRun.current) return; // Settings closed and reopened
    }
    setCompressPlan({
      items,
      saved: items.reduce((sum, it) => sum + it.origSize - it.newSize, 0),
    });
  };

  const compressAllImages = async () => {
    if (!compressPlan || compressPlan === "working" || compressPlan.items.length === 0) return;
    setCompressing(true);
    const renamed = new Map<string, { to: string; orig: number; size: number }>();
    for (const it of compressPlan.items) {
      try {
        const newName = `${uid()}.jpg`;
        await invoke("save_image", { fileName: newName, dataBase64: await blobToBase64(it.blob) });
        await invoke("delete_image", { fileName: it.fileName }).catch(() => {});
        imageUrlCache.delete(it.fileName);
        renamed.set(it.fileName, { to: newName, orig: it.origSize, size: it.newSize });
      } catch {
        // keep the original of anything that fails to write
      }
    }
    const swap = (cd: Card): Card => {
      if (!cd.images.some((f) => renamed.has(f))) return cd;
      const meta = { ...(cd.imageMeta ?? {}) };
      const images = cd.images.map((f) => {
        const r = renamed.get(f);
        if (!r) return f;
        delete meta[f];
        meta[r.to] = { orig: r.orig, size: r.size };
        return r.to;
      });
      return { ...cd, images, imageMeta: meta };
    };
    setWorkspace((ws) => ({
      ...ws,
      boards: ws.boards.map((b) => ({
        ...b,
        columns: b.columns.map((c) => ({ ...c, cards: c.cards.map(swap) })),
      })),
      archived: ws.archived.map((a) => ({ ...a, card: swap(a.card) })),
    }));
    const saved = [...renamed.values()].reduce((sum, r) => sum + r.orig - r.size, 0);
    setCompressPlan({ items: [], saved: 0 });
    setCompressing(false);
    flash(`${renamed.size} image${renamed.size === 1 ? "" : "s"} compressed, ${formatBytes(saved)} saved`);
  };

  const deleteEverything = async () => {
    if (
      !(await confirmDelete(
        `Reset ${BRAND} and delete EVERYTHING - all boards, columns, notes, labels, and images? This cannot be undone.`,
        "Delete everything"
      ))
    )
      return;
    allImageNames().forEach((f) => invoke("delete_image", { fileName: f }).catch(() => {}));
    for (const b of workspace.boards)
      for (const c of b.columns)
        for (const cd of c.cards)
          cd.files?.forEach((f) => invoke("delete_file", { fileName: f.name }).catch(() => {}));
    for (const a of workspace.archived)
      a.card.files?.forEach((f) => invoke("delete_file", { fileName: f.name }).catch(() => {}));
    imageUrlCache.clear();
    setWorkspace(makeDefaultWorkspace());
    setView("board");
    flash("Everything reset");
  };

  const moveCard = (
    cardId: string,
    fromColId: string,
    toColId: string,
    beforeCardId: string | null
  ) =>
    updateActiveBoard((b) => {
      const cols = b.columns.map((c) => ({ ...c, cards: [...c.cards] }));
      const from = cols.find((c) => c.id === fromColId);
      const to = cols.find((c) => c.id === toColId);
      if (!from || !to) return b;
      const card = from.cards.find((cd) => cd.id === cardId);
      if (!card) return b;
      from.cards = from.cards.filter((cd) => cd.id !== cardId);
      const target = from === to ? from.cards : to.cards;
      const idx = beforeCardId ? target.findIndex((cd) => cd.id === beforeCardId) : -1;
      if (idx < 0) target.push(card);
      else target.splice(idx, 0, card);
      if (from !== to) to.cards = target;
      return { ...b, columns: cols };
    });

  const findCard = (colId: string, cardId: string): Card | null =>
    activeBoard.columns.find((c) => c.id === colId)?.cards.find((cd) => cd.id === cardId) ?? null;

  // Duplicate a note right below the original: title, body, label, cover framing,
  // and its images (each image is copied to a new file so the two are independent).
  const duplicateCard = async (colId: string, card: Card) => {
    const newImages: string[] = [];
    const newMeta: Record<string, { orig: number; size: number }> = {};
    for (const fileName of card.images) {
      const ext = fileName.split(".").pop() || "png";
      const newName = `${uid()}.${ext}`;
      try {
        const b64 = await invoke<string>("load_image", { fileName });
        await invoke("save_image", { fileName: newName, dataBase64: b64 });
        newImages.push(newName);
        const m = card.imageMeta?.[fileName];
        if (m) newMeta[newName] = { ...m };
      } catch {
        // skip an image that fails to copy
      }
    }
    // Copy each PDF too, so deleting one note never removes the other's file.
    const newFiles: NoteFile[] = [];
    for (const f of card.files ?? []) {
      const newName = `${uid()}.pdf`;
      try {
        const source = await invoke<string>("file_path", { fileName: f.name });
        await invoke("attach_file", { source, fileName: newName });
        newFiles.push({ name: newName, label: f.label });
      } catch {
        // skip a file that fails to copy
      }
    }
    const copy: Card = {
      ...card,
      id: uid(),
      images: newImages,
      imageMeta: newMeta,
      files: newFiles,
      createdAt: Date.now(),
    };
    updateActiveBoard((b) => ({
      ...b,
      columns: b.columns.map((c) => {
        if (c.id !== colId) return c;
        const idx = c.cards.findIndex((cd) => cd.id === card.id);
        const cards = [...c.cards];
        cards.splice(idx < 0 ? cards.length : idx + 1, 0, copy);
        return { ...c, cards };
      }),
    }));
  };

  // Scroll a cards column when the drag pointer nears its top/bottom edge.
  const autoScrollCards = (scroller: HTMLElement, clientY: number) => {
    const r = scroller.getBoundingClientRect();
    const edge = 64;
    const maxSpeed = 22;
    if (clientY < r.top + edge) {
      const d = Math.min(1, (r.top + edge - clientY) / edge);
      scroller.scrollTop -= Math.ceil(maxSpeed * d);
    } else if (clientY > r.bottom - edge) {
      const d = Math.min(1, (clientY - (r.bottom - edge)) / edge);
      scroller.scrollTop += Math.ceil(maxSpeed * d);
    }
  };

  // Scroll the board sideways when the drag pointer nears its left/right edge,
  // so a column off screen can be reached. Past the edge counts as full speed.
  const autoScrollBoard = (board: HTMLElement, clientX: number) => {
    const r = board.getBoundingClientRect();
    // The phone shows one column to a page: a note held at the edge turns one
    // page, then waits, so the next column can be read before it turns again.
    if (IS_PHONE) {
      const now = Date.now();
      if (now < aPageTurnRef.current) return;
      const dir = clientX < r.left + 44 ? -1 : clientX > r.right - 44 ? 1 : 0;
      if (!dir) return;
      const page = Math.round(board.scrollLeft / board.clientWidth) + dir;
      if (page < 0 || page > board.querySelectorAll(".column").length - 1) return;
      aPageTurnRef.current = now + 900;
      board.scrollTo({ left: page * board.clientWidth, behavior: "smooth" });
      return;
    }
    const edge = 80;
    const maxSpeed = 24;
    if (clientX < r.left + edge) {
      const d = Math.min(1, (r.left + edge - clientX) / edge);
      board.scrollLeft -= Math.ceil(maxSpeed * d);
    } else if (clientX > r.right - edge) {
      const d = Math.min(1, (clientX - (r.right - edge)) / edge);
      board.scrollLeft += Math.ceil(maxSpeed * d);
    }
  };

  // Figure out which column and insertion point the pointer is over, from the DOM.
  const updateCardDropTarget = (x: number, y: number, draggedId: string) => {
    const board = boardRef.current;
    if (!board) return;
    // Pick the target column by horizontal position, so a short/empty column is
    // droppable anywhere in its width even when the pointer is below its body.
    const columns = Array.from(board.querySelectorAll<HTMLElement>(".column"));
    let colSection: HTMLElement | null = null;
    for (const c of columns) {
      const r = c.getBoundingClientRect();
      if (x >= r.left && x <= r.right) {
        colSection = c;
        break;
      }
    }
    if (!colSection) return; // pointer is in a gap between columns; keep last target
    const colId = colSection.getAttribute("data-col-id");
    if (!colId) return;
    const cardsEl = colSection.querySelector<HTMLElement>(".cards");
    let beforeCardId: string | null = null;
    if (cardsEl) {
      for (const ce of Array.from(cardsEl.querySelectorAll<HTMLElement>(".card"))) {
        const cid = ce.getAttribute("data-card-id");
        if (!cid || cid === draggedId) continue;
        const r = ce.getBoundingClientRect();
        if (y < r.top + r.height / 2) {
          beforeCardId = cid;
          break;
        }
      }
    }
    const prev = dropTargetRef.current;
    if (prev && prev.colId === colId && prev.beforeCardId === beforeCardId) return;
    const next = { colId, beforeCardId };
    dropTargetRef.current = next;
    setDropTarget(next);
  };

  // Continuous auto-scroll loop (rAF works because this is a pointer drag, not
  // a native HTML5 drag). Also refreshes the drop indicator as content scrolls.
  const startCardScrollLoop = () => {
    const loop = () => {
      const pos = cardPointerRef.current;
      if (pos) {
        if (boardRef.current) autoScrollBoard(boardRef.current, pos.x);
        const el = document.elementFromPoint(pos.x, pos.y) as HTMLElement | null;
        const scroller = el?.closest<HTMLElement>(".cards");
        if (scroller) autoScrollCards(scroller, pos.y);
        // Columns slide under a still pointer while the board scrolls, so the
        // drop line is worked out again every frame, not only on movement.
        if (dragCardIdRef.current) updateCardDropTarget(pos.x, pos.y, dragCardIdRef.current);
      }
      cardScrollRafRef.current = requestAnimationFrame(loop);
    };
    cardScrollRafRef.current = requestAnimationFrame(loop);
  };

  const stopCardScrollLoop = () => {
    if (cardScrollRafRef.current != null) {
      cancelAnimationFrame(cardScrollRafRef.current);
      cardScrollRafRef.current = null;
    }
    cardPointerRef.current = null;
  };

  // ── Pointer-based card drag (so wheel-scroll and edge auto-scroll work) ──
  const startCardPointerDrag = (e: ReactPointerEvent, colId: string, cardId: string) => {
    if (e.button !== 0) return;
    const downTarget = e.target as HTMLElement;
    if (downTarget.closest("button, input, textarea, a")) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const grabX = e.clientX - rect.left;
    const grabY = e.clientY - rect.top;
    const width = rect.width;
    const startX = e.clientX;
    const startY = e.clientY;
    dragCardIdRef.current = cardId;
    let started = false;
    // A finger: a tap opens the note, a swipe scrolls the page, and only a
    // finger held still picks the note up (android.css lets the card pan).
    const touch = IS_PHONE && e.pointerType !== "mouse";
    let moved = false;
    let hold: number | undefined;
    const begin = (x: number, y: number) => {
      started = true;
      setDragCard({ cardId, fromColId: colId });
      // Drawn once, at the pointer; every move after this only shifts it.
      setDragGhost({ x: x - grabX, y: y - grabY, width });
      startCardScrollLoop();
    };
    // While a note is carried the page must not scroll under the finger.
    const holdPage = (ev: TouchEvent) => {
      if (started && ev.cancelable) ev.preventDefault();
    };
    if (touch) {
      document.addEventListener("touchmove", holdPage, { passive: false });
      hold = window.setTimeout(() => {
        if (moved) return;
        begin(startX, startY);
        cardPointerRef.current = { x: startX, y: startY };
        updateCardDropTarget(startX, startY, cardId);
      }, 380);
    }

    const onMove = (ev: PointerEvent) => {
      if (!started) {
        if (touch) {
          if (Math.abs(ev.clientX - startX) > 8 || Math.abs(ev.clientY - startY) > 8) {
            moved = true;
            window.clearTimeout(hold);
          }
          return;
        }
        if (Math.abs(ev.clientX - startX) < 5 && Math.abs(ev.clientY - startY) < 5) return;
        begin(ev.clientX, ev.clientY);
      }
      cardPointerRef.current = { x: ev.clientX, y: ev.clientY };
      const g = ghostRef.current;
      if (g) {
        g.style.transform = `translate3d(${ev.clientX - grabX}px, ${ev.clientY - grabY}px, 0) rotate(2.5deg)`;
      }
      updateCardDropTarget(ev.clientX, ev.clientY, cardId);
    };
    const onWheel = (ev: WheelEvent) => {
      if (!started) return;
      const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const scroller = el?.closest<HTMLElement>(".cards");
      if (scroller) {
        ev.preventDefault();
        scroller.scrollTop += ev.deltaY;
      }
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("wheel", onWheel);
      document.removeEventListener("touchmove", holdPage);
      window.clearTimeout(hold);
      stopCardScrollLoop();
      // The page took the finger for a scroll: nothing was tapped or dropped.
      const dropped = ev.type !== "pointercancel";
      if (started) {
        const dt = dropTargetRef.current;
        if (dt && dropped) moveCard(cardId, colId, dt.colId, dt.beforeCardId);
        setDragCard(null);
        setDropTarget(null);
        setDragGhost(null);
        dropTargetRef.current = null;
      } else if (dropped && !moved) {
        const c = findCard(colId, cardId);
        if (c) {
          if (!IS_PHONE && downTarget.closest(".card-cover-wrap"))
            setAdjustingCover({ colId, card: c });
          else setEditingCard({ colId, card: c });
        }
      }
      dragCardIdRef.current = null;
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("wheel", onWheel, { passive: false });
  };

  // ── Cross-board search ──
  const q = query.trim().toLowerCase();
  const results = q
    ? workspace.boards.flatMap((b) =>
        b.columns.flatMap((c) =>
          c.cards
            .filter((card) =>
              (card.title + "\n" + bodyToText(card.body)).toLowerCase().includes(q)
            )
            .map((card) => ({ board: b, col: c, card }))
        )
      )
    : [];

  const openResult = (boardId: string, colId: string, card: Card) => {
    setWorkspace((ws) => ({ ...ws, activeBoardId: boardId }));
    setEditingCard({ colId, card });
    setQuery("");
  };

  // ── Export / Import ──
  const slug = (s: string) =>
    s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "board";

  // iPhone and iPad: the save box only copies a file that already exists in
  // the app's Documents folder, so the backup is written there under the same
  // name first, and taken away again once the box closes
  // (app-related/apple/ios/saving_files.txt). Answers whether it was saved.
  const exportOnIos = async (fileName: string, data: string) => {
    await invoke("stage_export", { fileName, data });
    try {
      const picked = await save({
        defaultPath: fileName,
        filters: [{ name: `${BRAND} backup`, extensions: ["json"] }],
      });
      return !!picked;
    } finally {
      invoke("unstage_export", { fileName }).catch(() => {});
    }
  };

  const exportEverything = async () => {
    try {
      const data = JSON.stringify(workspace, null, 2);
      if (IS_IOS) {
        if (await exportOnIos("notestash-backup.json", data)) flash("Backup exported");
        return;
      }
      const path = await save({
        defaultPath: "notestash-backup.json",
        filters: [{ name: `${BRAND} backup`, extensions: ["json"] }],
      });
      if (!path) return;
      await invoke("export_board", { path, data });
      flash("Backup exported");
    } catch {
      flash("Export failed", true);
    }
  };

  // One board on its own, in the same shape so it can be imported back.
  const exportCurrentBoard = async () => {
    try {
      const fileName = `notestash-${slug(activeBoard.title)}.json`;
      const one: Workspace = {
        version: workspace.version,
        boards: [activeBoard],
        activeBoardId: activeBoard.id,
        labels: workspace.labels,
        archived: workspace.archived.filter((a) => a.boardId === activeBoard.id),
      };
      const data = JSON.stringify(one, null, 2);
      if (IS_IOS) {
        if (await exportOnIos(fileName, data)) flash("Board exported");
        return;
      }
      const path = await save({
        defaultPath: fileName,
        filters: [{ name: `${BRAND} backup`, extensions: ["json"] }],
      });
      if (!path) return;
      await invoke("export_board", { path, data });
      flash("Board exported");
    } catch {
      flash("Export failed", true);
    }
  };

  // One column's notes as text, laid out the same way as Copy board.
  const copyColumnToClipboard = async (col: Column, mode: "title" | "both") => {
    const lines: string[] = [`Column: ${col.title}`];
    col.cards.forEach((card, i) => {
      lines.push(`Note #${i + 1} Title: ${card.title || "Untitled note"}`);
      if (mode === "both") {
        const text = bodyToText(card.body);
        if (text) lines.push(`Note #${i + 1} Description: ${text}`);
      }
    });
    const text = lines.join("\n");
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch {
        // nothing else to try
      }
      document.body.removeChild(ta);
    }
    setCopiedId(col.id);
    window.setTimeout(() => setCopiedId((id) => (id === col.id ? null : id)), 1200);
    flash("Column copied");
  };

  // Plain-text dump of the whole board, for pasting elsewhere.
  const copyCurrentBoard = async () => {
    const lines: string[] = [`Board: ${activeBoard.title}`];
    for (const col of activeBoard.columns) {
      lines.push("", `Column: ${col.title}`);
      col.cards.forEach((card, i) => {
        lines.push(`Note #${i + 1} Title: ${card.title || "Untitled note"}`);
        const text = bodyToText(card.body);
        if (text) lines.push(`Note #${i + 1} Description: ${text}`);
      });
    }
    const text = lines.join("\n");
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch {
        // nothing else to try
      }
      document.body.removeChild(ta);
    }
    flash("Board copied");
  };

  const importBoard = async () => {
    try {
      const path = await open({
        multiple: false,
        filters: [{ name: `${BRAND} backup`, extensions: ["json"] }],
      });
      if (!path || typeof path !== "string") return;
      if (!(await confirmDelete("Replace ALL your boards with this backup?", "Replace"))) return;
      const text = await invoke<string>("import_board", { path });
      setWorkspace(normalizeWorkspace(JSON.parse(text)));
      flash("Backup imported");
    } catch {
      flash("Import failed - not a valid backup file", true);
    }
  };

  const link = (url: string) => () => {
    openUrl(url).catch(() => {});
  };

  // The phone's column on screen (a deleted column must not leave it past the end).
  const aShown = Math.min(aCol, Math.max(0, activeBoard.columns.length - 1));
  const aCurCol: Column | undefined = activeBoard.columns[aShown];
  const aNotes = activeBoard.columns.reduce((n, c) => n + c.cards.length, 0);
  const aMeta =
    view === "archive"
      ? archived.length === 0
        ? "Nothing here yet"
        : `${archived.length} note${archived.length === 1 ? "" : "s"}`
      : view === "danger"
        ? "These cannot be undone"
        : `${activeBoard.columns.length} column${activeBoard.columns.length === 1 ? "" : "s"} \u00b7 ${aNotes} note${aNotes === 1 ? "" : "s"}`;
  const aAddNote = () => {
    if (!aCurCol || !aNew.title.trim()) return;
    addCard(aCurCol.id, aNew.title, aNew.body);
    setASheet(null);
  };
  const aRow = (label: string, onClick: () => void, opts?: { desc?: string; danger?: boolean; disabled?: boolean; out?: boolean }) => (
    <button
      type="button"
      className={"a-row" + (opts?.danger ? " danger" : "")}
      disabled={opts?.disabled}
      onClick={onClick}
    >
      <span className="a-row-text">
        <span className="a-row-label">{label}</span>
        {opts?.desc && <span className="a-row-desc">{opts.desc}</span>}
      </span>
      {opts?.out && <span className="a-row-end">{AI.chevron}</span>}
    </button>
  );
  const aSheetHead = (title: string, onClose: () => void) => (
    <div className="a-sheet-head">
      <h2 className="a-sheet-title">{title}</h2>
      <button className="a-close" type="button" aria-label="Close" onClick={onClose}>
        {AI.close}
      </button>
    </div>
  );

  return (
    <div className={"app" + (IS_PHONE && status ? " snack-on" : "")}>
      {IS_PHONE && (
        <>
          <header className="a-top">
            <button
              className="a-round"
              type="button"
              aria-label="Boards"
              onClick={() => (drawer ? setSidebarOpen(true) : setSidebarOpen((o) => !o))}
            >
              {AI.sidebar}
            </button>
            <div className="a-title">
              <h1>
                {view === "archive" ? "Archive" : view === "danger" ? "Danger Zone" : activeBoard.title}
              </h1>
              <span className="a-meta">{aMeta}</span>
            </div>
            <button
              className="a-round filled"
              type="button"
              aria-label="Search"
              onClick={() => setASheet("search")}
            >
              {AI.search}
            </button>
            <div className="a-capsule">
              <button
                className="a-round"
                type="button"
                aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              >
                {theme === "dark" ? AI.sun : AI.moon}
              </button>
              <button
                className="a-round"
                type="button"
                aria-label="Settings"
                onClick={() => setShowSettings(true)}
              >
                {AI.gear}
              </button>
            </div>
          </header>
          {view === "board" && activeBoard.columns.length > 0 && (
            <div className="a-tabs">
              <div className="a-tabs-scroll" ref={tabsRef}>
                {activeBoard.columns.map((c, i) => (
                  <button
                    key={c.id}
                    type="button"
                    className={"a-tab" + (i === aShown ? " on" : "")}
                    onClick={() => aGoTo(i)}
                  >
                    <span className="a-tab-name">{c.title}</span>
                    <span className="a-tab-n">{c.cards.length}</span>
                  </button>
                ))}
                <button
                  type="button"
                  className="a-tab a-tab-add"
                  aria-label="New Column"
                  onClick={() => setAName({ colId: null, value: "" })}
                >
                  {AI.plusSmall}
                </button>
              </div>
              <button
                className="a-round filled"
                type="button"
                aria-label="Options"
                onClick={() => setASheet("options")}
              >
                {AI.sliders}
              </button>
            </div>
          )}
        </>
      )}
      {!IS_PHONE && (
      <header className="topbar">
        <div className="topbar-left">
          <button
            className="btn btn-ghost icon-only"
            onClick={() => setSidebarOpen((o) => !o)}
            title="Show / hide boards"
            aria-label="Boards"
          >
            {AI.sidebar}
          </button>
          <div className="brand">
            <span className="brand-mark">▦</span>
            <h1>{BRAND}</h1>
            <button
              className="brand-theme"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            >
              {theme === "dark" ? (
                <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="4.5" fill="currentColor" />
                  <g stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M12 2.5v2.6M12 18.9v2.6M2.5 12h2.6M18.9 12h2.6M5.22 5.22l1.84 1.84M16.94 16.94l1.84 1.84M18.78 5.22l-1.84 1.84M7.06 16.94l-1.84 1.84" />
                  </g>
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    d="M20.5 14.2A8.6 8.6 0 0 1 9.8 3.5a8.6 8.6 0 1 0 10.7 10.7z"
                    fill="currentColor"
                  />
                </svg>
              )}
            </button>
          </div>
        </div>

        <div className="topbar-center">
          <input
            className="search-input"
            placeholder="Search notes across all boards..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
            }}
          />
          {q && (
            <div className="search-results">
              {results.length === 0 ? (
                <div className="search-empty">No matches</div>
              ) : (
                <>
                  {results.slice(0, 12).map(({ board: rb, col, card }) => (
                    <button
                      key={card.id}
                      className="search-item"
                      onClick={() => openResult(rb.id, col.id, card)}
                    >
                      <span className="search-item-title">{card.title || "Untitled note"}</span>
                      <span className="search-item-meta">
                        {rb.title} / {col.title}
                      </span>
                    </button>
                  ))}
                  {results.length > 12 && (
                    <div className="search-empty">+{results.length - 12} more</div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        <div className="topbar-actions">
          {status && (
            <span className={"status" + (statusBad ? " bad" : "")}>{status}</span>
          )}
          <select
            className="view-select"
            value={cardView}
            onChange={(e) => setCardView(e.target.value as CardView)}
            title="How much of each note to show"
          >
            <option value="details">Show titles + details</option>
            <option value="titles">Show titles only</option>
          </select>
          <button className="btn btn-ghost" onClick={copyCurrentBoard}>Copy Board</button>
          <button
            className="btn btn-export"
            onClick={(e) => {
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              setExportMenu({ x: r.right, y: r.bottom + 6 });
            }}
          >
            Export ↑
          </button>
          <button
            className="btn btn-ghost theme-toggle"
            onClick={() => setShowSettings(true)}
            title="Settings"
            aria-label="Settings"
          >
            {AI.gear}
          </button>
        </div>
      </header>
      )}

      <TrialBar p={purchase} />

      <div className="body">
        {drawer && sidebarOpen && (
          <div className="a-scrim" onClick={() => setSidebarOpen(false)} />
        )}
        <aside
          className={"sidebar" + (sidebarOpen ? (drawer ? " open" : "") : " collapsed")}
          onTouchStart={(e) => {
            aSwipe.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
          }}
          onTouchEnd={(e) => {
            const from = aSwipe.current;
            aSwipe.current = null;
            if (!IS_PHONE || !from) return;
            const dx = e.changedTouches[0].clientX - from.x;
            const dy = e.changedTouches[0].clientY - from.y;
            if (dx < -56 && Math.abs(dx) > 2 * Math.abs(dy)) setSidebarOpen(false);
          }}
        >
          <div className="sidebar-head">
            <span className="sidebar-title">Boards</span>
            <div className="sidebar-head-tools">
              <button className="icon-btn" title="Add board" aria-label="Add board" onClick={addBoard}>
                {IS_PHONE ? AI.plusSmall : "+"}
              </button>
              <div className="sort-wrap">
                <button
                  className="icon-btn"
                  title="Sort boards"
                  aria-label="Sort boards"
                  onClick={() => setSortMenu((o) => !o)}
                >
                  {IS_PHONE ? AI.sort : "⇅"}
                </button>
                {sortMenu && (
                  <>
                    <div className="menu-overlay" onMouseDown={() => setSortMenu(false)} />
                    <div className="sort-menu">
                      <button
                        className="context-menu-open"
                        onClick={() => {
                          sortBoards("name");
                          setSortMenu(false);
                        }}
                      >
                        Alphabetically
                      </button>
                      <button
                        className="context-menu-open"
                        onClick={() => {
                          sortBoards("created");
                          setSortMenu(false);
                        }}
                      >
                        Date Created
                      </button>
                      <button
                        className="context-menu-open"
                        onClick={() => {
                          sortBoards("changed");
                          setSortMenu(false);
                        }}
                      >
                        Last Changed
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
          <div className="board-search-wrap">
            <input
              className="board-search"
              placeholder="Search boards"
              value={boardQuery}
              onChange={(e) => setBoardQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setBoardQuery("");
              }}
            />
          </div>
          <div className="board-list">
            {boardQuery.trim() &&
              !workspace.boards.some((b) =>
                b.title.toLowerCase().includes(boardQuery.trim().toLowerCase())
              ) && <div className="board-search-empty">No boards match</div>}
            {workspace.boards
              .filter(
                (b) =>
                  !boardQuery.trim() ||
                  b.title.toLowerCase().includes(boardQuery.trim().toLowerCase())
              )
              .map((b) => (
              <div
                key={b.id}
                data-board-id={b.id}
                className={
                  "board-item" +
                  (view === "board" && b.id === workspace.activeBoardId ? " active" : "") +
                  (dragBoardId === b.id ? " is-board-drag" : "")
                }
                onPointerDown={IS_PHONE ? undefined : (e) => startBoardDrag(e, b.id)}
                onClick={() => {
                  if (boardDraggedRef.current) {
                    boardDraggedRef.current = false;
                    return;
                  }
                  selectBoard(b.id);
                }}
              >
                {editingBoardId === b.id ? (
                  <input
                    className="board-rename"
                    autoFocus
                    defaultValue={b.title}
                    onClick={(e) => e.stopPropagation()}
                    onBlur={(e) => {
                      renameBoard(b.id, e.target.value.trim() || "Untitled");
                      setEditingBoardId(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      if (e.key === "Escape") setEditingBoardId(null);
                    }}
                  />
                ) : (
                  <span className="board-name">{b.title}</span>
                )}
                <div className="board-tools">
                  <button
                    className="board-tool"
                    title="Rename board"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditingBoardId(b.id);
                    }}
                  >
                    {IS_PHONE ? AI.edit : "✎"}
                  </button>
                  <button
                    className="board-tool del"
                    title="Delete board"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteBoard(b.id);
                    }}
                  >
                    {IS_PHONE ? AI.trash : AI.closeTiny}
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="sidebar-bottom">
            <div
              className={"board-item" + (view === "archive" ? " active" : "")}
              onClick={() => {
                setView("archive");
                if (drawer) setSidebarOpen(false);
              }}
            >
              <span className="board-icon">{IS_PHONE ? AI.archive : AI.archiveSmall}</span>
              <span className="board-name">Archive</span>
              {archived.length > 0 && <span className="count">{archived.length}</span>}
            </div>
            <div
              className={"board-item danger-entry" + (view === "danger" ? " active" : "")}
              onClick={() => {
                setView("danger");
                if (drawer) setSidebarOpen(false);
              }}
            >
              <span className="board-icon">{IS_PHONE ? AI.warn : AI.warnSmall}</span>
              <span className="board-name">Danger Zone</span>
            </div>
          </div>
        </aside>

        {view === "archive" ? (
          <main className="archive-view">
            <div className="archive-head">
              <h2>Archived notes</h2>
              <span className="archive-sub">
                {archived.length === 0
                  ? "Nothing here yet"
                  : `${archived.length} note${archived.length === 1 ? "" : "s"} - restore one to a board, or delete it for good`}
              </span>
            </div>
            {archived.length > 0 && (
              <div className="archive-grid">
                {archived.map((a) => (
                  <article className="archive-card" key={a.card.id}>
                    {a.card.images.length > 0 && (
                      <div className="card-cover-wrap">
                        <NoteImage
                          fileName={a.card.images[0]}
                          className="card-cover"
                          style={coverStyle(a.card)}
                        />
                      </div>
                    )}
                    {a.card.label &&
                      (labels[a.card.label] ? (
                        <span
                          className="card-chip"
                          style={{
                            background: LABEL_COLORS[a.card.label],
                            color: LABEL_TEXT[a.card.label],
                          }}
                        >
                          {labels[a.card.label]}
                        </span>
                      ) : (
                        <div
                          className="card-label"
                          style={{ background: LABEL_COLORS[a.card.label] }}
                        />
                      ))}
                    <div className="card-title">{a.card.title || "Untitled note"}</div>
                    {!bodyIsEmpty(a.card.body) && (
                      <div
                        className="card-body"
                        dangerouslySetInnerHTML={{ __html: bodyToHtml(a.card.body) }}
                      />
                    )}
                    <div className="archive-card-actions">
                      <button className="btn btn-ghost" onClick={() => restoreCard(a.card.id)}>
                        Restore
                      </button>
                      <button
                        className="btn btn-danger"
                        onClick={() => deleteArchived(a.card.id, a.card.title)}
                      >
                        Delete
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </main>
        ) : view === "danger" ? (
          <main className="danger-view">
            <div className="archive-head">
              <h2>Danger Zone</h2>
              <span className="archive-sub">
                Irreversible actions. Export a backup first if you are unsure.
              </span>
            </div>
            <div className="danger-list">
              <div className="danger-option">
                <div className="danger-option-text">
                  <h3>Delete all images</h3>
                  <p>
                    Removes every image from every note on every board, and from the archive. The
                    notes themselves stay. This cannot be undone.
                  </p>
                </div>
                <button className="btn btn-danger" onClick={deleteAllImages}>
                  Delete all images
                </button>
              </div>
              <div className="danger-option">
                <div className="danger-option-text">
                  <h3>Delete everything</h3>
                  <p>
                    Resets {BRAND} to a clean slate: all boards, columns, notes, labels, and
                    images are erased. This cannot be undone.
                  </p>
                </div>
                <button className="btn btn-danger" onClick={deleteEverything}>
                  Delete everything
                </button>
              </div>
            </div>
          </main>
        ) : (
          <main
            className={"board" + (dragCard ? " is-card-drag" : "")}
            ref={boardRef}
            onMouseDown={IS_PHONE ? undefined : onPanStart}
            onScroll={IS_PHONE ? aOnScroll : undefined}
            onTouchStart={(e) => {
              aSwipe.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
            }}
            onTouchEnd={(e) => {
              // A swipe right on the first column opens the boards.
              const from = aSwipe.current;
              aSwipe.current = null;
              const board = boardRef.current;
              if (!IS_PHONE || !from || !board || dragCard || board.scrollLeft > 2) return;
              const dx = e.changedTouches[0].clientX - from.x;
              const dy = e.changedTouches[0].clientY - from.y;
              if (dx > 72 && Math.abs(dx) > 2 * Math.abs(dy)) setSidebarOpen(true);
            }}
          >
            {IS_PHONE && activeBoard.columns.length === 0 && (
              <div className="a-empty a-empty-board">
                <strong>No columns yet</strong>
                A board keeps its notes in columns.
                <button
                  type="button"
                  className="a-btn accent"
                  onClick={() => setAName({ colId: null, value: "" })}
                >
                  Add Column
                </button>
              </div>
            )}
            {activeBoard.columns.map((col, colIndex) => (
            <section
              key={col.id}
              data-col-id={col.id}
              className={
                "column" +
                (dropTarget?.colId === col.id ? " is-drop" : "") +
                (colDrag?.from === colIndex ? " is-col-lift" : "")
              }
              style={columnStyle(colIndex)}
            >
              <div
                className="column-head"
                onPointerDown={(e) => startColDrag(e, colIndex, col.id)}
              >
                {editingColId === col.id ? (
                  <input
                    className="column-title-input"
                    autoFocus
                    defaultValue={col.title}
                    onBlur={(e) => {
                      renameColumn(col.id, e.target.value.trim() || "Untitled");
                      setEditingColId(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      if (e.key === "Escape") setEditingColId(null);
                    }}
                  />
                ) : (
                  <h2 className="column-title" title="Click to rename">
                    {col.title}
                    <span className="count">{col.cards.length}</span>
                  </h2>
                )}
                <div className="column-tools">
                  <button
                    className="icon-btn"
                    title="Copy column"
                    onClick={(e) => {
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      setCopyMenu({ col, x: r.right, y: r.bottom + 4 });
                    }}
                  >
                    {copiedId === col.id ? AI.tickTiny : AI.copyTiny}
                  </button>
                  <button
                    className="icon-btn"
                    title="Move left"
                    disabled={colIndex === 0}
                    onClick={() => animateColMove(colIndex, colIndex - 1)}
                  >
                    {AI.leftTiny}
                  </button>
                  <button
                    className="icon-btn"
                    title="Move right"
                    disabled={colIndex === activeBoard.columns.length - 1}
                    onClick={() => animateColMove(colIndex, colIndex + 1)}
                  >
                    {AI.rightTiny}
                  </button>
                  <button
                    className="icon-btn danger"
                    title="Delete column"
                    onClick={() => deleteColumn(col.id)}
                  >
                    {AI.closeTiny}
                  </button>
                </div>
              </div>

              <div className="cards">
                {col.cards.map((card) => (
                  <div key={card.id}>
                    {dropTarget?.colId === col.id &&
                      dropTarget?.beforeCardId === card.id && <div className="drop-line" />}
                    <article
                      className={"card" + (dragCard?.cardId === card.id ? " is-dragging" : "")}
                      data-card-id={card.id}
                      onPointerDown={(e) => startCardPointerDrag(e, col.id, card.id)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        // A held finger carries the note; its menu is on the note's page.
                        if (IS_PHONE) return;
                        setCardMenu({ colId: col.id, card, x: e.clientX, y: e.clientY });
                      }}
                    >
                      <button
                        type="button"
                        className="card-copy"
                        title="Copy note to clipboard"
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                          setCopyMenu({ card, x: r.right, y: r.bottom + 4 });
                        }}
                      >
                        {copiedId === card.id ? AI.tickTiny : AI.copyTiny}
                      </button>
                      <CardContent card={card} labels={labels} cardView={cardView} />
                    </article>
                  </div>
                ))}
                {dropTarget?.colId === col.id &&
                  dropTarget?.beforeCardId === null &&
                  dragCard && <div className="drop-line" />}
                {IS_PHONE && col.cards.length === 0 && !dragCard && (
                  <div className="a-empty">
                    <strong>No notes yet</strong>
                    Tap the + button to add the first one.
                  </div>
                )}
              </div>

              {!IS_PHONE && <Composer onAdd={(title, body) => addCard(col.id, title, body)} />}
            </section>
          ))}
            <button
              className="column-add"
              type="button"
              title="Add column"
              onClick={addColumn}
            >
              +
            </button>
          </main>
        )}
      </div>

      {IS_PHONE && (
        <footer className="global-footer">
          {showUsage && (
            <span className="a-usage">
              CPU: {usage.cpu || "..."} {"\u00b7"} RAM: {usage.ram || "..."}
            </span>
          )}
          <button type="button" className="a-made" onClick={link("https://eeriegoesd.com")}>
            Made by EERIE
          </button>
        </footer>
      )}
      {!IS_PHONE && (
      <footer className="global-footer">
        <div className="footer-meta">
          <span className="footer-version">v{__APP_VERSION__}</span>
          {showUsage && (
            <>
              <span className="sep">|</span>
              <span className="footer-version">CPU: {usage.cpu || "..."}</span>
              <span className="sep">|</span>
              <span className="footer-version">RAM: {usage.ram || "..."}</span>
              <span className="sep">|</span>
              <button
                type="button"
                className="footer-version cache-btn"
                title="What is taking up the room"
                onClick={() => {
                  refreshCache();
                  setShowCache(true);
                }}
              >
                Cache: {cache ? formatBytes(cache.total) : "..."}
              </button>
            </>
          )}
        </div>
        <div className="footer-links">
          {/* No outside payment link in the Mac App Store build (Guideline 3.1.1). */}
          {!isMac && (
            <>
              <a className="link-coffee" onClick={link("https://buymeacoffee.com/eeriegoesd")}>
                Support This Project
              </a>
              <span className="sep">|</span>
            </>
          )}
          <span>Made by</span>
          <a className="link-eerie" onClick={link("https://eeriegoesd.com")}>EERIE</a>
          <span className="sep">|</span>
          <a className="link-dim" onClick={link(`https://support.eeriegoesd.com/report-issue/${SUPPORT_SLUG}`)}>
            Report Issue
          </a>
          <span className="sep">|</span>
          <a className="link-dim" onClick={link(`https://support.eeriegoesd.com/community/${SUPPORT_SLUG}`)}>
            Discussions
          </a>
          <span className="sep">|</span>
          <a className="link-dim" onClick={link(`https://support.eeriegoesd.com/suggest-feature/${SUPPORT_SLUG}`)}>
            Feature Request
          </a>
        </div>
      </footer>
      )}

      {IS_PHONE && view === "board" && aCurCol && (
        <button
          className="a-fab"
          type="button"
          aria-label="New Note"
          onClick={() => {
            setANew({ title: "", body: "" });
            setASheet("add");
          }}
        >
          {AI.plus}
        </button>
      )}

      {IS_PHONE && (storeNote || status) && (
        <div className={"a-snack" + ((storeNote ? storeNote.bad : statusBad) ? " bad" : "")} role="status">
          {storeNote ? storeNote.text : status}
        </div>
      )}

      {IS_PHONE && aSheet === "add" && aCurCol && (
        <div className="a-overlay" onClick={() => setASheet(null)}>
          <div className="a-sheet" onClick={(e) => e.stopPropagation()}>
            {aSheetHead("New Note", () => setASheet(null))}
            <p className="a-group-note">In {aCurCol.title}</p>
            <input
              className="a-input"
              autoFocus
              placeholder="Title"
              enterKeyHint="done"
              value={aNew.title}
              onChange={(e) => setANew((n) => ({ ...n, title: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") aAddNote();
              }}
            />
            <textarea
              className="a-input"
              placeholder="Details (optional)"
              rows={4}
              value={aNew.body}
              onChange={(e) => setANew((n) => ({ ...n, body: e.target.value }))}
            />
            <div className="a-actions">
              <button type="button" className="a-btn" onClick={() => setASheet(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="a-btn accent"
                disabled={!aNew.title.trim()}
                onClick={aAddNote}
              >
                Add Note
              </button>
            </div>
          </div>
        </div>
      )}

      {IS_PHONE && aName && (
        <div className="a-overlay" onClick={() => setAName(null)}>
          <div className="a-sheet" onClick={(e) => e.stopPropagation()}>
            {aSheetHead(aName.colId ? "Rename Column" : "New Column", () => setAName(null))}
            <input
              className="a-input"
              autoFocus
              placeholder="Column name"
              enterKeyHint="done"
              value={aName.value}
              onChange={(e) => setAName((n) => (n ? { ...n, value: e.target.value } : n))}
              onKeyDown={(e) => {
                if (e.key === "Enter") aSaveName();
              }}
            />
            <div className="a-actions">
              <button type="button" className="a-btn" onClick={() => setAName(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="a-btn accent"
                disabled={!aName.value.trim()}
                onClick={aSaveName}
              >
                {aName.colId ? "Save" : "Add Column"}
              </button>
            </div>
          </div>
        </div>
      )}

      {IS_PHONE && aSheet === "options" && aCurCol && (
        <div className="a-overlay" onClick={() => setASheet(null)}>
          <div className="a-sheet" onClick={(e) => e.stopPropagation()}>
            {aSheetHead("Options", () => setASheet(null))}
            <div className="a-group">
              <label className="a-row">
                <span className="a-row-text">
                  <span className="a-row-label">Show Details</span>
                  <span className="a-row-desc">Off shows titles only</span>
                </span>
                <input
                  className="a-switch"
                  type="checkbox"
                  role="switch"
                  checked={cardView === "details"}
                  onChange={(e) => setCardView(e.target.checked ? "details" : "titles")}
                />
              </label>
            </div>
            <div className="a-group-title">{aCurCol.title}</div>
            <div className="a-group">
              {aRow("Rename Column", () => {
                setASheet(null);
                setAName({ colId: aCurCol.id, value: aCurCol.title });
              })}
              {aRow("Copy Titles Only", () => {
                setASheet(null);
                void copyColumnToClipboard(aCurCol, "title");
              })}
              {aRow("Copy Titles + Descriptions", () => {
                setASheet(null);
                void copyColumnToClipboard(aCurCol, "both");
              })}
              {aRow(
                "Move Left",
                () => {
                  setASheet(null);
                  moveColumnIndex(aShown, aShown - 1);
                  requestAnimationFrame(() => aGoTo(aShown - 1, false));
                },
                { disabled: aShown === 0 }
              )}
              {aRow(
                "Move Right",
                () => {
                  setASheet(null);
                  moveColumnIndex(aShown, aShown + 1);
                  requestAnimationFrame(() => aGoTo(aShown + 1, false));
                },
                { disabled: aShown === activeBoard.columns.length - 1 }
              )}
              {aRow(
                "Delete Column",
                () => {
                  setASheet(null);
                  void deleteColumn(aCurCol.id);
                },
                { danger: true }
              )}
            </div>
            <div className="a-group-title">{activeBoard.title}</div>
            <div className="a-group">
              {aRow("Copy Board", () => {
                setASheet(null);
                void copyCurrentBoard();
              })}
              {aRow("Export Current Board", () => {
                setASheet(null);
                void exportCurrentBoard();
              })}
            </div>
          </div>
        </div>
      )}

      {IS_PHONE && aSheet === "search" && (
        <div className="a-search">
          <div className="a-search-head">
            <button
              className="a-round"
              type="button"
              aria-label="Back"
              onClick={() => {
                setQuery("");
                setASheet(null);
              }}
            >
              {AI.back}
            </button>
            <input
              className="a-input"
              autoFocus
              type="search"
              enterKeyHint="search"
              placeholder="Search notes on every board"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="a-search-list">
            {q && results.length === 0 && (
              <div className="a-empty">
                <strong>No matches</strong>
                No note on any board has those words.
              </div>
            )}
            {results.length > 0 && (
              <div className="a-group">
                {results.slice(0, 60).map(({ board: rb, col, card }) => (
                  <button
                    key={card.id}
                    type="button"
                    className="a-row a-search-item"
                    onClick={() => {
                      setASheet(null);
                      openResult(rb.id, col.id, card);
                    }}
                  >
                    <span className="a-row-text">
                      <span className="a-row-label">{card.title || "Untitled note"}</span>
                      <span className="a-row-desc">
                        {rb.title} / {col.title}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {IS_PHONE && showSettings && (
        <div className="a-overlay" onClick={() => setShowSettings(false)}>
          <div className="a-sheet tall" onClick={(e) => e.stopPropagation()}>
            {aSheetHead("Settings", () => setShowSettings(false))}
            <GpCard gp={gp} />
            <div className="a-group-title">Boards</div>
            <div className="a-group">
              <label className="a-row">
                <span className="a-row-text">
                  <span className="a-row-label">Start new boards with To Do / Doing / Done</span>
                  <span className="a-row-desc">Off means a new board starts empty</span>
                </span>
                <input
                  className="a-switch"
                  type="checkbox"
                  role="switch"
                  checked={defaultColumns}
                  onChange={(e) => setDefaultColumns(e.target.checked)}
                />
              </label>
              <label className="a-row">
                <span className="a-row-text">
                  <span className="a-row-label">Show CPU and memory</span>
                  <span className="a-row-desc">In the footer, for {BRAND} only</span>
                </span>
                <input
                  className="a-switch"
                  type="checkbox"
                  role="switch"
                  checked={showUsage}
                  onChange={(e) => setShowUsage(e.target.checked)}
                />
              </label>
            </div>
            <div className="a-group-title">Backup</div>
            <div className="a-group">
              {aRow("Export Current Board", () => void exportCurrentBoard())}
              {aRow("Export Everything", () => void exportEverything())}
              {aRow(
                "Import a Backup",
                () => {
                  setShowSettings(false);
                  void importBoard();
                },
                { desc: "Replaces all your boards with the file" }
              )}
            </div>
            <div className="a-group-title">Storage</div>
            <div className="a-group pad">
              {cache ? <CacheBreakdown cache={cache} /> : <p className="account-hint">Working it out...</p>}
            </div>
            <div className="a-group">
              {aRow(compressing ? "Working..." : "Compress All Images", () => void compressAllImages(), {
                desc:
                  compressPlan === null || compressPlan === "working"
                    ? "Working out what it would save..."
                    : compressPlan.items.length === 0
                      ? "Every image is already compressed"
                      : `${compressPlan.items.length} image${
                          compressPlan.items.length === 1 ? "" : "s"
                        } could be smaller, saving ${formatBytes(compressPlan.saved)}`,
                disabled:
                  compressing ||
                  compressPlan === null ||
                  compressPlan === "working" ||
                  compressPlan.items.length === 0,
              })}
            </div>
            <div className="a-group-title">Account</div>
            <div className="a-group pad">
              <AccountPanel
                email={syncEmail}
                syncState={syncState}
                busy={accountBusy}
                status={status}
                statusBad={statusBad}
                onUseAccount={useAccount}
                onVerify={verifyAccount}
                onResend={resendCode}
                onForgot={forgotPassword}
                onReset={resetPassword}
                onSignOut={signOut}
                onDeleteAccount={deleteAccount}
              />
            </div>
            {(gp.store || (IS_IOS && storeBuild)) && (
              <>
                <div className="a-group-title">Purchase</div>
                <div className="a-group">
                  {aRow("Restore Purchases", () =>
                    IS_IOS ? void purchase.restore(false) : void gp.restore(false)
                  )}
                </div>
              </>
            )}
            <div className="a-group-title">Support</div>
            <div className="a-group">
              {aRow(
                "Report Issue",
                link(`https://support.eeriegoesd.com/report-issue/${SUPPORT_SLUG}`),
                { out: true }
              )}
              {aRow("Discussions", link(`https://support.eeriegoesd.com/community/${SUPPORT_SLUG}`), {
                out: true,
              })}
              {aRow(
                "Feature Request",
                link(`https://support.eeriegoesd.com/suggest-feature/${SUPPORT_SLUG}`),
                { out: true }
              )}
              {/* AppGallery: a way to reach the developer, and the policy and
                  terms, inside the app (Review Guidelines, paid items). */}
              {(IS_HUAWEI || IS_AMAZON) && aRow("Contact Support", link("mailto:" + SUPPORT_EMAIL), { desc: SUPPORT_EMAIL })}
              {(IS_HUAWEI || IS_AMAZON) && aRow("Privacy Policy", link(PRIVACY_URL), { out: true })}
              {(IS_HUAWEI || IS_AMAZON) && aRow("Terms of Use", link(TERMS_URL), { out: true })}
            </div>
            {/* No outside payment link in the App Store build (Guideline 3.1.1). */}
            {!IS_IOS && (
            <div className="a-group">
              <button
                type="button"
                className="a-row coffee"
                onClick={link("https://buymeacoffee.com/eeriegoesd")}
              >
                <span className="a-row-text">
                  <span className="a-row-label">Support This Project</span>
                </span>
                <span className="a-row-end">{AI.chevron}</span>
              </button>
            </div>
            )}
            <div className="a-group">
              <div className="a-row">
                <span className="a-row-text">
                  <span className="a-row-label">{BRAND}</span>
                </span>
                <span className="a-row-value">v{__APP_VERSION__}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {!IS_PHONE && view === "board" && (
        <button className="add-fab" type="button" title="New column" onClick={addColumn}>
          <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M12 5v14M5 12h14"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
            />
          </svg>
          <span>Column</span>
        </button>
      )}

      {showCache && cache && (
        <div className="modal-overlay" onClick={() => setShowCache(false)}>
          <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
            <div className="settings-head">
              <h2 className="settings-title">What is taking up the room</h2>
              <span className="settings-control">
                <button
                  type="button"
                  className="settings-close"
                  title="Close"
                  onClick={() => setShowCache(false)}
                >
                  <CloseIcon />
                </button>
              </span>
            </div>
            <CacheBreakdown cache={cache} />
            <div className="modal-actions">
              <div className="spacer" />
              <button className="btn btn-accent" onClick={() => setShowCache(false)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {showSettings && !IS_PHONE && (
        <div className="modal-overlay" onClick={() => setShowSettings(false)}>
          <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
            <div className="settings-head">
              <h2 className="settings-title">Settings</h2>
              <span className="settings-control">
                <button
                  type="button"
                  className="settings-close"
                  title="Close"
                  onClick={() => setShowSettings(false)}
                >
                  <CloseIcon />
                </button>
              </span>
            </div>
            <div className="settings-list">
              <label className="settings-row">
                <span className="settings-text">
                  <span className="settings-label">Show CPU, memory and cache</span>
                  <span className="settings-hint">In the footer, for {BRAND} only</span>
                </span>
                <span className="settings-control">
                  <input
                    type="checkbox"
                    checked={showUsage}
                    onChange={(e) => setShowUsage(e.target.checked)}
                  />
                </span>
              </label>
              <label className="settings-row">
                <span className="settings-text">
                  <span className="settings-label">Start new boards with To Do / Doing / Done</span>
                  <span className="settings-hint">Off means a new board starts empty</span>
                </span>
                <span className="settings-control">
                  <input
                    type="checkbox"
                    checked={defaultColumns}
                    onChange={(e) => setDefaultColumns(e.target.checked)}
                  />
                </span>
              </label>
              <div className="settings-row">
                <span className="settings-text">
                  <span className="settings-label">Import a backup</span>
                  <span className="settings-hint">Replaces all your boards with the file</span>
                </span>
                <span className="settings-control">
                  <button
                    className="btn btn-ghost settings-btn"
                    onClick={() => {
                      setShowSettings(false);
                      importBoard();
                    }}
                  >
                    Import
                  </button>
                </span>
              </div>
            </div>
            <div className="settings-section">
              <h3 className="settings-section-title">Cache</h3>
              {cache ? (
                <CacheBreakdown cache={cache} />
              ) : (
                <p className="account-hint">Working it out...</p>
              )}
              <div className="settings-row compress-row">
                <span className="settings-text">
                  <span className="settings-label">Compress all images</span>
                  <span className="settings-hint">
                    {compressPlan === null || compressPlan === "working"
                      ? "Working out what it would save..."
                      : compressPlan.items.length === 0
                        ? "Every image is already compressed"
                        : `${compressPlan.items.length} image${
                            compressPlan.items.length === 1 ? "" : "s"
                          } could be smaller, saving ${formatBytes(compressPlan.saved)}`}
                  </span>
                </span>
                <span className="settings-control">
                  <button
                    className="btn btn-ghost settings-btn"
                    disabled={
                      compressing ||
                      compressPlan === null ||
                      compressPlan === "working" ||
                      compressPlan.items.length === 0
                    }
                    onClick={() => void compressAllImages()}
                  >
                    {compressing ? "Working..." : "Compress"}
                  </button>
                </span>
              </div>
            </div>
            <div className="settings-section">
              <h3 className="settings-section-title">Account</h3>
              <AccountPanel
                email={syncEmail}
                syncState={syncState}
                busy={accountBusy}
                status={status}
                statusBad={statusBad}
                onUseAccount={useAccount}
                onVerify={verifyAccount}
                onResend={resendCode}
                onForgot={forgotPassword}
                onReset={resetPassword}
                onSignOut={signOut}
                onDeleteAccount={deleteAccount}
              />
            </div>
            <div className={"modal-actions" + (storeBuild ? " settings-actions" : "")}>
              {storeBuild && (
                <button
                  className="btn btn-ghost"
                  disabled={purchase.busy}
                  onClick={() => void purchase.restore(false)}
                >
                  Restore Purchases
                </button>
              )}
              <div className="spacer" />
              <button className="btn btn-accent" onClick={() => setShowSettings(false)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {welcome && (
        <div className="modal-overlay" onClick={dismissWelcome}>
          <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="settings-title">Welcome to {BRAND}</h2>
            <p className="modal-text">
              {BRAND} works straight away, with no account. Everything you add is saved on this{" "}
              {IS_PHONE ? "device" : "computer"} and stays there.
            </p>
            <p className="modal-text">
              That also means it stays <strong>only</strong> there. Your notes will not appear on
              your{" "}
              {IS_IOS
                ? "Mac, your iPad or a new iPhone"
                : IS_PHONE
                  ? "computer, your tablet or a new phone"
                  : "laptop, your phone or a new machine"}{" "}
              on their own.
            </p>
            <p className="modal-text">
              To have the same boards everywhere, create an account in Settings. Sign in on another
              device and everything you have is waiting for you, kept in step from then on. Just an
              email address and a password. Images and PDFs are the exception: those stay on the
              device you added them on.
            </p>
            <div className="modal-actions">
              <div className="spacer" />
              <button className="btn btn-ghost" onClick={dismissWelcome}>
                Not now
              </button>
              <button
                className="btn btn-accent"
                onClick={() => {
                  dismissWelcome();
                  setShowSettings(true);
                }}
              >
                Open Settings
              </button>
            </div>
          </div>
        </div>
      )}

      {dragGhost &&
        dragCard &&
        (() => {
          const gc = findCard(dragCard.fromColId, dragCard.cardId);
          return gc ? (
            <div
              ref={ghostRef}
              className="card-ghost"
              style={{
                width: dragGhost.width,
                transform: `translate3d(${dragGhost.x}px, ${dragGhost.y}px, 0) rotate(2.5deg)`,
              }}
            >
              <div className="card">
                <CardContent card={gc} labels={labels} cardView={cardView} />
              </div>
            </div>
          ) : null;
        })()}

      {exportMenu && (
        <>
          <div className="menu-overlay" onMouseDown={() => setExportMenu(null)} />
          <div
            className="context-menu copy-menu"
            style={{
              left: Math.max(8, Math.min(exportMenu.x - 210, window.innerWidth - 218)),
              top: Math.max(8, Math.min(exportMenu.y, window.innerHeight - 110)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              className="context-menu-open"
              onClick={() => {
                setExportMenu(null);
                exportCurrentBoard();
              }}
            >
              Export current board
            </button>
            <button
              className="context-menu-open"
              onClick={() => {
                setExportMenu(null);
                exportEverything();
              }}
            >
              Export everything
            </button>
          </div>
        </>
      )}

      {copyMenu && (
        <>
          <div
            className="menu-overlay"
            onMouseDown={() => setCopyMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCopyMenu(null);
            }}
          />
          <div
            className="context-menu copy-menu"
            style={{
              left: Math.max(8, Math.min(copyMenu.x - 210, window.innerWidth - 218)),
              top: Math.max(8, Math.min(copyMenu.y, window.innerHeight - 110)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              className="context-menu-open"
              onClick={() => {
                if (copyMenu.col) copyColumnToClipboard(copyMenu.col, "title");
                else if (copyMenu.card) copyCardToClipboard(copyMenu.card, "title");
                setCopyMenu(null);
              }}
            >
              {copyMenu.col ? "Copy titles only" : "Copy title only"}
            </button>
            <button
              className="context-menu-open"
              onClick={() => {
                if (copyMenu.col) copyColumnToClipboard(copyMenu.col, "both");
                else if (copyMenu.card) copyCardToClipboard(copyMenu.card, "both");
                setCopyMenu(null);
              }}
            >
              {copyMenu.col ? "Copy titles + descriptions" : "Copy title + description"}
            </button>
          </div>
        </>
      )}

      {cardMenu && (
        <>
          <div
            className="menu-overlay"
            onMouseDown={() => setCardMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCardMenu(null);
            }}
          />
          <div
            className="context-menu"
            style={{
              left: Math.max(8, Math.min(cardMenu.x, window.innerWidth - 258)),
              top: Math.max(8, Math.min(cardMenu.y, window.innerHeight - 476)),
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="context-menu-title">Label</div>
            <LabelDropdown
              labels={labels}
              currentLabel={cardMenu.card.label}
              onAssign={(color) => {
                setCardLabel(cardMenu.colId, cardMenu.card, color);
                setCardMenu(null);
              }}
              onRename={renameLabel}
            />
            <div className="context-menu-title">Show this note</div>
            <select
              className="view-select context-view-select"
              value={cardMenu.card.view ?? cardView}
              onChange={(e) => {
                setCardNoteView(cardMenu.colId, cardMenu.card, e.target.value as CardView);
                setCardMenu(null);
              }}
              title="How much of this note to show"
            >
              <option value="details">Show title + detail</option>
              <option value="titles">Show title only</option>
            </select>
            <span className="context-menu-hint">Only this note, not the whole board</span>
            <button
              className="context-menu-open"
              onClick={() => {
                setEditingCard({ colId: cardMenu.colId, card: cardMenu.card });
                setCardMenu(null);
              }}
            >
              Open Note
            </button>
            <button
              className="context-menu-open"
              onClick={() => {
                duplicateCard(cardMenu.colId, cardMenu.card);
                setCardMenu(null);
              }}
            >
              Duplicate Note
            </button>
            <button
              className="context-menu-open"
              onClick={() => {
                archiveCard(cardMenu.colId, cardMenu.card);
                setCardMenu(null);
              }}
            >
              Archive Note
            </button>
            <button
              className="context-menu-delete"
              onClick={async () => {
                const c = cardMenu.card;
                const colId = cardMenu.colId;
                setCardMenu(null);
                if (await confirmDelete(`Delete ${c.title ? `"${c.title}"` : "this note"}?`)) {
                  deleteCard(colId, c.id);
                }
              }}
            >
              Delete Note
            </button>
          </div>
        </>
      )}

      {editingCard && (
        <CardEditor
          card={editingCard.card}
          labels={labels}
          onRenameLabel={renameLabel}
          colId={editingCard.colId}
          columns={activeBoard.columns}
          cardView={cardView}
          onDuplicate={() => {
            void duplicateCard(editingCard.colId, editingCard.card);
            setEditingCard(null);
          }}
          onCopy={(mode) => {
            void copyCardToClipboard(editingCard.card, mode);
            flash("Note copied");
          }}
          onSave={(updated, toColId) => {
            saveCard(editingCard.colId, updated);
            if (toColId && toColId !== editingCard.colId)
              moveCard(updated.id, editingCard.colId, toColId, null);
            setEditingCard(null);
          }}
          onDelete={async () => {
            const c = editingCard.card;
            const colId = editingCard.colId;
            if (!(await confirmDelete(`Delete ${c.title ? `"${c.title}"` : "this note"}?`))) return;
            deleteCard(colId, c.id);
            setEditingCard(null);
          }}
          onArchive={() => {
            archiveCard(editingCard.colId, editingCard.card);
            setEditingCard(null);
          }}
          onClose={() => setEditingCard(null)}
        />
      )}

      {adjustingCover && adjustingCover.card.images.length > 0 && (
        <CoverAdjuster
          fileName={adjustingCover.card.images[0]}
          initialX={adjustingCover.card.coverX}
          initialY={adjustingCover.card.coverY}
          initialZoom={adjustingCover.card.coverZoom}
          onSave={(x, y, zoom) => {
            saveCard(adjustingCover.colId, {
              ...adjustingCover.card,
              coverX: x,
              coverY: y,
              coverZoom: zoom,
            });
            setAdjustingCover(null);
          }}
          onClose={() => setAdjustingCover(null)}
        />
      )}

      <BuyPage p={purchase} />
      <PurchaseAlert p={purchase} />
      {IS_ANDROID && <GpPage gp={gp} />}

      {confirmState && (
        <ConfirmDialog
          message={confirmState.message}
          okLabel={confirmState.okLabel}
          onConfirm={() => {
            confirmState.resolve(true);
            setConfirmState(null);
          }}
          onCancel={() => {
            confirmState.resolve(false);
            setConfirmState(null);
          }}
        />
      )}
    </div>
  );
}

// ── Themed confirmation dialog ──
function ConfirmDialog({
  message,
  okLabel,
  onConfirm,
  onCancel,
}: {
  message: string;
  okLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useBack(true, onCancel);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
      if (e.key === "Enter") onConfirm();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel, onConfirm]);

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="confirm-modal" onClick={(e) => e.stopPropagation()}>
        <p className="confirm-message">{message}</p>
        <div className="modal-actions">
          <div className="spacer" />
          <button className="btn btn-ghost" onClick={onCancel}>Cancel</button>
          <button className="btn btn-danger" autoFocus onClick={onConfirm}>
            {okLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Cover image position adjuster: drag the image to set its focal point ──
function CoverAdjuster({
  fileName,
  initialX,
  initialY,
  initialZoom,
  onSave,
  onClose,
}: {
  fileName: string;
  initialX: number;
  initialY: number;
  initialZoom: number;
  onSave: (x: number, y: number, zoom: number) => void;
  onClose: () => void;
}) {
  const [x, setX] = useState(initialX);
  const [y, setY] = useState(initialY);
  const [zoom, setZoom] = useState(initialZoom);
  useBack(true, onClose);
  const frameRef = useRef<HTMLDivElement | null>(null);

  const clamp = (v: number) => Math.max(0, Math.min(100, v));

  const onPointerDown = (e: ReactPointerEvent) => {
    const frame = frameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const baseX = x;
    const baseY = y;
    const move = (ev: PointerEvent) => {
      const dx = ((ev.clientX - startX) / rect.width) * 100;
      const dy = ((ev.clientY - startY) / rect.height) * 100;
      setX(clamp(baseX - dx));
      setY(clamp(baseY - dy));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // Scroll to zoom. Non-passive so we can stop the page from scrolling.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setZoom((z) => Math.max(1, Math.min(3, z - e.deltaY * 0.0015)));
    };
    frame.addEventListener("wheel", onWheel, { passive: false });
    return () => frame.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <div
      className="modal-overlay"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="cover-modal" onClick={(e) => e.stopPropagation()}>
        <div className="cover-frame" ref={frameRef} onPointerDown={onPointerDown}>
          <NoteImage
            fileName={fileName}
            className="cover-frame-img"
            style={{
              objectPosition: `${x}% ${y}%`,
              transform: `scale(${zoom})`,
              transformOrigin: `${x}% ${y}%`,
            }}
          />
        </div>
        {IS_PHONE && (
          <input
            className="a-zoom"
            type="range"
            aria-label="Zoom"
            min={1}
            max={3}
            step={0.01}
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
          />
        )}
        <span className="modal-hint">
          {IS_PHONE ? "Drag to reposition, slide to zoom" : "Drag to reposition, scroll to zoom"}
        </span>
        <div className="modal-actions">
          <button
            className="btn btn-ghost"
            onClick={() => {
              setX(50);
              setY(50);
              setZoom(1);
            }}
          >
            Reset
          </button>
          <div className="spacer" />
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-accent" onClick={() => onSave(x, y, zoom)}>Save</button>
        </div>
      </div>
    </div>
  );
}

// ── Shared label picker (assign a label + rename each color) ──
function LabelPicker({
  labels,
  currentLabel,
  onAssign,
  onRename,
}: {
  labels: Record<string, string>;
  currentLabel: string;
  onAssign: (color: string) => void;
  onRename: (color: string, name: string) => void;
}) {
  return (
    <div className="label-picker">
      {LABELS.map((color) => (
        <div className="label-pick-row" key={color}>
          <button
            type="button"
            className={"label-color" + (currentLabel === color ? " active" : "")}
            style={{ background: LABEL_COLORS[color], color: LABEL_TEXT[color] }}
            onClick={() => onAssign(color)}
            title="Use this label"
          >
            {currentLabel === color ? AI.tickTiny : ""}
          </button>
          <input
            className="label-name-input"
            value={labels[color] ?? ""}
            placeholder={`${color} (name optional)`}
            onChange={(e) => onRename(color, e.target.value)}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      ))}
      <button type="button" className="label-clear" onClick={() => onAssign("")}>
        {currentLabel === "" ? AI.tickTiny : null}No label
      </button>
    </div>
  );
}

// ── Collapsed label dropdown: a trigger that shows the current label, and
//    a popover (with color + name) to pick or rename. Shared by the note
//    editor and the right-click menu. ──
function LabelDropdown({
  labels,
  currentLabel,
  onAssign,
  onRename,
  direction = "down",
}: {
  labels: Record<string, string>;
  currentLabel: string;
  onAssign: (color: string) => void;
  onRename: (color: string, name: string) => void;
  direction?: "up" | "down";
}) {
  const [open, setOpen] = useState(false);
  useBack(open, () => setOpen(false));
  return (
    <div className="label-control">
      <button type="button" className="label-trigger" onClick={() => setOpen((v) => !v)}>
        {currentLabel ? (
          <span
            className="trigger-chip"
            style={{ background: LABEL_COLORS[currentLabel], color: LABEL_TEXT[currentLabel] }}
          >
            {labels[currentLabel] || currentLabel}
          </span>
        ) : (
          <span className="trigger-none">No label</span>
        )}
        <span className="trigger-caret">{IS_PHONE ? AI.chevronDown : "▾"}</span>
      </button>
      {open && (
        <>
          <div className="label-popover-backdrop" onClick={() => setOpen(false)} />
          <div className={"label-popover" + (direction === "up" ? " up" : "")}>
            <LabelPicker
              labels={labels}
              currentLabel={currentLabel}
              onAssign={(c) => {
                onAssign(c);
                setOpen(false);
              }}
              onRename={onRename}
            />
          </div>
        </>
      )}
    </div>
  );
}

// ── The room the app's own files take up, as one bar split by what they are,
//    the way a phone shows its storage. The list under it carries the same
//    colours with the figures, so the bar never has to be read on its own. ──
const CACHE_PARTS = [
  { key: "notes", label: "Notes", hint: "Titles, writing, labels and layout" },
  { key: "images", label: "Images", hint: IS_PHONE ? "Pictures added to notes" : "Pictures pasted into notes" },
  { key: "pdfs", label: "PDFs", hint: "Files attached to notes" },
  { key: "other", label: "Other", hint: "Settings, sign-in details and backups" },
] as const;

function CacheBreakdown({ cache }: { cache: CacheSize }) {
  const parts = CACHE_PARTS.map((p) => ({ ...p, bytes: cache[p.key] })).filter(
    (p) => p.bytes > 0
  );

  if (!cache.total) {
    return (
      <p className="account-hint">
        Nothing stored yet. Notes, images and PDFs you add will show up here.
      </p>
    );
  }

  return (
    <div className="cache-panel">
      <p className="cache-total">
        {formatBytes(cache.total)} <span>{IS_PHONE ? "on this device" : "on this computer"}</span>
      </p>
      <div
        className="cache-bar"
        role="img"
        aria-label={parts
          .map((p) => `${p.label} ${formatBytes(p.bytes)}`)
          .join(", ")}
      >
        {parts.map((p) => (
          <span
            key={p.key}
            className={"cache-slice is-" + p.key}
            // Every slice stays wide enough to see, however small the share.
            style={{ flexGrow: Math.max(p.bytes / cache.total, 0.02) }}
          />
        ))}
      </div>
      <ul className="cache-list">
        {CACHE_PARTS.map((p) => (
          <li key={p.key}>
            <span className={"cache-dot is-" + p.key} aria-hidden="true" />
            <span className="cache-name">
              {p.label}
              <span className="cache-hint">{p.hint}</span>
            </span>
            <span className="cache-figure">
              {formatBytes(cache[p.key])}
              <span className="cache-share">
                {Math.round((cache[p.key] / cache.total) * 100)}%
              </span>
            </span>
          </li>
        ))}
      </ul>
      {!IS_PHONE && (
      <p className="account-hint">
        {isMac
          ? "The web view this app runs in keeps a cache of its own. That one is not counted here: macOS looks after it by itself."
          : "The web browser Windows lends this app keeps a cache of its own. That one is not counted here: Windows clears it by itself."}
      </p>
      )}
    </div>
  );
}

// ── The close cross. Drawn, not typed: the ✕ character carries uneven side
//    bearings, so it never sat in the middle of its button. ──
function CloseIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 6 18 18M18 6 6 18" />
    </svg>
  );
}

// ── The account panel inside Settings. One panel, six states. There is no
//    sync code anywhere in here: signing in fetches it and nothing shows it. ──
function AccountPanel({
  email: signedInAs,
  syncState,
  busy,
  status,
  statusBad,
  onUseAccount,
  onVerify,
  onResend,
  onForgot,
  onReset,
  onSignOut,
  onDeleteAccount,
}: {
  email: string;
  syncState: "off" | "idle" | "busy" | "failed";
  busy: boolean;
  status: string;
  statusBad: boolean;
  onUseAccount: (
    action: "signup" | "login",
    email: string,
    password: string
  ) => Promise<boolean | "verify">;
  onVerify: (email: string, token: string) => Promise<boolean>;
  onResend: (email: string) => Promise<boolean>;
  onForgot: (email: string) => Promise<boolean>;
  onReset: (email: string, token: string, password: string) => Promise<boolean>;
  onSignOut: () => void;
  onDeleteAccount: (password: string) => void;
}) {
  const [mode, setMode] = useState<"login" | "signup" | "forgot" | "reset" | "verify">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [verifyToken, setVerifyToken] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deletePassword, setDeletePassword] = useState("");
  // Set when the confirm box is opened from the sign in screen with no address
  // typed, so the box asks for the address as well as the code.
  const [needEmail, setNeedEmail] = useState(false);
  // Stays put until the next step, unlike the top bar's passing message.
  const [notice, setNotice] = useState("");

  const clearAccountForm = () => {
    setPassword("");
    setConfirmPassword("");
    setResetToken("");
    setVerifyToken("");
  };

  const go = (next: typeof mode, message = "") => {
    clearAccountForm();
    setNotice(message);
    setNeedEmail(false);
    setMode(next);
  };

  const submit = async () => {
    if (mode === "forgot") {
      if (await onForgot(email))
        go(
          "reset",
          `If ${email.trim().toLowerCase()} has an account, a six digit code is on its way. Enter it below with a new password. The code lasts 15 minutes.`
        );
      return;
    }
    if (mode === "reset") {
      if (await onReset(email, resetToken, password)) clearAccountForm();
      return;
    }
    if (mode === "verify") {
      if (await onVerify(email, verifyToken)) clearAccountForm();
      return;
    }
    const wasSignup = mode === "signup";
    const result = await onUseAccount(mode, email, password);
    if (result === "verify") {
      go(
        "verify",
        wasSignup
          ? `Account created. A six digit code has been emailed to ${email.trim().toLowerCase()}. Enter it below to confirm the address. Check your spam folder if it does not arrive within a minute.`
          : `This address is not confirmed yet, so a fresh six digit code has been emailed to ${email.trim().toLowerCase()}. Enter it below.`
      );
    } else if (result) clearAccountForm();
  };

  if (signedInAs) {
    return (
      <div className="account-panel">
        {deleting ? (
          <>
            <p className="account-hint">
              Type your password to delete the account for <strong>{signedInAs}</strong>. Your
              boards and notes stay on this {IS_PHONE ? "device" : "computer"}.
            </p>
            <input
              autoFocus
              className="account-input"
              type="password"
              placeholder="Your password"
              value={deletePassword}
              onChange={(e) => setDeletePassword(e.target.value)}
            />
            <div className="account-actions">
              <button
                className="btn btn-ghost danger"
                disabled={busy}
                onClick={() => {
                  onDeleteAccount(deletePassword);
                  setDeletePassword("");
                  setDeleting(false);
                }}
              >
                Delete my account
              </button>
              <button
                className="btn btn-ghost"
                onClick={() => {
                  setDeletePassword("");
                  setDeleting(false);
                }}
              >
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="account-hint">
              Signed in as <strong>{signedInAs}</strong>.{" "}
              {syncState === "failed"
                ? "Cannot reach the service right now, your work is safe on this device."
                : syncState === "busy"
                  ? "Syncing..."
                  : "Your boards are kept in step across your devices."}
            </p>
            {status && (
              <p
                className={"account-status" + (statusBad ? " bad" : "")}
                role={statusBad ? "alert" : "status"}
              >
                {status}
              </p>
            )}
            <div className="account-actions">
              <button className="btn btn-ghost" disabled={busy} onClick={onSignOut}>
                Sign out
              </button>
              <button className="btn btn-ghost danger" disabled={busy} onClick={() => setDeleting(true)}>
                Delete account
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="account-panel">
      {mode === "verify" ? (
        needEmail ? (
          <p className="account-hint">
            Type the address you signed up with and the six digit code from the email. A code lasts
            15 minutes.
          </p>
        ) : (
          <p className="account-hint">
            Enter the six digit code emailed to <strong>{email}</strong> to confirm the address. The
            code lasts 15 minutes.
          </p>
        )
      ) : mode === "forgot" ? (
        <p className="account-hint">
          We will email you a six digit code to set a new password.
        </p>
      ) : mode === "reset" ? (
        <p className="account-hint">
          Enter the code from the email and pick a new password.
        </p>
      ) : (
        <p className="account-hint">
          An account keeps your boards in step across your devices. Only the text is synced.
        </p>
      )}

      {(mode !== "verify" || needEmail) && (
        <input
          autoFocus={mode === "verify"}
          className="account-input"
          type="email"
          placeholder="Email address"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || busy || mode === "signup") return;
            void submit();
          }}
        />
      )}

      {mode === "verify" && (
        <input
          autoFocus={!needEmail}
          className="account-input"
          placeholder="Six digit code"
          inputMode="numeric"
          value={verifyToken}
          onChange={(e) => setVerifyToken(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || busy) return;
            void submit();
          }}
        />
      )}

      {mode === "reset" && (
        <input
          className="account-input"
          placeholder="Six digit code"
          inputMode="numeric"
          value={resetToken}
          onChange={(e) => setResetToken(e.target.value)}
        />
      )}

      {(mode === "login" || mode === "signup" || mode === "reset") && (
        <input
          className="account-input"
          type="password"
          placeholder={mode === "reset" ? "New password" : "Password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || busy || mode === "signup") return;
            void submit();
          }}
        />
      )}

      {mode === "signup" && (
        <input
          className="account-input"
          type="password"
          placeholder="Retype the password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || busy || password !== confirmPassword) return;
            void submit();
          }}
        />
      )}
      {mode === "signup" && confirmPassword.length > 0 && password !== confirmPassword && (
        <p className="account-hint">The passwords do not match.</p>
      )}

      <button
        className="btn btn-accent"
        disabled={busy || (mode === "signup" && password !== confirmPassword)}
        onClick={() => void submit()}
      >
        {busy
          ? "Working..."
          : mode === "signup"
            ? "Create Account"
            : mode === "verify"
              ? "Confirm the address"
              : mode === "forgot"
                ? "Email me a code"
                : mode === "reset"
                  ? "Set the password"
                  : "Sign in"}
      </button>

      {notice && (
        <p className="account-status" role="status">
          {notice}
        </p>
      )}
      {status && (
        <p
          className={"account-status" + (statusBad ? " bad" : "")}
          role={statusBad ? "alert" : "status"}
        >
          {status}
        </p>
      )}

      <div className="account-links">
        {mode === "login" && (
          <>
            <button className="account-link" onClick={() => go("signup")}>
              Create Account
            </button>
            <span className="account-sep" aria-hidden="true">
              |
            </span>
            <button className="account-link" onClick={() => go("forgot")}>
              Forgot Password
            </button>
            <span className="account-sep" aria-hidden="true">
              |
            </span>
            <button
              className="account-link"
              onClick={() => {
                clearAccountForm();
                setNotice("");
                setNeedEmail(!email.trim());
                setMode("verify");
              }}
            >
              Verify Email
            </button>
          </>
        )}
        {mode === "verify" && (
          <>
            <button
              className="account-link"
              disabled={busy}
              onClick={async () => {
                if (!(await onResend(email))) return;
                setNotice(
                  "If that address is waiting to be confirmed, a new six digit code is on its way. It lasts 15 minutes, and any earlier code stops working."
                );
              }}
            >
              Resend Verification Code
            </button>
            <span className="account-sep" aria-hidden="true">
              |
            </span>
          </>
        )}
        {mode !== "login" && (
          <button className="account-link" onClick={() => go("login")}>
            Back to sign in
          </button>
        )}
      </div>
    </div>
  );
}

// ── Rich text box for a note's details (bold, italic, strikethrough, code
//    block, bullet and numbered lists). The box is uncontrolled: its HTML is
//    set once on mount so typing never moves the caret. ──
function RichEditor({
  html,
  onChange,
  placeholder,
}: {
  html: string;
  onChange: (html: string) => void;
  placeholder: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [empty, setEmpty] = useState(() => bodyIsEmpty(html));
  // Which buttons are lit for whatever the caret is currently sitting in.
  const [on, setOn] = useState<Record<string, boolean>>({});
  // The link window. Typing in it takes the caret out of the writing, so the
  // selection is put aside when it opens and restored when it closes.
  const [linkBar, setLinkBar] = useState(false);
  const [linkValue, setLinkValue] = useState("");
  const [linkText, setLinkText] = useState("");
  const savedRange = useRef<Range | null>(null);

  useEffect(() => {
    if (ref.current) ref.current.innerHTML = bodyToHtml(html);
    // Only on mount: re-setting the HTML while typing would jump the caret.
  }, []);

  const refreshState = useCallback(() => {
    const box = ref.current;
    if (!box) return;
    const node = window.getSelection()?.anchorNode ?? null;
    const anchor = node instanceof Element ? node : (node?.parentElement ?? null);
    if (!anchor || !box.contains(anchor)) {
      setOn({});
      return;
    }
    setOn({
      bold: document.queryCommandState("bold"),
      italic: document.queryCommandState("italic"),
      strikeThrough: document.queryCommandState("strikeThrough"),
      insertUnorderedList: document.queryCommandState("insertUnorderedList"),
      insertOrderedList: document.queryCommandState("insertOrderedList"),
      pre: !!anchor.closest("pre"),
      link: !!anchor.closest("a"),
    });
  }, []);

  useEffect(() => {
    document.addEventListener("selectionchange", refreshState);
    return () => document.removeEventListener("selectionchange", refreshState);
  }, [refreshState]);

  const sync = () => {
    const el = ref.current;
    if (!el) return;
    onChange(el.innerHTML);
    setEmpty(bodyIsEmpty(el.innerHTML));
    refreshState();
  };

  const run = (cmd: string, value?: string) => {
    ref.current?.focus();
    document.execCommand(cmd, false, value);
    sync();
  };

  // formatBlock toggles: a second click on an existing code block undoes it.
  const codeBlock = () => {
    ref.current?.focus();
    const node = window.getSelection()?.anchorNode ?? null;
    const el = node instanceof Element ? node : (node?.parentElement ?? null);
    document.execCommand("formatBlock", false, el?.closest("pre") ? "div" : "pre");
    sync();
  };

  // Opens the address bar. The selection is remembered here, while the caret is
  // still in the writing, and an existing link fills the box so it can be
  // edited rather than retyped.
  const openLinkBar = () => {
    const sel = window.getSelection();
    const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    if (!range || !ref.current?.contains(range.commonAncestorContainer)) {
      ref.current?.focus();
      return;
    }
    savedRange.current = range.cloneRange();
    const node = range.commonAncestorContainer;
    const el = node instanceof Element ? node : node.parentElement;
    const anchor = el?.closest("a");
    setLinkValue(anchor?.getAttribute("href") ?? "");
    // Whatever is selected becomes the words to show, so the usual case is:
    // select the words, paste the address, done.
    setLinkText(anchor ? (anchor.textContent ?? "") : range.toString());
    setLinkBar(true);
  };

  const restoreRange = () => {
    const range = savedRange.current;
    if (!range) return false;
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    ref.current?.focus();
    return true;
  };

  const closeLinkBar = () => {
    setLinkBar(false);
    setLinkValue("");
    setLinkText("");
  };
  useBack(linkBar, closeLinkBar);

  const applyLink = () => {
    const href = safeHref(linkValue);
    if (!href) return;
    if (!restoreRange()) return;
    // The words are optional: with that box left empty the address shows itself.
    const shown = (linkText.trim() || linkValue.trim())
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    document.execCommand(
      "insertHTML",
      false,
      `<a href="${href.replace(/"/g, "&quot;")}" rel="noreferrer">${shown}</a>&nbsp;`
    );
    closeLinkBar();
    sync();
  };

  const removeLink = () => {
    if (restoreRange()) document.execCommand("unlink");
    closeLinkBar();
    sync();
  };

  // A link inside the writing opens in the browser rather than putting the
  // caret in the middle of it.
  const onEditorClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement).closest("a[href]");
    if (!anchor) return;
    e.preventDefault();
    const href = safeHref(anchor.getAttribute("href") ?? "");
    if (href) void openUrl(href).catch(() => {});
  };

  // Paste as plain text so outside formatting never leaks in. Image pastes are
  // left alone so the note editor's own handler can store them.
  const onPaste = (e: ReactClipboardEvent) => {
    const items = e.clipboardData?.items;
    const hasImage =
      !!items &&
      Array.from(items).some((i) => i.kind === "file" && i.type.startsWith("image/"));
    if (hasImage) return;
    e.preventDefault();
    document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
    sync();
  };

  const tool = (key: string, title: string, icon: ReactNode, onClick: () => void) => (
    <button
      type="button"
      className={"rt-btn" + (on[key] ? " is-on" : "")}
      title={title}
      aria-pressed={!!on[key]}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {icon}
    </button>
  );

  const svg = (children: ReactNode) => (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );

  return (
    <div className="rt-wrap">
      <div className="rt-toolbar">
        {tool(
          "bold",
          "Bold",
          svg(<path d="M7 5h4.6a3.1 3.1 0 0 1 0 6.2H7zM7 11.2h5.2a3.4 3.4 0 0 1 0 6.8H7z" />),
          () => run("bold")
        )}
        {tool("italic", "Italic", svg(<path d="M15 5h-4M13 19H9M14.5 5 10 19" />), () =>
          run("italic")
        )}
        {tool(
          "strikeThrough",
          "Strikethrough",
          svg(
            <path d="M4 12h16M16.5 8.2C15.9 6.2 14.2 5 11.8 5 9.2 5 7.5 6.3 7.5 8.2c0 1.3.9 2.3 2.5 2.9M7.6 15.4c.5 2.1 2.4 3.4 4.8 3.4 2.7 0 4.5-1.3 4.5-3.3 0-.6-.1-1.1-.4-1.6" />
          ),
          () => run("strikeThrough")
        )}
        {tool("pre", "Code block", svg(<path d="m9 7-5 5 5 5M15 7l5 5-5 5" />), codeBlock)}
        {tool(
          "insertUnorderedList",
          "Bullet list",
          svg(
            <>
              <path d="M9 6h11M9 12h11M9 18h11" />
              <circle cx="4.5" cy="6" r="1.3" fill="currentColor" stroke="none" />
              <circle cx="4.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
              <circle cx="4.5" cy="18" r="1.3" fill="currentColor" stroke="none" />
            </>
          ),
          () => run("insertUnorderedList")
        )}
        {tool(
          "insertOrderedList",
          "Numbered list",
          svg(
            <>
              <path d="M9 6h11M9 12h11M9 18h11" />
              <path
                d="M3 4.6 4.3 4v4M3 10.6a1.3 1.3 0 1 1 2.2 1L3 14.6h2.4M3 16.4h2.2L3.9 18a1.3 1.3 0 1 1-.7 2.2"
                strokeWidth="1.5"
              />
            </>
          ),
          () => run("insertOrderedList")
        )}
        {tool(
          "link",
          "Link",
          svg(
            <>
              <path d="M10 13.5a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1.5 1.5" />
              <path d="M14 10.5a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1.5-1.5" />
            </>
          ),
          openLinkBar
        )}
      </div>
      {linkBar && (
        <div className="modal-overlay" onClick={(e) => e.stopPropagation()}>
          <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
            <div className="settings-head">
              <h2 className="settings-title">{on.link ? "Edit link" : "Add a link"}</h2>
              <span className="settings-control">
                <button
                  type="button"
                  className="settings-close"
                  title="Close"
                  onClick={closeLinkBar}
                >
                  <CloseIcon />
                </button>
              </span>
            </div>
            <label className="link-field">
              <span className="link-label">
                Address <span className="link-required">*</span>
              </span>
              <input
                autoFocus
                className="account-input"
                placeholder="Paste a web address"
                value={linkValue}
                onChange={(e) => setLinkValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  applyLink();
                }}
              />
            </label>
            <label className="link-field">
              <span className="link-label">Words to show (optional)</span>
              <input
                className="account-input"
                placeholder="What the link says"
                value={linkText}
                onChange={(e) => setLinkText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  applyLink();
                }}
              />
              <span className="link-hint">Left empty, the note shows the address itself.</span>
            </label>
            <div className="modal-actions">
              {on.link && (
                <button className="btn btn-ghost danger" onClick={removeLink}>
                  Remove link
                </button>
              )}
              <div className="spacer" />
              <button className="btn btn-ghost" onClick={closeLinkBar}>
                Cancel
              </button>
              <button
                className="btn btn-accent"
                disabled={!safeHref(linkValue)}
                onClick={applyLink}
              >
                Insert
              </button>
            </div>
          </div>
        </div>
      )}
      <div
        ref={ref}
        className={"modal-body rt-editor" + (empty ? " is-empty" : "")}
        contentEditable
        suppressContentEditableWarning
        data-placeholder={placeholder}
        onInput={sync}
        onBlur={sync}
        onPaste={onPaste}
        onClick={onEditorClick}
      />
    </div>
  );
}

// ── Quick-add composer: a single line that expands to reveal a details
//    field once you click into it (so people see details are possible). ──
function Composer({ onAdd }: { onAdd: (title: string, body: string) => void }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [active, setActive] = useState(false);
  const expanded = active || title.trim().length > 0 || body.trim().length > 0;

  const submit = () => {
    const t = title.trim();
    if (!t) return;
    onAdd(t, body.trim());
    setTitle("");
    setBody("");
    setActive(false);
  };

  return (
    <div
      className={"composer" + (expanded ? " expanded" : "")}
      onFocus={() => setActive(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setActive(false);
      }}
    >
      <textarea
        className="composer-input"
        placeholder="Write a note..."
        value={title}
        rows={expanded ? 2 : 1}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
        }}
      />
      {expanded && (
        <>
          <textarea
            className="composer-input composer-details"
            placeholder="Details (optional)"
            value={body}
            rows={3}
            onChange={(e) => setBody(e.target.value)}
          />
          <button
            className="btn btn-accent composer-add"
            onClick={submit}
            disabled={!title.trim()}
          >
            Add
          </button>
        </>
      )}
    </div>
  );
}

// ── Modal editor for a single card ──
function CardEditor({
  card,
  labels,
  onRenameLabel,
  onSave,
  onDelete,
  onArchive,
  onClose,
  colId,
  columns,
  cardView,
  onDuplicate,
  onCopy,
}: {
  card: Card;
  labels: Record<string, string>;
  onRenameLabel: (color: string, name: string) => void;
  // toColId: the phone's note page can move the note to another column.
  onSave: (c: Card, toColId?: string) => void;
  onDelete: () => void;
  onArchive: () => void;
  onClose: () => void;
  colId: string;
  columns: Column[];
  cardView: CardView;
  onDuplicate: () => void;
  onCopy: (mode: "title" | "both") => void;
}) {
  const [title, setTitle] = useState(card.title);
  // The phone's note page: which column, and how much of the note shows.
  const [toCol, setToCol] = useState(colId);
  const [noteView, setNoteView] = useState<CardView>(card.view ?? cardView);
  const imageInput = useRef<HTMLInputElement | null>(null);
  const pdfInput = useRef<HTMLInputElement | null>(null);
  const [body, setBody] = useState(card.body);
  const [label, setLabel] = useState(card.label);
  const [images, setImages] = useState<string[]>(card.images);
  const [files, setFiles] = useState<NoteFile[]>(card.files ?? []);
  const [imageMeta, setImageMeta] = useState<Record<string, { orig: number; size: number }>>(
    card.imageMeta ?? {}
  );
  const [coverX, setCoverX] = useState(card.coverX);
  const [coverY, setCoverY] = useState(card.coverY);
  const [coverZoom, setCoverZoom] = useState(card.coverZoom);
  const [showCover, setShowCover] = useState(false);
  // Highlighted right after something is added, so the point lands then.
  const [justAttached, setJustAttached] = useState(false);
  const [attachError, setAttachError] = useState("");
  // The PDF just attached, while we ask what to do with it.
  const [pdfChoice, setPdfChoice] = useState<NoteFile | null>(null);
  // iPhone and iPad: the PDF open on its own page.
  const [viewPdf, setViewPdf] = useState<NoteFile | null>(null);
  const [extracting, setExtracting] = useState(false);
  // Bumped to remount the details box after text is added to it.
  const [editorKey, setEditorKey] = useState(0);
  // Images pasted in THIS session (not yet saved). We keep each one's original
  // blob so its per-image "Compress" box can be ticked/unticked freely; the
  // compression is only committed to disk when the card is saved. Once a card is
  // saved and reopened, its images are no longer in here, so the box is gone.
  const sessionImages = useRef<
    Map<string, { origBlob: Blob; origSize: number; compressed?: { blob: Blob; size: number } }>
  >(new Map());
  const [compressPick, setCompressPick] = useState<Record<string, boolean>>({});
  // Pre-rotation files, deleted from disk only when the card is saved (so Cancel
  // keeps the note's original images intact).
  const replacedOnSave = useRef<string[]>([]);
  useBack(true, onClose);
  useBack(pdfChoice !== null, () => setPdfChoice(null));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const handlePaste = async (e: ReactClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const wasEmpty = images.length === 0;
    let added = false;
    for (const item of Array.from(items)) {
      if (item.kind !== "file") continue;
      // A PDF copied in the file manager arrives here just like a screenshot.
      if (item.type === "application/pdf") {
        e.preventDefault();
        const file = item.getAsFile();
        if (!file) continue;
        const name = `${uid()}.pdf`;
        const label = file.name || "document.pdf";
        try {
          const b64 = await blobToBase64(file);
          await invoke("put_file", { fileName: name, dataBase64: b64 });
          setFiles((prev) => [...prev, { name, label }]);
          setJustAttached(true);
          setPdfChoice({ name, label });
        } catch (err) {
          setAttachError(err instanceof Error ? err.message : "Could not attach that PDF");
        }
        continue;
      }
      if (item.type.startsWith("image/")) {
        e.preventDefault();
        const file = item.getAsFile();
        if (!file) continue;
        const fileName = `${uid()}.${extFromMime(item.type)}`;
        try {
          const b64 = await blobToBase64(file);
          await invoke("save_image", { fileName, dataBase64: b64 });
          sessionImages.current.set(fileName, { origBlob: file, origSize: file.size });
          setImages((prev) => [...prev, fileName]);
          setImageMeta((prev) => ({
            ...prev,
            [fileName]: { orig: file.size, size: file.size },
          }));
          // Ticked from the start: a full size screenshot is several hundred
          // times the writing beside it. Untick it to keep the original.
          void toggleImageCompress(fileName, true);
          added = true;
        } catch (err) {
          setAttachError(err instanceof Error ? err.message : "Could not attach that image");
        }
      }
    }
    // First image on this note becomes the cover: let them frame it right away.
    if (added) setJustAttached(true);
    if (wasEmpty && added) setShowCover(true);
  };

  // The phone has no paste for pictures and files: they are picked instead.
  const pickImages = async (list: FileList | null) => {
    if (!list) return;
    const wasEmpty = images.length === 0;
    let added = false;
    for (const file of Array.from(list)) {
      if (!file.type.startsWith("image/")) continue;
      const fileName = `${uid()}.${extFromMime(file.type)}`;
      try {
        const b64 = await blobToBase64(file);
        await invoke("save_image", { fileName, dataBase64: b64 });
        sessionImages.current.set(fileName, { origBlob: file, origSize: file.size });
        setImages((prev) => [...prev, fileName]);
        setImageMeta((prev) => ({ ...prev, [fileName]: { orig: file.size, size: file.size } }));
        void toggleImageCompress(fileName, true);
        added = true;
      } catch (err) {
        setAttachError(err instanceof Error ? err.message : "Could not attach that image");
      }
    }
    if (added) setJustAttached(true);
    if (wasEmpty && added) setShowCover(true);
  };
  const pickPdfs = async (list: FileList | null) => {
    if (!list) return;
    let last: NoteFile | null = null;
    for (const file of Array.from(list)) {
      const name = `${uid()}.pdf`;
      const label = file.name || "document.pdf";
      try {
        const b64 = await blobToBase64(file);
        await invoke("put_file", { fileName: name, dataBase64: b64 });
        setFiles((prev) => [...prev, { name, label }]);
        setJustAttached(true);
        last = { name, label };
      } catch (err) {
        setAttachError(err instanceof Error ? err.message : "Could not attach that PDF");
      }
    }
    if (last) setPdfChoice(last);
  };

  const removeImage = (fileName: string) => {
    setImages((prev) => prev.filter((f) => f !== fileName));
    setImageMeta((prev) => {
      const next = { ...prev };
      delete next[fileName];
      return next;
    });
    sessionImages.current.delete(fileName);
    setCompressPick((prev) => {
      const next = { ...prev };
      delete next[fileName];
      return next;
    });
    invoke("delete_image", { fileName }).catch(() => {});
  };

  // ── Attached PDFs ──
  const attachPdf = async () => {
    try {
      const picked = await open({
        multiple: true,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      let last: NoteFile | null = null;
      for (const source of paths) {
        if (typeof source !== "string") continue;
        const label = source.split(/[\\/]/).pop() || "document.pdf";
        const name = `${uid()}.pdf`;
        try {
          await invoke("attach_file", { source, fileName: name });
          setFiles((prev) => [...prev, { name, label }]);
          setJustAttached(true);
          last = { name, label };
        } catch (err) {
          setAttachError(err instanceof Error ? err.message : "Could not attach that PDF");
        }
      }
      if (last) setPdfChoice(last);
    } catch {
      // picker cancelled
    }
  };

  const openPdf = async (name: string, label?: string) => {
    try {
      // The phone hands the file to its PDF app (MainActivity.viewPrivateFile).
      if (IS_ANDROID) {
        await invoke("open_attached", { fileName: name, label });
        return;
      }
      // iPhone and iPad: no other app can open a file in this app's own
      // folder, so the PDF opens on a page of its own here.
      if (IS_IOS) {
        setViewPdf({ name, label: label || "PDF" });
        return;
      }
      const path = await invoke<string>("file_path", { fileName: name });
      await openPath(path);
    } catch (err) {
      setAttachError(
        err instanceof Error ? err.message : typeof err === "string" ? err : "Could not open that PDF"
      );
    }
  };

  /** Pull the text out of an attached PDF and add it to the note's details. */
  const extractPdfText = async (file: NoteFile) => {
    setExtracting(true);
    try {
      const b64 = await invoke<string>("read_file", { fileName: file.name });
      const text = await pdfToText(b64);
      if (!text) {
        setAttachError("No text found in that PDF. It may be a scan of a page.");
        return;
      }
      const block =
        `<div><strong>${file.label.replace(/[<>&]/g, "")}</strong></div>` +
        text
          .split("\n")
          .map((line) =>
            line.trim()
              ? `<div>${line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>`
              : "<div><br></div>"
          )
          .join("");
      setBody((prev) => (bodyIsEmpty(prev) ? block : bodyToHtml(prev) + "<div><br></div>" + block));
      // The details box is uncontrolled, so remount it to show the new text.
      setEditorKey((k) => k + 1);
    } catch (err) {
      setAttachError(err instanceof Error ? err.message : "Could not read that PDF");
    } finally {
      setExtracting(false);
      setPdfChoice(null);
    }
  };

  const removePdf = (name: string) => {
    setFiles((prev) => prev.filter((f) => f.name !== name));
    invoke("delete_file", { fileName: name }).catch(() => {});
  };

  // Make an image the card thumbnail by moving it to the front (images[0] = cover).
  const setAsCover = (fileName: string) => {
    setImages((prev) =>
      prev[0] === fileName ? prev : [fileName, ...prev.filter((f) => f !== fileName)]
    );
  };

  // Rotate an image a quarter turn. The rotated version becomes a new file; the
  // old one is removed on save (see replacedOnSave), so a Cancel is safe.
  const rotateEditorImage = async (fileName: string, degrees: 90 | -90) => {
    const ext = fileName.split(".").pop()?.toLowerCase() || "png";
    const mime = mimeFromName(fileName);
    try {
      const sess = sessionImages.current.get(fileName);
      let srcBlob: Blob;
      if (sess) {
        srcBlob = sess.origBlob;
      } else {
        const b64 = await invoke<string>("load_image", { fileName });
        srcBlob = await (await fetch(`data:${mime};base64,${b64}`)).blob();
      }
      const rotated = await rotateBlob(srcBlob, degrees, mime);
      const newName = `${uid()}.${ext}`;
      await invoke("save_image", { fileName: newName, dataBase64: await blobToBase64(rotated) });
      replacedOnSave.current.push(fileName);
      setImages((prev) => prev.map((f) => (f === fileName ? newName : f)));
      setImageMeta((prev) => {
        const next = { ...prev };
        delete next[fileName];
        next[newName] = { orig: rotated.size, size: rotated.size };
        return next;
      });
      if (sess) {
        sessionImages.current.delete(fileName);
        sessionImages.current.set(newName, { origBlob: rotated, origSize: rotated.size });
        const wasPicked = !!compressPick[fileName];
        setCompressPick((prev) => {
          const next = { ...prev };
          delete next[fileName];
          if (wasPicked) next[newName] = true;
          return next;
        });
        // If Compress was ticked for this image, recompute it for the rotated one.
        if (wasPicked) {
          try {
            const c = await compressImage(rotated);
            const s = sessionImages.current.get(newName);
            if (s && c.size < rotated.size) s.compressed = { blob: c, size: c.size };
            setCompressPick((prev) => ({ ...prev }));
          } catch {
            // leave it uncompressed if it fails
          }
        }
      }
    } catch {
      // ignore a failed rotation
    }
  };

  // Tick/untick a single image's "Compress" box. On the first tick we compute
  // (and cache) the compressed version so the thumbnail can show the saving.
  // Nothing is written to disk here - it's committed when the card is saved.
  const toggleImageCompress = async (fileName: string, checked: boolean) => {
    setCompressPick((prev) => ({ ...prev, [fileName]: checked }));
    if (!checked) return;
    try {
      let sess = sessionImages.current.get(fileName);
      // An image saved on an earlier visit has no blob in hand, so read the one
      // on disk. That is what gets compressed, and what its saving is measured
      // against.
      if (!sess) {
        const b64 = await invoke<string>("load_image", { fileName });
        const blob = await (
          await fetch(`data:${mimeFromName(fileName)};base64,${b64}`)
        ).blob();
        sess = { origBlob: blob, origSize: blob.size };
        sessionImages.current.set(fileName, sess);
      }
      if (!sess.compressed) {
        const c = await compressImage(sess.origBlob);
        sess.compressed = { blob: c, size: c.size };
      }
      setCompressPick((prev) => ({ ...prev })); // re-render to show the projected size
    } catch {
      // leave it as original if compression fails
    }
  };

  // Clicking the backdrop does nothing here on purpose: a note is closed with
  // the X, Cancel or Escape, so a stray click never discards an edit.
  return (
    <div className="modal-overlay">
      <div className="modal" onPaste={handlePaste}>
        <div className="modal-head">
          <input
            className="modal-title"
            autoFocus={!IS_PHONE}
            placeholder="Note title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <button type="button" className="settings-close" title="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <div className="modal-scroll">
        <RichEditor
          key={editorKey}
          html={body}
          onChange={setBody}
          placeholder="Details (optional)"
        />
        {/* Pictures on the left, their controls in the space beside them. */}
        <div className="modal-media">
          <div className="modal-media-main">
        {images.length > 0 && (
          <>
            <div className="modal-images">
              {images.map((fileName) => {
                const meta = imageMeta[fileName];
                const isCover = fileName === images[0];
                const sess = sessionImages.current.get(fileName);
                const picked = !!compressPick[fileName];
                // Original size: from the fresh blob, or from saved meta.
                const origBytes = sess ? sess.origSize : meta ? meta.orig : null;
                // Compressed size: projected (this session) or already saved.
                const compBytes = sess
                  ? picked && sess.compressed && sess.compressed.size < sess.origSize
                    ? sess.compressed.size
                    : null
                  : meta && meta.size < meta.orig
                    ? meta.size
                    : null;
                // Already shrunk on an earlier save: nothing left to offer.
                const alreadySmaller = !sess && !!meta && meta.size < meta.orig;
                return (
                  <div
                    className={"modal-image" + (isCover ? " is-cover" : "")}
                    key={fileName}
                    onClick={() => setAsCover(fileName)}
                    title={
                      isCover
                        ? "This is the card thumbnail"
                        : "Click to use as the card thumbnail"
                    }
                  >
                    <NoteImage fileName={fileName} className="modal-image-img" />
                    {isCover && (
                      <button
                        type="button"
                        className="cover-badge"
                        title="Adjust how this sits on the card"
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowCover(true);
                        }}
                      >
                        Card thumbnail
                      </button>
                    )}
                    {!isCover && <span className="set-cover-hint">Set as thumbnail</span>}
                    <button
                      type="button"
                      className="modal-image-remove"
                      title="Remove image"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeImage(fileName);
                      }}
                    >
                      {IS_PHONE ? AI.close : "✕"}
                    </button>
                    <div className="modal-image-sizes">
                      {/* Hidden only once an image has actually been shrunk:
                          running it through a second time costs quality and
                          saves almost nothing. */}
                      {!alreadySmaller && (
                        <label
                          className="img-compress"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={picked}
                            onChange={(e) => toggleImageCompress(fileName, e.target.checked)}
                          />
                          Compress
                        </label>
                      )}
                      <div className="img-rotate">
                        <button
                          type="button"
                          title="Rotate left"
                          onClick={(e) => {
                            e.stopPropagation();
                            rotateEditorImage(fileName, -90);
                          }}
                        >
                          {IS_PHONE ? AI.rotateLeft : "↺"}
                        </button>
                        <button
                          type="button"
                          title="Rotate right"
                          onClick={(e) => {
                            e.stopPropagation();
                            rotateEditorImage(fileName, 90);
                          }}
                        >
                          {IS_PHONE ? AI.rotateRight : "↻"}
                        </button>
                      </div>
                      {origBytes != null && <span>Original: {fmtBytes(origBytes)}</span>}
                      {compBytes != null && <span>Compressed: {fmtBytes(compBytes)}</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
        {images.length === 0 && !IS_PHONE && (
          <span className="modal-hint">Paste an image ({isMac ? "Cmd+V" : "Ctrl+V"}) to attach it</span>
        )}
          </div>
          <div className="modal-media-side">
            <div className="modal-media-actions">
              {images.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost adjust-cover-btn"
                  onClick={() => setShowCover(true)}
                >
                  {IS_PHONE ? AI.crop : <span aria-hidden="true">◱</span>} Adjust card thumbnail
                </button>
              )}
              {IS_PHONE ? (
                <div className="a-media-btns">
                  <button type="button" className="a-btn" onClick={() => imageInput.current?.click()}>
                    {AI.image} Add Image
                  </button>
                  <button type="button" className="a-btn" onClick={() => pdfInput.current?.click()}>
                    {AI.clip} Attach PDF
                  </button>
                  <input
                    ref={imageInput}
                    type="file"
                    accept="image/*"
                    multiple
                    hidden
                    onChange={(e) => {
                      void pickImages(e.target.files);
                      e.target.value = "";
                    }}
                  />
                  <input
                    ref={pdfInput}
                    type="file"
                    accept="application/pdf"
                    multiple
                    hidden
                    onChange={(e) => {
                      void pickPdfs(e.target.files);
                      e.target.value = "";
                    }}
                  />
                </div>
              ) : (
                <button type="button" className="btn btn-ghost adjust-cover-btn" onClick={attachPdf}>
                  <span aria-hidden="true">📎</span> Attach PDF
                </button>
              )}
            </div>
            <div className="modal-field-row">
              <span className="label-caption">Label</span>
              <LabelDropdown
                labels={labels}
                currentLabel={label}
                onAssign={setLabel}
                onRename={onRenameLabel}
                direction="up"
              />
            </div>
        {files.length > 0 && (
          <div className="pdf-list">
            {files.map((f) => (
              <div className="pdf-row" key={f.name}>
                <button
                  type="button"
                  className="pdf-open"
                  title="Open this PDF"
                  onClick={() => openPdf(f.name, f.label)}
                >
                  <span className="pdf-tag">PDF</span>
                  <span className="pdf-name">{f.label}</span>
                </button>
                <button
                  type="button"
                  className="pdf-remove"
                  title="Remove this PDF"
                  onClick={() => removePdf(f.name)}
                >
                  {IS_PHONE ? AI.close : "✕"}
                </button>
              </div>
            ))}
          </div>
        )}
        {attachError && <span className="attach-error">{attachError}</span>}
            {(images.length > 0 || files.length > 0) && (
              <span className={"local-only-note" + (justAttached ? " is-new" : "")}>
                Images and PDFs stay on this device. Only your text is synced to your account, so
                they will not appear on your other devices.
              </span>
            )}
            {IS_PHONE && (
              <>
                <div className="a-group a-editor-rows">
                  <label className="a-row">
                    <span className="a-row-text">
                      <span className="a-row-label">Column</span>
                    </span>
                    <select value={toCol} onChange={(e) => setToCol(e.target.value)}>
                      {columns.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="a-row">
                    <span className="a-row-text">
                      <span className="a-row-label">Show this note</span>
                      <span className="a-row-desc">Only this note, not the whole board</span>
                    </span>
                    <select
                      value={noteView}
                      onChange={(e) => setNoteView(e.target.value as CardView)}
                    >
                      <option value="details">Title + detail</option>
                      <option value="titles">Title only</option>
                    </select>
                  </label>
                </div>
                <div className="a-group">
                  <button type="button" className="a-row" onClick={onDuplicate}>
                    <span className="a-row-label">Duplicate Note</span>
                  </button>
                  <button type="button" className="a-row" onClick={() => onCopy("title")}>
                    <span className="a-row-label">Copy Title Only</span>
                  </button>
                  <button type="button" className="a-row" onClick={() => onCopy("both")}>
                    <span className="a-row-label">Copy Title + Description</span>
                  </button>
                  <button type="button" className="a-row" onClick={onArchive}>
                    <span className="a-row-label">Archive Note</span>
                  </button>
                  <button type="button" className="a-row danger" onClick={onDelete}>
                    <span className="a-row-label">Delete Note</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
        </div>
        <div className="modal-actions">
          {!IS_PHONE && <button className="btn btn-danger" onClick={onDelete}>Delete</button>}
          {!IS_PHONE && <button className="btn btn-ghost" onClick={onArchive}>Archive</button>}
          <div className="spacer" />
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-accent"
            onClick={async () => {
              // Commit compression for the images the user ticked, then save.
              let finalImages = images;
              const finalMeta = { ...imageMeta };
              for (const fileName of images) {
                const sess = sessionImages.current.get(fileName);
                if (
                  sess &&
                  compressPick[fileName] &&
                  sess.compressed &&
                  sess.compressed.size < sess.origSize
                ) {
                  try {
                    const newName = `${uid()}.jpg`;
                    const newB64 = await blobToBase64(sess.compressed.blob);
                    await invoke("save_image", { fileName: newName, dataBase64: newB64 });
                    await invoke("delete_image", { fileName }).catch(() => {});
                    imageUrlCache.delete(fileName);
                    finalImages = finalImages.map((f) => (f === fileName ? newName : f));
                    finalMeta[newName] = { orig: sess.origSize, size: sess.compressed.size };
                    delete finalMeta[fileName];
                  } catch {
                    // keep the original on failure
                  }
                }
              }
              // Now that we're keeping the changes, drop the pre-rotation files.
              replacedOnSave.current.forEach((f) =>
                invoke("delete_image", { fileName: f }).catch(() => {})
              );
              replacedOnSave.current = [];
              onSave(
                {
                  ...card,
                  title: title.trim(),
                  body: bodyIsEmpty(body) ? "" : body,
                  label,
                  files,
                  images: finalImages,
                  imageMeta: finalMeta,
                  coverX,
                  coverY,
                  coverZoom,
                  // Only the phone's page sets it, and only when it differs from
                  // what the note already had or the board shows.
                  ...(IS_PHONE && noteView !== (card.view ?? cardView) ? { view: noteView } : {}),
                },
                IS_PHONE ? toCol : undefined
              );
            }}
          >
            Save
          </button>
        </div>
      </div>
      {pdfChoice && (
        <div className="modal-overlay" onClick={(e) => e.stopPropagation()}>
          <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="settings-title">PDF attached</h2>
            <p className="modal-text">
              <strong>{pdfChoice.label}</strong> is attached to this note. Would you like its text
              copied into the details as well?
            </p>
            <div className="pdf-choice">
              <button
                className="btn btn-accent"
                disabled={extracting}
                onClick={() => extractPdfText(pdfChoice)}
              >
                {extracting ? "Reading the PDF..." : "Extract text into the details"}
              </button>
              <button
                className="btn btn-ghost"
                disabled={extracting}
                onClick={() => {
                  openPdf(pdfChoice.name, pdfChoice.label);
                  setPdfChoice(null);
                }}
              >
                Open File
              </button>
              <button
                className="btn btn-ghost"
                disabled={extracting}
                onClick={() => setPdfChoice(null)}
              >
                Do nothing. Just attach the file to the note
              </button>
            </div>
            <span className="modal-hint">
              Whichever you pick the file stays attached, and {IS_PHONE ? "tapping" : "clicking"} it
              {IS_IOS ? " opens it." : " opens it in your usual PDF app."}
            </span>
          </div>
        </div>
      )}

      {showCover && images.length > 0 && (
        <CoverAdjuster
          fileName={images[0]}
          initialX={coverX}
          initialY={coverY}
          initialZoom={coverZoom}
          onSave={(x, y, zoom) => {
            setCoverX(x);
            setCoverY(y);
            setCoverZoom(zoom);
            setShowCover(false);
          }}
          onClose={() => setShowCover(false)}
        />
      )}

      {viewPdf && <PdfViewer file={viewPdf} onClose={() => setViewPdf(null)} />}
    </div>
  );
}

// iPhone and iPad: an attached PDF on a page of its own, every page drawn to
// the width of the screen, with a cross to go back to the note.
function PdfViewer({ file, onClose }: { file: NoteFile; onClose: () => void }) {
  const pagesRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const b64 = await invoke<string>("read_file", { fileName: file.name });
        const pdfjs = await loadPdfjs();
        const doc = await pdfjs.getDocument({ data: base64Bytes(b64) }).promise;
        const box = pagesRef.current;
        if (!box || cancelled) return;
        const width = box.clientWidth;
        const ratio = Math.min(window.devicePixelRatio || 1, 3);
        for (let n = 1; n <= doc.numPages && !cancelled; n++) {
          const page = await doc.getPage(n);
          const base = page.getViewport({ scale: 1 });
          const view = page.getViewport({ scale: (width / base.width) * ratio });
          const canvas = document.createElement("canvas");
          canvas.width = Math.floor(view.width);
          canvas.height = Math.floor(view.height);
          canvas.className = "pdf-view-page";
          canvas.style.aspectRatio = `${view.width} / ${view.height}`;
          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          await page.render({ canvasContext: ctx, viewport: view, canvas }).promise;
          if (cancelled) return;
          box.appendChild(canvas);
          if (n === 1) setState("ready");
        }
        void doc.cleanup();
      } catch {
        if (!cancelled) setState("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [file.name]);
  return (
    <div className="pdf-view" role="dialog" aria-modal="true" aria-label={file.label}>
      <div className="pdf-view-head">
        <span className="pdf-view-title">{file.label}</span>
        <button className="a-close" type="button" aria-label="Close" onClick={onClose}>
          {AI.close}
        </button>
      </div>
      <div className="pdf-view-scroll">
        {state !== "ready" && (
          <p className="pdf-view-note">{state === "loading" ? "Opening the PDF..." : "This PDF could not be opened."}</p>
        )}
        <div className="pdf-view-pages" ref={pagesRef} />
      </div>
    </div>
  );
}
