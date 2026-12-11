import { terminalSize } from "./host";

export const MAX_TREE_DEPTH = 6;
export const POLL_INTERVAL_MS = 3000;
export const MAX_LINE_COUNT_BYTES = 256 * 1024;
export const LINE_COUNT_BATCH_SIZE = 8;
export const LINE_COUNT_BATCH_DELAY_MS = 30;
export const SCAN_BATCH_SIZE = 4;
export const SCAN_BATCH_DELAY_MS = 25;
export const SCAN_ACTIVITY_LABEL = "scanning...";
export const SAFE_MODE_ENTRY_THRESHOLD = 200;

export const DEFAULT_VIEWER_HEIGHT = 29;
export const DEFAULT_BROWSER_HEIGHT = 28;

const MIN_PANEL_HEIGHT = 5;

/**
 * Rows of a panel that, with `chromeRows` of frame, headers and footers around it, fills
 * the terminal. `fallback` when the terminal's height is unknown.
 */
export function getPanelHeight(fallback: number, chromeRows: number, terminalRows = terminalSize().rows): number {
  if (!terminalRows || terminalRows <= 0) return fallback;
  return Math.max(MIN_PANEL_HEIGHT, terminalRows - chromeRows);
}

export const SEARCH_SCROLL_OFFSET = 3;
