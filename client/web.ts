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
declare const document: {
  head: { appendChild(node: StyleElement): void };
  getElementById(id: string): StyleElement | null;
  createElement(tag: "style"): StyleElement;
  createElement(tag: "input"): FileInput;
};
declare const FileReader: { new (): Reader };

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
        const files = Array.from(input.files ?? []);
        Promise.all(
          files.map(async (file) => ({
            name: file.name,
            mimeType: file.type || "application/octet-stream",
            size: file.size,
            data: await readBase64(file),
          })),
        ).then(resolve, reject);
      },
      { once: true },
    );
    input.click();
  });
}
