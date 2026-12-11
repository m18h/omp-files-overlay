/**
 * The omp host surface this extension draws and reads input through.
 *
 * Upstream targets Pi's pi-tui component API, which omp replaced with a reactive UI library:
 * a custom view is now a rows object (`render(width)`, `handleInput(data)`) that receives each
 * key's raw bytes. Everything host-specific lives in this module, under the names upstream
 * uses, so the browser and viewer stay close to upstream.
 */
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { copyToClipboard } from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { getLanguageFromPath } from "@oh-my-pi/pi-coding-agent/utils/lang-from-path";
import { grep, pdfToMarkdown, renderHtml, type GrepOutputMode } from "@oh-my-pi/pi-natives";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { highlightCode } from "@oh-my-pi/pi-tui/text/highlight";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/render";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { resolve } from "node:path";

export { copyToClipboard, getAgentDir, getLanguageFromPath, highlightCode, pdfToMarkdown, renderHtml, visibleWidth, wrap as wrapTextWithAnsi };

/** The theme custom views receive. */
export type Theme = ExtensionTheme;

// ─── Keys ────────────────────────────────────────────────────────────────────

/** Key ids of the named keys the browser and viewer bind. */
export const Key = {
  enter: "enter",
  escape: "escape",
  tab: "tab",
  backspace: "backspace",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pageUp: "pageUp",
  pageDown: "pageDown",
} as const;

// Only cursor aliases differ between the two modes, and nothing here binds an Alt chord on them.
const KEY_DECODE_CONTEXT = { kitty: false, backspaceIsCtrl: false };
const CHORD_MODIFIER = /(?:^|\+)(?:ctrl|alt|super)\+/;

/**
 * Whether the raw bytes of one key are `key`: a key id (`ctrl+d`, `shift+g`, `pageDown`) or one
 * printable character (`?`, `*`), which also matches by the text the key produced so shifted
 * symbols work whatever layout typed them.
 */
export function matchesKey(data: string, key: string): boolean {
  const event = decodeKey(data, KEY_DECODE_CONTEXT);
  if (!event || event.kind === "release") return false;
  if (event.id === key) return true;
  return key.length === 1 && event.text === key && !CHORD_MODIFIER.test(event.id);
}

/** The character a kitty-protocol (`CSI … u`) printable key produces; undefined for any other input. */
export function decodeKittyPrintable(data: string): string | undefined {
  if (!data.startsWith("\u001b[")) return undefined;
  const event = decodeKey(data, KEY_DECODE_CONTEXT);
  if (!event || event.kind === "release" || CHORD_MODIFIER.test(event.id)) return undefined;
  return event.text;
}

// ─── Text ────────────────────────────────────────────────────────────────────

/** Rows objects have no terminal cursor: the views draw their own block cursor after this. */
export const CURSOR_MARKER = "";

/** Upstream's default ellipsis is three dots; the host's is one cell. */
export function truncateToWidth(text: string, width: number, ellipsis = "...", pad = false): string {
  return truncate(text, width, ellipsis, pad);
}

/** Markdown `source` rendered to rows at `width`. */
export function renderMarkdownRows(source: string, width: number, theme: Theme): string[] {
  return renderMarkdown(source, width, { theme });
}

// ─── Terminal ────────────────────────────────────────────────────────────────

export interface TerminalSize {
  readonly columns: number | undefined;
  readonly rows: number | undefined;
}

let terminalSizeSource: () => TerminalSize = () => ({ columns: process.stdout.columns, rows: process.stdout.rows });

/** Read the terminal size from the host UI while an overlay is open. */
export function setTerminalSizeSource(source: () => TerminalSize): void {
  terminalSizeSource = source;
}

export function terminalSize(): TerminalSize {
  return terminalSizeSource();
}

// ─── System ──────────────────────────────────────────────────────────────────

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;

/** Absolute paths of up to `limit` files under `root` whose content contains `literal`. */
export async function findFilesContaining(root: string, literal: string, limit: number, signal: AbortSignal): Promise<string[]> {
  const result = await grep({
    pattern: literal.replace(REGEX_SPECIALS, "\\$&"),
    path: root,
    mode: "filesWithMatches" as GrepOutputMode,
    maxCount: limit,
    signal,
  });
  return result.matches.map(match => resolve(root, match.path));
}
