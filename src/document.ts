import { pdfToMarkdown, renderHtml } from "./host";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";

import { formatErrorMessage } from "./utils";

/** Files the viewer can show rendered as well as raw. */
export type DocumentKind = "markdown" | "html" | "pdf";

const DOCUMENT_KIND_BY_EXTENSION: Readonly<Record<string, DocumentKind>> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".htm": "html",
  ".html": "html",
  ".xhtml": "html",
  ".pdf": "pdf",
};

export function documentKind(path: string): DocumentKind | undefined {
  return DOCUMENT_KIND_BY_EXTENSION[extname(path).toLowerCase()];
}

/** Larger HTML and PDF files are not converted. */
export const MAX_CONVERTED_DOCUMENT_BYTES = 20 * 1024 * 1024;
/** Converted files kept, least recently used dropped first. */
const CONVERSION_CACHE_LIMIT = 16;

export type DocumentConversion =
  | { status: "pending" }
  | { status: "ready"; markdown: string }
  | { status: "error"; message: string };

interface ConversionEntry {
  version: string;
  conversion: DocumentConversion;
  listeners: Set<(path: string) => void>;
}

const conversions = new Map<string, ConversionEntry>();

// Converted text reaches the terminal renderer: keep only tabs and newlines among control characters.
const UNSAFE_CONVERTED_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * The Markdown an HTML or PDF file renders as. Conversion runs off the render path on a native
 * worker and is cached per file version (mtime and size); while it is pending, every
 * `onSettled` passed for that version runs once with the path when it finishes.
 */
export function convertDocument(path: string, kind: "html" | "pdf", onSettled?: (path: string) => void): DocumentConversion {
  const { mtimeMs, size } = statSync(path);
  const version = `${mtimeMs}:${size}`;
  const cached = conversions.get(path);
  if (cached) conversions.delete(path);
  if (cached?.version === version) {
    conversions.set(path, cached);
    if (cached.conversion.status === "pending" && onSettled) cached.listeners.add(onSettled);
    return cached.conversion;
  }

  const entry: ConversionEntry = { version, conversion: { status: "pending" }, listeners: new Set(onSettled ? [onSettled] : []) };
  conversions.set(path, entry);
  for (const oldest of conversions.keys()) {
    if (conversions.size <= CONVERSION_CACHE_LIMIT) break;
    conversions.delete(oldest);
  }
  if (size > MAX_CONVERTED_DOCUMENT_BYTES) {
    const limit = MAX_CONVERTED_DOCUMENT_BYTES / 1024 / 1024;
    entry.conversion = { status: "error", message: `file is larger than ${limit} MiB (${(size / 1024 / 1024).toFixed(1)} MiB)` };
    return entry.conversion;
  }

  const bytes = readFileSync(path);
  const markdown = kind === "pdf"
    ? pdfToMarkdown(bytes).then(result => result.markdown)
    : renderHtml(bytes.toString("utf-8"), { mode: "full" });
  void markdown
    .then(
      (text): DocumentConversion => ({ status: "ready", markdown: text.replace(/\r\n/g, "\n").replace(UNSAFE_CONVERTED_CHARACTERS, "�") }),
      (error: unknown): DocumentConversion => ({ status: "error", message: formatErrorMessage(error) }),
    )
    .then(conversion => {
      entry.conversion = conversion;
      // An evicted or replaced entry still notifies: its listeners reload and convert again.
      const listeners = [...entry.listeners];
      entry.listeners.clear();
      for (const listener of listeners) listener(path);
    });
  return entry.conversion;
}
