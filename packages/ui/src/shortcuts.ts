import type { ViewSide } from "@arcue/viewport";
import { altLettersOpenMenus, isMacPlatform } from "./format";
import type { AssetSession } from "./store/asset-session";

const TEXT_FIELDS =
  "input:not([type='range'], [type='checkbox'], [type='radio'], [type='button'], [type='submit']), textarea, select, [contenteditable='true']";
const WIDGETS_WITH_KEYS = "[role='menu'], [role='dialog'], [role='slider'], input[type='range']";
const ACTIVATED_BY_SPACE = "button, a[href], summary, [role='button'], [role='tab'], [role='menuitem']";
const BRUSH_STEP = 4;
const BRACES: Readonly<Record<string, -1 | 1>> = { "{": -1, "}": 1 };
const BRACKET_CODES: Readonly<Record<string, -1 | 1>> = { BracketLeft: -1, BracketRight: 1 };

/**
 * Blender's numpad views. Blender looks from the opposite side with Ctrl, which switches tabs in browsers and views in
 * Codex, so 9, Blender's key for the other side, does that here.
 */
export const SIDE_KEYS: Readonly<Record<string, ViewSide>> = { "1": "front", "3": "right", "7": "top" };

/** Unreal's view keys: each looks from a side with Alt, and from the opposite one with Alt and Shift. */
export const UNREAL_SIDE_KEYS: Readonly<Record<string, readonly [ViewSide, ViewSide]>> = {
  H: ["front", "back"],
  J: ["top", "bottom"],
  K: ["left", "right"],
};

/** Unreal's key for the perspective view, with Alt. */
export const UNREAL_FREE_KEY = "G";

/** Cmd+Z and Shift+Cmd+Z on macOS; Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y elsewhere. */
function historyKey(event: KeyboardEvent): "undo" | "redo" | null {
  const mac = isMacPlatform();
  if (event.altKey || !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return null;
  const key = event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  return key === "y" && !mac && !event.shiftKey ? "redo" : null;
}

/**
 * The numpad's view keys, also on the digit row for keyboards without one: 1, 3 and 7 look from the front, right and
 * top, 9 looks from the other side, and 5 switches orthographic. A held key acts once. AltGr is left alone, since some
 * layouts type brackets with AltGr and a digit.
 */
function viewKey(event: KeyboardEvent, session: AssetSession): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.getModifierState("AltGraph")) {
    return false;
  }
  const digit = /^(?:Digit|Numpad)([13579])$/.exec(event.code)?.[1];
  if (digit === undefined) return false;
  if (event.repeat) return true;
  const side = SIDE_KEYS[digit];
  if (side) session.viewFrom(side);
  else if (digit === "9") session.viewOpposite();
  else session.toggleOrthographic();
  return true;
}

/**
 * Unreal's view keys: Alt+H, J and K look from the front, top and left, with Shift from the opposite side, and Alt+G
 * goes back to the free view. The letter is read from the key's place when Option turns it into a symbol on macOS,
 * where some browsers also report Option as AltGr. Where the browser opens its menus with Alt and a letter, they stay
 * its own.
 */
function unrealViewKey(event: KeyboardEvent, session: AssetSession): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || altLettersOpenMenus()) return false;
  if (!isMacPlatform() && event.getModifierState("AltGraph")) return false;
  const letter = (/^[a-z]$/i.test(event.key) ? event.key : /^Key([A-Z])$/.exec(event.code)?.[1])?.toUpperCase();
  if (letter === undefined) return false;
  const sides = UNREAL_SIDE_KEYS[letter];
  if (!sides && (letter !== UNREAL_FREE_KEY || event.shiftKey)) return false;
  if (event.repeat) return true;
  if (sides) session.viewFrom(sides[event.shiftKey ? 1 : 0]);
  else session.viewFree();
  return true;
}

/**
 * Ctrl+Alt+Q, Blender's quad view toggle, by the letter the key types. Ctrl+Option+Q on macOS goes by the key's place,
 * since Option changes the letter. Elsewhere a key that types another character, as AltGr with Q types @ on some
 * layouts, is left alone.
 */
function isQuadKey(event: KeyboardEvent): boolean {
  if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return false;
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase() === "q";
  return isMacPlatform() && event.code === "KeyQ";
}

/**
 * Ghostty's split keys without their modifier, which Claude, Codex, the browsers and the systems leave alone: D splits
 * right, Shift+D down, Shift+W closes the focused pane, Shift+[ and Shift+] move the focus to the pane before or after,
 * and = evens the panes out. The brackets are read from the braces they type, or from the key's place on layouts where
 * Shift types something else there.
 */
function paneKey(event: KeyboardEvent, session: AssetSession): boolean {
  const letter = event.key.toLowerCase();
  if (letter === "d") {
    if (!event.repeat) session.split(event.shiftKey ? "down" : "right");
    return true;
  }
  if (letter === "w" && event.shiftKey) {
    if (!event.repeat) session.closePane();
    return true;
  }
  const bracket = BRACES[event.key] ?? (event.shiftKey ? BRACKET_CODES[event.code] : undefined);
  if (bracket) {
    session.focusNextPane(bracket);
    return true;
  }
  if (event.key === "=") {
    session.evenPanes();
    return true;
  }
  return false;
}

