// The only module that touches the DOM. Desktop (Electron) and browser clients run react-native-web;
// on iOS and Android every export is a no-op.
import { Platform } from "react-native";

// The plugin typechecks without the DOM library; declare only what this module uses.
interface StyleElement {
  id: string;
  textContent: string | null;
  remove(): void;
}
declare const document: {
  head: { appendChild(node: StyleElement): void };
  getElementById(id: string): StyleElement | null;
  createElement(tag: "style"): StyleElement;
};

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
