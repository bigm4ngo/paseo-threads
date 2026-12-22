// The only module that touches the DOM. Desktop (Electron) and browser clients run react-native-web;
// on iOS and Android every export is a no-op.
import { Platform } from "react-native";

// The plugin typechecks without the DOM library; declare only what this module uses.
interface StyleElement {
  id: string;
  textContent: string | null;
  remove(): void;
}
interface BrowserFile {
  name: string;
  type: string;
  size: number;
}
interface FileInput {
  type: string;
  multiple: boolean;
  files: ArrayLike<BrowserFile> | null;
  addEventListener(name: "change" | "cancel", fn: () => void, options?: { once: boolean }): void;
  click(): void;
}
interface Reader {
  result: unknown;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(file: BrowserFile): void;
}
interface PasteEvent {
  target: { getAttribute?(name: string): string | null } | null;
  clipboardData: { files: ArrayLike<BrowserFile>; getData(type: string): string } | null;
  preventDefault(): void;
}
interface StorageEvent {
  key: string | null;
}
interface PointerMoveEvent {
  clientY: number;
}
interface KeyEvent {
  key: string;
}
interface WebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
declare const document: {
  addEventListener(name: "paste", fn: (event: PasteEvent) => void, capture: boolean): void;
  removeEventListener(name: "paste", fn: (event: PasteEvent) => void, capture: boolean): void;
  body: { style: { userSelect: string } };
  head: { appendChild(node: StyleElement): void };
  getElementById(id: string): StyleElement | null;
  createElement(tag: "style"): StyleElement;
  createElement(tag: "input"): FileInput;
};
declare const window: {
  addEventListener(name: "storage", fn: (event: StorageEvent) => void): void;
  removeEventListener(name: "storage", fn: (event: StorageEvent) => void): void;
  addEventListener(name: "pointermove", fn: (event: PointerMoveEvent) => void): void;
  removeEventListener(name: "pointermove", fn: (event: PointerMoveEvent) => void): void;
  addEventListener(name: "pointerup" | "pointercancel", fn: () => void): void;
  removeEventListener(name: "pointerup" | "pointercancel", fn: () => void): void;
  addEventListener(name: "keydown", fn: (event: KeyEvent) => void): void;
  removeEventListener(name: "keydown", fn: (event: KeyEvent) => void): void;
};
declare const FileReader: { new (): Reader };

/** Returns the app's localStorage on desktop/web, or undefined on native/blocked storage. */
export function getAppStorage(): WebStorage | undefined {
  if (Platform.OS !== "web") return undefined;
  try {
    return (globalThis as { localStorage?: WebStorage }).localStorage;
  } catch {
    return undefined;
  }
}

/** Subscribes to cross-window localStorage changes for the given keys. */
export function onStorageKeysChange(keys: readonly string[], onChange: () => void): () => void {
  if (Platform.OS !== "web") return () => undefined;
  const watched = new Set(keys);
  const handler = (event: StorageEvent) => {
    if (event.key === null || watched.has(event.key)) onChange();
  };
  window.addEventListener("storage", handler);
  return () => window.removeEventListener("storage", handler);
}

/**
 * Tracks a vertical mouse drag across the window after `pointerdown`.
 * Cancels cleanly on Escape, `pointercancel`, or calling the returned cleanup function.
 */
export function trackPointerDrag(handlers: {
  startY: number;
  threshold?: number;
  onStart?: () => void;
  onMove: (deltaY: number) => void;
  onEnd: (committed: boolean, deltaY: number) => void;
}): () => void {
  if (Platform.OS !== "web") return () => undefined;
  const threshold = handlers.threshold ?? 6;
  let active = false;
  let lastDelta = 0;
  let done = false;
  const previousUserSelect = document.body.style.userSelect;

  const finish = (committed: boolean) => {
    if (done) return;
    done = true;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKeyDown);
    if (active) document.body.style.userSelect = previousUserSelect;
    handlers.onEnd(committed && active, lastDelta);
  };
  const onMove = (event: PointerMoveEvent) => {
    const deltaY = event.clientY - handlers.startY;
    lastDelta = deltaY;
    if (!active) {
      if (Math.abs(deltaY) < threshold) return;
      active = true;
      document.body.style.userSelect = "none";
      handlers.onStart?.();
    }
    handlers.onMove(deltaY);
  };
  const onUp = () => finish(true);
  const onCancel = () => finish(false);
  const onKeyDown = (event: KeyEvent) => {
    if (event.key === "Escape") finish(false);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("keydown", onKeyDown);
  return () => finish(false);
}

const STYLE_ID = "paseo-threads-hide-native-fork";
// shortcut: Paseo's internal testID, not a public API; if a release renames it the native button
// simply reappears. Upgrade if Paseo adds a supported way to hide built-in message actions.
const TRIGGER = '[data-testid="assistant-fork-menu-trigger"]';
const CSS = `${TRIGGER}, div:has(> ${TRIGGER}) { display: none !important; }`;

/** Shows or hides Paseo's own "Fork chat from here" button. */
export function setNativeForkHidden(hidden: boolean) {
  if (Platform.OS !== "web") return;
  const existing = document.getElementById(STYLE_ID);
  if (!hidden) return existing?.remove();
  if (existing) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

export interface PickedFile {
  name: string;
  mimeType: string;
  size: number;
  /** Base64 contents, without a data: prefix. */
  data: string;
}

/** Plugins get no native file picker, so attaching is offered on desktop and web only. */
export const canPickFiles = Platform.OS === "web";

function readBase64(file: BrowserFile): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

const toPicked = async (file: BrowserFile): Promise<PickedFile> => ({
  name: file.name || "pasted-image.png",
  mimeType: file.type || "application/octet-stream",
  size: file.size,
  data: await readBase64(file),
});

/**
 * Calls `onFiles` with images (or copied files) pasted into the input whose testID is `testId`.
 * React Native's TextInput has no paste event, so this listens on the page and checks the target.
 */
export function onPasteFiles(testId: string, onFiles: (files: PickedFile[]) => void, onError: (error: unknown) => void): () => void {
  if (!canPickFiles) return () => undefined;
  const handler = (event: PasteEvent) => {
    if (event.target?.getAttribute?.("data-testid") !== testId) return;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return;
    // A screenshot has no text; keep the default paste when the clipboard also carries text.
    if (!event.clipboardData?.getData("text/plain")) event.preventDefault();
    Promise.all(files.map(toPicked)).then(onFiles, onError);
  };
  document.addEventListener("paste", handler, true);
  return () => document.removeEventListener("paste", handler, true);
}

/** Opens the system file dialog. Resolves with the chosen files, or [] when cancelled. */
export function pickFiles(): Promise<PickedFile[]> {
  if (!canPickFiles) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.addEventListener("cancel", () => resolve([]), { once: true });
    input.addEventListener(
      "change",
      () => {
        Promise.all(Array.from(input.files ?? []).map(toPicked)).then(resolve, reject);
      },
      { once: true },
    );
    input.click();
  });
}