/**
 * Whether the key is Cmd+Enter or Ctrl+Enter, which sends the queue from anywhere in the window, also while typing or on
 * a button that opens a menu with Enter, so it runs before the window's other keys. A focused link keeps it, since
 * browsers open the link in a new tab with it, and so does a field marked `data-keeps-mod-enter`, such as the chat's,
 * which handles it itself.
 */
export function isPromptKey(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  const target = event.target instanceof Element ? event.target : null;
  return !event.isComposing && !target?.closest("a[href], [data-keeps-mod-enter]");
}

/**
 * Copies the prompt on Cmd+Enter or Ctrl+Enter, as `isPromptKey` tells, in a window without an agent chat, which sends
 * with it instead. Returns true when the key was used.
 */
export function handleCopyKey(event: KeyboardEvent, session: AssetSession): boolean {
  if (!isPromptKey(event)) return false;
  if (!event.repeat) void session.copyPrompt();
  return true;
}

/** Enter alone saves a comment: Shift+Enter starts a new line, and with Cmd or Ctrl it copies the prompt. */
export function isSubmitKey(event: KeyboardEvent): boolean {
  return event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.isComposing;
}

/** N, as Blender's key for its sidebar: shows or hides the chat, except where a text field or widget takes keys. */
export function isChatKey(event: KeyboardEvent): boolean {
  const target = event.target instanceof Element ? event.target : null;
  if (event.defaultPrevented || inTextField(target) || target?.closest(WIDGETS_WITH_KEYS)) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.getModifierState("AltGraph")) return false;
  return event.key === "n" || event.key === "N";
}

/** Whether an element is or sits in a text field, which keeps its own undo and most keys. */
export function inTextField(element: Element | null): boolean {
  return element !== null && element.closest(TEXT_FIELDS) !== null;
}

export interface ShortcutOptions {
  /** Whether the undo and redo keys run review.undo and review.redo; off where a native menu takes those keys. */
  history: boolean;
}

/** Runs the spec's shortcuts for the visible tab. Returns true when the key was used. */
export function handleShortcut(
  event: KeyboardEvent,
  session: AssetSession,
  options: ShortcutOptions = { history: true },
): boolean {
  const target = event.target instanceof Element ? event.target : null;
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key;
  if (event.defaultPrevented || inTextField(target)) return false;
  const history = options.history ? historyKey(event) : null;
  if (history === "undo") void session.undo();
  if (history === "redo") void session.redo();
  if (history) return true;
  if (target?.closest(WIDGETS_WITH_KEYS)) return false;
  const selection = session.state.get().selection;
  if (
    (key === "Delete" || (mod && key === "Backspace")) &&
    selection &&
    session.comment(selection)?.status === "draft"
  ) {
    void session.deleteDraft(selection);
    return true;
  }
  if (viewKey(event, session) || unrealViewKey(event, session)) return true;
  if (isQuadKey(event)) {
    if (!event.repeat) session.toggleQuad();
    return true;
  }
  if (mod || event.altKey) return false;
  if (paneKey(event, session)) return true;
  switch (key) {
    case " ":
      if (target?.closest(ACTIVATED_BY_SPACE)) return false;
      if (!event.repeat) session.togglePlaying();
      return true;
    case "v":
    case "V":
      session.setTool("view");
      return true;
    case "c":
    case "C":
      if (!event.repeat) session.setTool(session.state.get().tool === "comment" ? "view" : "comment");
      return true;
    case "ArrowLeft":
      session.step(event.shiftKey ? -10 : -1);
      return true;
    case "ArrowRight":
      session.step(event.shiftKey ? 10 : 1);
      return true;
    case ",":
      session.jumpToKey(-1);
      return true;
    case ".":
      session.jumpToKey(1);
      return true;
    case "[":
      session.setBrushSize(session.state.get().brushSize - BRUSH_STEP);
      return true;
    case "]":
      session.setBrushSize(session.state.get().brushSize + BRUSH_STEP);
      return true;
    case "f":
    case "F":
      session.frameSelection();
      return true;
    case "o":
    case "O":
      if (!session.outlineAvailable()) return false;
      session.setOutlineOpen(!session.state.get().outlineOpen);
      return true;
    case "g":
    case "G":
      if (!session.ghostsAvailable()) return false;
      if (!event.repeat) session.setGhosts({ shown: !session.state.get().ghosts.shown });
      return true;
    case "m":
    case "M": {
      const compare = session.state.get().compare;
      if (!compare) return false;
      if (!event.repeat) session.setHeatmap(!compare.heatmap);
      return true;
    }
    case "Escape":
      session.escape();
      return true;
    default:
      return false;
  }
}
