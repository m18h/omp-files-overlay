import * as childProcess from "node:child_process";
import { execFile as execFileCallback } from "node:child_process";
import * as fs from "node:fs";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi, type Mock } from "bun:test";

import { formatCommentMessage } from "../src/comment.ts";
import { getPanelHeight } from "../src/constants.ts";
import { convertDocument } from "../src/document.ts";
import { loadFileContent } from "../src/file-viewer.ts";
import * as host from "../src/host.ts";
import { CURSOR_MARKER, type Theme } from "../src/host.ts";
import { createViewer, type CommentPayload } from "../src/viewer.ts";
const execFile = promisify(execFileCallback);

// The host's colorless theme, so highlighted and rendered rows are plain text; backgrounds stay visible as tags.
const theme = {
  ...PLAIN_THEME,
  bg: (color: string, text: string) => `<${color}>${text}</${color}>`,
  bold: (text: string) => text,
} as unknown as Theme;

const directories: string[] = [];

async function createSourceFile(
  content: string | Uint8Array = "const wrapped = 'this line is intentionally long enough to wrap';\nconst next = 1;\n",
  fileName = "wrapped.ts"
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
  directories.push(directory);
  const filePath = join(directory, fileName);
  await writeFile(filePath, content);
  return filePath;
}

async function createChangedFile(
  fileName = "changed.ts",
  initialContent = "export const value = 1;\n",
  changedContent = "export const value = 2;\n"
): Promise<{ root: string; filePath: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
  directories.push(root);
  const filePath = join(root, fileName);
  await writeFile(filePath, initialContent);
  await execFile("git", ["init"], { cwd: root });
  await execFile("git", ["config", "user.email", "test@example.com"], { cwd: root });
  await execFile("git", ["config", "user.name", "Test User"], { cwd: root });
  await execFile("git", ["add", "."], { cwd: root });
  await execFile("git", ["commit", "-m", "initial"], { cwd: root });
  await writeFile(filePath, changedContent);
  return { root, filePath };
}

/** A PDF with one page per entry of `pages`, each showing that text in Helvetica. */
function minimalPdf(pages: string[]): Buffer {
  // Objects 1-3 are the catalog, page tree and font; each page adds its page and content objects.
  const pageObject = (index: number) => 4 + index * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${pageObject(index)} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const [index, text] of pages.entries()) {
    const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageObject(index) + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

/** Resolves once the file's current HTML or PDF conversion has finished. */
function documentSettled(path: string, kind: "html" | "pdf"): Promise<unknown> {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  if (convertDocument(path, kind, resolve).status !== "pending") resolve(path);
  return promise;
}

let copyToClipboard: Mock<typeof host.copyToClipboard>;

beforeEach(() => {
  copyToClipboard = spyOn(host, "copyToClipboard").mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  copyToClipboard.mockRestore();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe("file viewer word wrapping", () => {
  it("copies an absolute path and dismisses its title hint", async () => {
    vi.useFakeTimers();
    const filePath = await createSourceFile();
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "wrapped.ts", path: filePath, isDirectory: false });
    viewer.handleInput("y");
    await Promise.resolve();
    expect(copyToClipboard).toHaveBeenCalledWith(filePath);
    expect(viewer.render(100)[0]).toContain("Path copied");
    vi.advanceTimersByTime(3000);
    expect(viewer.render(100)[0]).not.toContain("Path copied");
    vi.useRealTimers();
  });
  it("shows a copy failure in the viewer title", async () => {
    vi.useFakeTimers();
    const filePath = await createSourceFile();
    copyToClipboard.mockRejectedValueOnce(new Error("clipboard unavailable"));
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "wrapped.ts", path: filePath, isDirectory: false });

    viewer.handleInput("y");
    await Promise.resolve();
    await Promise.resolve();
    expect(viewer.render(100)[0]).toContain("Unable to copy path");
    vi.advanceTimersByTime(3000);
    expect(viewer.render(100)[0]).not.toContain("Unable to copy path");
    vi.useRealTimers();
  });

  it("keeps the latest copy result when earlier requests finish late", async () => {
    const filePath = await createSourceFile();
    let resolveFirstCopy!: () => void;
    const firstCopy = new Promise<void>(resolve => { resolveFirstCopy = resolve; });
    copyToClipboard.mockImplementationOnce(() => firstCopy).mockRejectedValueOnce(new Error("clipboard unavailable"));
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "wrapped.ts", path: filePath, isDirectory: false });

    viewer.handleInput("y");
    viewer.handleInput("y");
    await Promise.resolve();
    await Promise.resolve();
    expect(viewer.render(100)[0]).toContain("Unable to copy path");

    resolveFirstCopy();
    await Promise.resolve();
    expect(viewer.render(100)[0]).toContain("Unable to copy path");
  });

  it("identifies same-named search results by their root-relative path in preview and viewer", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(root);
    await mkdir(join(root, "docs"));
    await mkdir(join(root, "packages"));
    const first = join(root, "docs", "README.md");
    const second = join(root, "packages", "README.md");
    await writeFile(first, "first\n");
    await writeFile(second, "second\n");
    for (const readOnly of [true, false]) {
      const viewer = createViewer({ getRoot: () => root, projectCwd: root, readOnly }, theme, () => {});
      viewer.setFile({ name: "README.md", path: first, isDirectory: false });
      expect(viewer.render(80)[0]).toMatch(/README\.md.*\(docs\/README\.md\)$/);
      viewer.setFile({ name: "README.md", path: second, isDirectory: false });
      expect(viewer.render(80)[0]).toMatch(/README\.md.*\(packages\/README\.md\)$/);
      const narrowHeader = viewer.render(55)[0];
      expect(narrowHeader).toContain("README.md");
      expect(narrowHeader).toContain("(packages/README.md)");
      viewer.setFile({ name: "README.md", path: first, isDirectory: false, gitStatus: "??" });
      const firstTight = viewer.render(45)[0];
      viewer.setFile({ name: "README.md", path: second, isDirectory: false, gitStatus: "??" });
      const secondTight = viewer.render(45)[0];
      expect(firstTight).toMatch(/\(docs\/…\)$/);
      expect(secondTight).toMatch(/\(packages\/…\)$/);
      expect(firstTight).not.toBe(secondTight);
    }
  });
  it("keeps directory identity when a long filename fills the preview or viewer title", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(root);
    await mkdir(join(root, "docs"));
    await mkdir(join(root, "packages"));
    const name = `${"readme".repeat(9)}.md`;
    for (const directory of ["docs", "packages"]) {
      await writeFile(join(root, directory, name), "body\n");
    }
    for (const readOnly of [true, false]) {
      const viewer = createViewer({ getRoot: () => root, projectCwd: root, readOnly }, theme, () => {});
      for (const directory of ["docs", "packages"]) {
        viewer.setFile({ name, path: join(root, directory, name), isDirectory: false });
        expect(viewer.render(56)[0]).toContain(`(${directory}/…)`);
      }
    }
  });

  it("retains search input and confirmed match status alongside a truncated directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(root);
    await mkdir(join(root, "docs"));
    const filePath = join(root, "docs", "README.md");
    await writeFile(filePath, "needle\n");
    const viewer = createViewer({ getRoot: () => root, projectCwd: root }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false });
    viewer.handleInput("/");
    viewer.handleInput("needle");
    const editing = viewer.render(35)[0];
    expect(editing).toContain(`/needle${CURSOR_MARKER}█`);
    expect(editing).toContain("(docs/…)");
    viewer.handleInput("\r");
    const confirmed = viewer.render(80)[0];
    expect(confirmed).toContain("/needle  (Esc clears) [1/1]");
    expect(confirmed).toContain("(docs/README.md)");

    const deepDirectory = join(root, "docs", ...Array.from({ length: 4 }, (_, index) => `long-directory-${index}`));
    await mkdir(deepDirectory, { recursive: true });
    const deepFile = join(deepDirectory, "README.md");
    await writeFile(deepFile, "needle\n");
    const deepViewer = createViewer({ getRoot: () => root, projectCwd: root }, theme, () => {});
    deepViewer.setFile({ name: "README.md", path: deepFile, isDirectory: false });
    deepViewer.handleInput("/");
    deepViewer.handleInput("needle");
    deepViewer.handleInput("\r");
    const deepHeader = deepViewer.render(80)[0];
    expect(deepHeader).toContain("/needle  (Esc clears) [1/1]");
    expect(deepHeader).toMatch(/\(…?.*long-directory-3\/…\)$/);
  });
  it("retains selection and long-search identity in compact nested-file titles", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(root);
    await mkdir(join(root, "docs"));
    const filePath = join(root, "docs", "README.md");
    const query = "abcdefghijklmnopqrstuvwxy";
    await writeFile(filePath, `${query}\n`);
    const viewer = createViewer({ getRoot: () => root, projectCwd: root }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false });
    viewer.handleInput("v");
    const selected = viewer.render(35)[0];
    expect(selected).toContain("[SELECT 1-1]");
    expect(selected).toContain("(docs/…)");
    viewer.handleInput("v");
    viewer.handleInput("/");
    viewer.handleInput(query);
    viewer.handleInput("\r");
    const searched = viewer.render(50)[0];
    expect(searched).toContain("README");
    expect(searched).toContain("/abc");
    expect(searched).toContain("[1/1]");
    expect(searched).toContain("(docs/…)");
  });

  it("derives panel heights that fill the terminal", () => {
    expect(getPanelHeight(28, 9, 24)).toBe(15);
    expect(getPanelHeight(29, 8, 60)).toBe(52);
    expect(getPanelHeight(28, 9, 10)).toBe(5);
    expect(getPanelHeight(28, 9, 0)).toBe(28);
  });
  it("keeps confirmed searches available to n and N", async () => {
    const filePath = await createSourceFile("needle one\nother\nneedle two\n", "search.ts");
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "search.ts", path: filePath, isDirectory: false });

    viewer.handleInput("/");
    viewer.handleInput("needle");
    expect(viewer.render(80)[0]).toContain(`${CURSOR_MARKER}█`);
    viewer.handleInput("\r");
    expect(viewer.render(80)[0]).toContain("/needle  (Esc clears) [1/2]");
    viewer.handleInput("n");
    expect(viewer.render(80)[0]).toContain("[2/2]");
    viewer.handleInput("y");
    expect(viewer.render(100).at(-1)).toContain("y: copy path");

    viewer.handleInput("N");
    expect(viewer.render(80)[0]).toContain("[1/2]");

    viewer.handleInput("?");
    expect(viewer.render(100).slice(-2).join("\n")).toContain("j/k/↑/↓: move");
    expect(viewer.render(100).slice(-2).join("\n")).toContain("PgUp/PgDn/Ctrl-U/Ctrl-D: page");
    expect(viewer.render(100).slice(-2).join("\n")).toContain("?: hide");
    expect(viewer.render(100).slice(-2).join("\n")).toContain("q/Esc/←: back");
    viewer.handleInput("?");
    expect(viewer.render(100).at(-1)).toContain("?: help");
    expect(viewer.render(100).at(-1)).not.toContain("m/r:");

    viewer.handleInput("/");
    expect(viewer.render(80)[0]).toContain(`/${CURSOR_MARKER}█`);
    viewer.handleInput("1");
    expect(viewer.render(80).join("\n")).toContain("/1");

    viewer.handleInput("/");
    expect(viewer.render(80)[0]).toContain(`/${CURSOR_MARKER}█`);

    viewer.handleInput("\u001b");
    viewer.handleInput("/");
    viewer.handleInput("\u007f");
    expect(viewer.render(80)[0]).not.toContain(`${CURSOR_MARKER}█`);

    viewer.handleInput("/");
    viewer.handleInput("missing");
    viewer.handleInput("\r");
    expect(viewer.render(80)[0]).toContain("/missing  (Esc clears) [0/0]");
    expect(viewer.handleInput("\u001b")).toEqual({ type: "none" });
    expect(viewer.render(80)[0]).not.toContain("/missing");
    expect(viewer.handleInput("\u001b")).toEqual({ type: "close" });
  });

  it("fills the terminal below the overlay title with full help and the comment editor open", async () => {
    host.setTerminalSizeSource(() => ({ columns: 100, rows: 40 }));
    try {
      const filePath = await createSourceFile();
      const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
      viewer.setFile({ name: "height.ts", path: filePath, isDirectory: false });
      expect(viewer.render(100)).toHaveLength(39);
      viewer.handleInput("?");
      expect(viewer.render(100)).toHaveLength(39);
      viewer.handleInput("v");
      viewer.handleInput("c");
      viewer.handleInput("first");
      viewer.handleInput("\r");
      viewer.handleInput("second");
      expect(viewer.render(100)).toHaveLength(39);

      host.setTerminalSizeSource(() => ({ columns: 100, rows: 50 }));
      expect(viewer.render(100)).toHaveLength(49);
    } finally {
      host.setTerminalSizeSource(() => ({ columns: process.stdout.columns, rows: process.stdout.rows }));
    }
  });
  it("groups every visual row produced by one wrapped source line", async () => {
    const filePath = await createSourceFile();

    const loaded = loadFileContent(filePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 24, renderDocument: false, wordWrap: false }, theme);

    expect(loaded.rowGroups).toEqual([0, 1, 2]);

    const wrapped = loadFileContent(filePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 24, renderDocument: false, wordWrap: true }, theme);
    expect(wrapped.rowGroups.filter(group => group === 0)).toHaveLength(5);
    expect(wrapped.rowGroups.at(-1)).toBe(2);
  });

  it("shows an image placeholder instead of rendering binary bytes", async () => {
    const filePath = await createSourceFile(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      "demo.png"
    );

    const loaded = loadFileContent(filePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 80, renderDocument: false, wordWrap: false }, theme);

    expect(loaded.lines).toEqual([
      "Image preview is unavailable in the overlay (0.0 KiB).",
      "Open the file with an external image viewer instead.",
    ]);
    expect(loaded.logicalLines).toEqual(loaded.lines);
  });

  it("does not advertise or toggle word wrap for an image placeholder", async () => {
    const filePath = await createSourceFile(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      "demo.png"
    );
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "demo.png", path: filePath, isDirectory: false });

    expect(viewer.render(80)[0]).not.toMatch(/\[(?:NO )?WRAP\]/);
    viewer.handleInput("w");
    expect(viewer.render(80)[0]).not.toMatch(/\[(?:NO )?WRAP\]/);
    viewer.handleInput("?");
    expect(viewer.render(80).join("\n")).not.toContain("w: wrap");
  });

  it.each([
    ["binary", new Uint8Array([0x66, 0x6f, 0x6f, 0x00, 0xff])],
    ["terminal-control", new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x72, 0x65, 0x64])],
  ])("shows a safe placeholder for $s files", async (kind, content) => {
    const filePath = await createSourceFile(content, `unsafe-${kind}.txt`);

    const loaded = loadFileContent(filePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 80, renderDocument: false, wordWrap: false }, theme);

    expect(loaded.lines[0]).toBe(`Preview unavailable: ${kind} file.`);
    expect(loaded.lines.join("\n")).not.toContain("\u001b");
  });
  it("renders valid Unicode text while rejecting C1 control characters", async () => {
    const unicodePath = await createSourceFile("const emoji = '🤖';\nconst punctuation = '“quoted”';\n", "unicode.ts");
    const unicode = loadFileContent(unicodePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 80, renderDocument: false, wordWrap: false }, theme);
    expect(unicode.lines.join("\n")).toContain("🤖");

    const controlPath = await createSourceFile(new Uint8Array([0x63, 0xc2, 0x81]), "c1.txt");
    const control = loadFileContent(controlPath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 80, renderDocument: false, wordWrap: false }, theme);
    expect(control.lines[0]).toBe("Preview unavailable: terminal-control file.");
  });

  it("does not render terminal-control content removed from a Git diff", async () => {
    const { root, filePath } = await createChangedFile("unsafe-diff.txt", "\u001b[31mold\n", "safe\n");
    const loaded = loadFileContent(filePath, { cwd: root, diffMode: true, hasChanges: true, width: 80, renderDocument: false, wordWrap: false }, theme);

    expect(loaded.lines).toEqual(["Diff preview unavailable: terminal-control content."]);
    expect(loaded.lines.join("\n")).not.toContain("\u001b");

    const wordWrapByPath = new Map<string, boolean>();
    const viewer = createViewer({ getRoot: () => root, projectCwd: root, wordWrapByPath }, theme, () => {});
    viewer.setFile({ name: "unsafe-diff.txt", path: filePath, isDirectory: false, gitStatus: "M" });
    viewer.handleInput("d");
    viewer.render(80);
    viewer.handleInput("d");
    viewer.handleInput("w");
    expect(wordWrapByPath.has(filePath)).toBe(false);
    expect(viewer.render(80)[0]).not.toMatch(/\[(?:NO )?WRAP\]/);
  });
  it("normalizes CRLF while rejecting a bare carriage return", async () => {
    const crlfPath = await createSourceFile("const first = 1;\r\nconst second = 2;\r\n", "crlf.ts");
    const crlf = loadFileContent(crlfPath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 80, renderDocument: false, wordWrap: false }, theme);
    expect(crlf.lines.join("\n")).not.toContain("\r");

    const controlPath = await createSourceFile("safe\runsafe\n", "bare-cr.txt");
    const control = loadFileContent(controlPath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 80, renderDocument: false, wordWrap: false }, theme);
    expect(control.lines[0]).toBe("Preview unavailable: terminal-control file.");
  });

  it("normalizes CRLF Git diff output before rendering", async () => {
    const { root, filePath } = await createChangedFile("crlf-diff.ts", "const first = 1;\r\n", "const first = 2;\r\n");

    const loaded = loadFileContent(filePath, { cwd: root, diffMode: true, hasChanges: true, width: 80, renderDocument: false, wordWrap: false }, theme);

    expect(loaded.lines.join("\n")).not.toContain("\r");
    expect(loaded.logicalLines.join("\n")).toContain("const first = 2;");
  });

  it("sanitizes file and diff load errors before rendering", async () => {
    const unsafePath = join(tmpdir(), "missing\u001b[31m-file.ts");
    const fileError = loadFileContent(unsafePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 80, renderDocument: false, wordWrap: false }, theme);
    expect(fileError.lines[0]).toContain("Error loading file:");
    expect(fileError.lines[0]).toContain("missing�[31m-file.ts");
    expect(fileError.lines[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);

    const { root, filePath } = await createChangedFile();
    const error = "git failed\u001b[31m\nretry";
    const failedGit = spyOn(childProcess, "execFileSync").mockImplementation(((_command: string, args: string[]) => {
      if (args[0] === "rev-parse") return "true";
      throw error;
    }) as typeof childProcess.execFileSync);
    try {
      const diffError = loadFileContent(filePath, { cwd: root, diffMode: true, hasChanges: true, width: 80, renderDocument: false, wordWrap: false }, theme);
      expect(diffError.lines).toEqual(["Diff error: git failed�[31m�retry"]);
      expect(diffError.lines[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    } finally {
      failedGit.mockRestore();
    }
  });

  it("formats primitive file load failures safely", async () => {
    const filePath = await createSourceFile("export const value = true;", "primitive-error.ts");
    const failedRead = spyOn(fs, "readFileSync").mockImplementation(() => { throw "read failed\u001b[31m\nretry"; });
    try {
      const fileError = loadFileContent(filePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 80, renderDocument: false, wordWrap: false }, theme);
      expect(fileError.lines).toEqual(["Error loading file: read failed�[31m�retry"]);
    } finally {
      failedRead.mockRestore();
    }
  });
  it("keeps non-selectable previews navigable while blocking search, selection, and comments", async () => {
    const filePath = await createSourceFile(new Uint8Array([0x66, 0x6f, 0x6f, 0x00]), "blocked.txt");
    const comments: string[] = [];
    const wordWrapByPath = new Map<string, boolean>();
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir(), wordWrapByPath }, theme, (_payload, comment) => comments.push(comment));
    viewer.setFile({ name: "blocked.txt", path: filePath, isDirectory: false, gitStatus: "M" });
    viewer.handleInput("w");
    expect(wordWrapByPath.has(filePath)).toBe(false);
    expect(viewer.render(80)[0]).toContain("[DIFF]");
    expect(viewer.render(80)[0]).not.toMatch(/\[(?:NO )?WRAP\]/);
    viewer.handleInput("w");
    expect(viewer.render(80)[0]).not.toMatch(/\[(?:NO )?WRAP\]/);

    expect(viewer.handleInput("]")).toEqual({ type: "navigate", direction: 1 });
    expect(viewer.handleInput("[")).toEqual({ type: "navigate", direction: -1 });
    viewer.handleInput("d");
    expect(viewer.render(80)[0]).not.toContain("[DIFF]");
    viewer.handleInput("\u001b[6~");
    viewer.handleInput("/");
    viewer.handleInput("v");
    viewer.handleInput("c");
    expect(viewer.render(80)[0]).not.toContain(`${CURSOR_MARKER}█`);
    expect(comments).toEqual([]);
  });

  it("keeps the comment cursor visible at the content width boundary", async () => {
    const filePath = await createSourceFile("const value = 1;\n");
    const comments: string[] = [];
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, (_payload, comment) => comments.push(comment));
    viewer.setFile({ name: "cursor.ts", path: filePath, isDirectory: false });
    viewer.render(12);
    viewer.handleInput("v");
    viewer.handleInput("c");
    for (const character of "123456789") viewer.handleInput(character);

    expect(viewer.render(12).some(line => line.includes(`${CURSOR_MARKER}█`))).toBe(true);
    viewer.handleInput("\u0004");
    expect(comments).toEqual(["123456789"]);
  });

  it("positions the comment cursor after a block character in comment text", async () => {
    const filePath = await createSourceFile("const value = 1;\n");
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "cursor.ts", path: filePath, isDirectory: false });
    viewer.render(80);
    viewer.handleInput("v");
    viewer.handleInput("c");
    viewer.handleInput("x█y");
    viewer.handleInput("\u001b[D");

    expect(viewer.render(80).some(line => line.includes(`x█${CURSOR_MARKER}█y`))).toBe(true);
  });

  it("does not highlight a current line in a read-only preview", async () => {
    const filePath = await createSourceFile("const value = 'this preview line is intentionally long enough to wrap';\n");
    const preview = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir(), readOnly: true }, theme, () => {});
    preview.setFile({ name: "preview.ts", path: filePath, isDirectory: false });

    const beforeWrap = preview.render(20);
    expect(beforeWrap.some(line => line.includes("<selectedBg>"))).toBe(false);
    expect(preview.handleInput("w")).toEqual({ type: "none" });
    const afterWrap = preview.render(20);
    expect(afterWrap.filter(line => line.includes("│")).length).toBeGreaterThan(beforeWrap.filter(line => line.includes("│")).length);
    expect(preview.handleInput("j")).toEqual({ type: "none" });
  });

  it("allows read-only previews to page and jump without enabling edits", async () => {
    const filePath = await createSourceFile(`${Array.from({ length: 40 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n")}\n`);
    const preview = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir(), readOnly: true }, theme, () => {});
    preview.setFile({ name: "preview.ts", path: filePath, isDirectory: false });
    preview.render(40);

    preview.handleInput("1");
    preview.handleInput("2");
    preview.handleInput("G");
    expect(preview.render(40).join("\n")).toContain("12 │ const line12 = 12;");

    preview.handleInput("G");
    expect(preview.render(40).join("\n")).toContain("40 │ const line40 = 40;");
    preview.handleInput("\u0015");
    expect(preview.handleInput("v")).toEqual({ type: "none" });
  });

  it("clears a preview jump count when switching files", async () => {
    const lines = `${Array.from({ length: 40 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n")}\n`;
    const firstPath = await createSourceFile(lines, "first-preview.ts");
    const secondPath = await createSourceFile(lines, "second-preview.ts");
    const preview = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir(), readOnly: true }, theme, () => {});
    preview.setFile({ name: "first-preview.ts", path: firstPath, isDirectory: false });
    preview.render(40);
    preview.handleInput("1");
    preview.handleInput("2");
    preview.setFile({ name: "second-preview.ts", path: secondPath, isDirectory: false });
    preview.render(40);
    preview.handleInput("G");

    expect(preview.render(40).join("\n")).toContain("40 │ const line40 = 40;");
  });

  it("pages the viewport by half a page and keeps the viewer cursor visible", async () => {
    const filePath = await createSourceFile(`${Array.from({ length: 40 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n")}\n`);
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "many.ts", path: filePath, isDirectory: false });
    viewer.render(80);

    viewer.handleInput("\u001b[6~");
    const paged = viewer.render(80).join("\n");
    expect(paged).toContain("13 │ const line13 = 13;");
    expect(paged).not.toContain("1 │ const line1 = 1;");
    expect(paged).toContain("<selectedBg>  13 │ const line13 = 13;");
  });

  it("pages a read-only preview by half a page without a hidden cursor", async () => {
    const filePath = await createSourceFile(`${Array.from({ length: 40 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n")}\n`);
    const preview = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir(), readOnly: true }, theme, () => {});
    preview.setFile({ name: "preview.ts", path: filePath, isDirectory: false });
    preview.render(80);

    preview.handleInput("\u001b[6~");
    const paged = preview.render(80).join("\n");
    expect(paged).toContain("13 │ const line13 = 13;");
    expect(paged).not.toContain("1 │ const line1 = 1;");
  });
  it("highlights, navigates, and comments by logical source line", async () => {
    const filePath = await createSourceFile();
    const comments: Array<{ payload: CommentPayload; comment: string }> = [];
    const viewer = createViewer(
      { getRoot: () => dirname(filePath), projectCwd: tmpdir() },
      theme,
      (payload, comment) => comments.push({ payload, comment })
    );
    viewer.setFile({ name: "wrapped.ts", path: filePath, isDirectory: false });

    const initial = viewer.render(24).filter(line => line.includes("<selectedBg>"));
    expect(initial).toHaveLength(1);
    expect(viewer.render(24)[0]).toContain("[NO WRAP]");

    viewer.handleInput("w");
    const wrapped = viewer.render(24).filter(line => line.includes("<selectedBg>"));
    expect(wrapped).toHaveLength(5);
    expect(viewer.render(24)[0]).toContain("[WRAP]");

    viewer.handleInput("w");
    expect(viewer.render(24).filter(line => line.includes("<selectedBg>"))).toHaveLength(1);
    viewer.handleInput("j");
    const afterMove = viewer.render(24).filter(line => line.includes("<selectedBg>"));
    expect(afterMove).toHaveLength(1);
    expect(afterMove[0]).toContain("2 │ const next = 1;");

    viewer.handleInput("k");
    viewer.handleInput("v");
    expect(viewer.render(100).at(-1)).toContain("j/k or ↑/↓: extend");
    viewer.handleInput("j");
    const selectionLines = viewer.render(24).filter(line => line.includes("<selectedBg>"));
    expect(selectionLines.join("\n")).toContain("┃");
    expect(selectionLines.join("\n")).toContain("▸");
    viewer.handleInput("c");
    viewer.handleInput("note");
    viewer.handleInput("\u0004");

    expect(comments).toEqual([
      {
        payload: expect.objectContaining({
          lineRange: "lines 1-2",
          selectedText: "const wrapped = 'this line is intentionally long enough to wrap';\nconst next = 1;",
        }),
        comment: "note",
      },
    ]);
  });

  it("keeps a project-relative comment path for a file starting with two dots", async () => {
    const filePath = await createSourceFile("const local = true;\n", "..env");
    const comments: Array<{ payload: CommentPayload; comment: string }> = [];
    const viewer = createViewer(
      { getRoot: () => dirname(filePath), projectCwd: dirname(filePath) },
      theme,
      (payload, comment) => comments.push({ payload, comment })
    );
    viewer.setFile({ name: "..env", path: filePath, isDirectory: false });
    viewer.render(80);
    viewer.handleInput("v");
    viewer.handleInput("C");
    viewer.handleInput("note");
    viewer.handleInput("\u0004");

    expect(comments[0]?.payload.relPath).toBe("..env");
  });

  it("normalizes CRLF selected text and range before sending a comment", async () => {
    const filePath = await createSourceFile("const first = 1;\r\nconst second = 2;\r\nconst third = 3;\r\n", "crlf-comment.ts");
    const comments: Array<{ payload: CommentPayload; comment: string }> = [];
    const viewer = createViewer(
      { getRoot: () => tmpdir(), projectCwd: tmpdir() },
      theme,
      (payload, comment) => comments.push({ payload, comment })
    );
    viewer.setFile({ name: "crlf-comment.ts", path: filePath, isDirectory: false });
    viewer.render(80);
    viewer.handleInput("v");
    viewer.handleInput("j");
    viewer.handleInput("c");
    viewer.handleInput("CRLF note");
    viewer.handleInput("\u0004");

    expect(comments).toEqual([
      {
        payload: expect.objectContaining({ lineRange: "lines 1-2", selectedText: "const first = 1;\nconst second = 2;" }),
        comment: "CRLF note",
      },
    ]);
  });

  it("gives active search and comment editing precedence over normal viewer commands", async () => {
    const filePath = await createSourceFile("alpha\nbeta\n", "precedence.ts");
    const comments: string[] = [];
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir() }, theme, (_payload, comment) => comments.push(comment));
    viewer.setFile({ name: "precedence.ts", path: filePath, isDirectory: false });
    viewer.render(80);

    viewer.handleInput("/");
    viewer.handleInput("qvny?");
    expect(viewer.render(80)[0]).toContain(`/qvny?${CURSOR_MARKER}█`);
    viewer.handleInput("\r");
    expect(viewer.render(80)[0]).toContain("/qvny?  (Esc clears) [0/0]");
    viewer.handleInput("\u001b");

    viewer.handleInput("v");
    viewer.handleInput("c");
    viewer.handleInput("q/vn?[]dwmr");
    viewer.handleInput("\u0004");

    expect(comments).toEqual(["q/vn?[]dwmr"]);
  });

  it("edits comments at the cursor without activating viewer navigation", async () => {
    const filePath = await createSourceFile();
    const comments: string[] = [];
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, (_payload, comment) => comments.push(comment));
    viewer.setFile({ name: "comment.ts", path: filePath, isDirectory: false });
    viewer.render(80);

    viewer.handleInput("v");
    viewer.handleInput("c");
    viewer.handleInput("ac");
    viewer.handleInput("\u001b[D");
    viewer.handleInput("b");
    viewer.handleInput("\u0004");

    expect(comments).toEqual(["abc"]);
  });

  it("keeps Unicode graphemes intact while moving the comment cursor", async () => {
    const filePath = await createSourceFile();
    const comments: string[] = [];
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, (_payload, comment) => comments.push(comment));
    viewer.setFile({ name: "comment.ts", path: filePath, isDirectory: false });
    viewer.render(80);

    viewer.handleInput("v");
    viewer.handleInput("c");
    viewer.handleInput("a😀c");
    viewer.handleInput("\u001b[D");
    viewer.handleInput("\u001b[D");
    viewer.handleInput("b");
    viewer.handleInput("\u001b[13;3u");

    expect(comments).toEqual(["ab😀c"]);
  });

  it("sends a file-level comment from selection mode", async () => {
    const filePath = await createSourceFile();
    const comments: Array<{ payload: CommentPayload; comment: string }> = [];
    const viewer = createViewer(
      { getRoot: () => dirname(filePath), projectCwd: dirname(filePath) },
      theme,
      (payload, comment) => comments.push({ payload, comment })
    );
    viewer.setFile({ name: "wrapped.ts", path: filePath, isDirectory: false });
    viewer.render(24);
    viewer.handleInput("v");
    expect(viewer.render(80).at(-1)).toContain("C: file comment");
    viewer.handleInput("j");
    viewer.handleInput("C");
    expect(viewer.render(80).join("\n")).toContain("Comment: whole file");
    viewer.handleInput("whole file");
    viewer.handleInput("\u0004");

    expect(comments).toEqual([
      {
        payload: expect.objectContaining({ relPath: "wrapped.ts", lineRange: "file", selectedText: "", isFile: true }),
        comment: "whole file",
      },
    ]);
    expect(formatCommentMessage(comments[0]!.payload, comments[0]!.comment)).toBe("@wrapped.ts: whole file\n");
  });
  it("keeps the logical cursor and comment range after a width change", async () => {
    const filePath = await createSourceFile();
    const comments: Array<{ payload: CommentPayload; comment: string }> = [];
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, (payload, comment) => comments.push({ payload, comment }));
    viewer.setFile({ name: "wrapped.ts", path: filePath, isDirectory: false });

    viewer.render(24);
    viewer.handleInput("j");
    const resized = viewer.render(120).filter(line => line.includes("<selectedBg>"));
    expect(resized).toHaveLength(1);
    expect(resized[0]).toContain("2 │ const next = 1;");

    viewer.handleInput("v");
    viewer.handleInput("c");
    viewer.handleInput("note");
    viewer.handleInput("\u0004");
    expect(comments[0]?.payload).toMatchObject({ lineRange: "line 2", selectedText: "const next = 1;" });
  });

  it("scrolls the viewport by rendered rows and keeps the logical cursor visible", async () => {
    const lines = ["const wrapped = 'this line is intentionally long enough to wrap';", ...Array.from({ length: 35 }, (_, index) => `const line${index + 1} = ${index + 1};`)];
    const filePath = await createSourceFile(`${lines.join("\n")}\n`);
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "many.ts", path: filePath, isDirectory: false });

    viewer.render(24);
    viewer.handleInput("\u001b[6~");
    const highlighted = viewer.render(24).filter(line => line.includes("<selectedBg>"));
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]).toContain("9 │ const line8");

    viewer.handleInput("g");
    viewer.handleInput("\u0004");
    expect(viewer.render(24).filter(line => line.includes("<selectedBg>"))[0]).toContain("9 │ const line8");

    viewer.handleInput("\u0015");
    expect(viewer.render(24).filter(line => line.includes("<selectedBg>"))[0]).toContain("9 │ const line8");

    viewer.handleInput("1");
    viewer.handleInput("2");
    viewer.handleInput("G");
    expect(viewer.render(24).filter(line => line.includes("<selectedBg>"))[0]).toContain("12 │ const line11");

    viewer.handleInput("1");
    viewer.handleInput("2");
    const replacementPath = await createSourceFile("const replacement = 1;\nconst final = 2;", "replacement.ts");
    viewer.setFile({ name: "replacement.ts", path: replacementPath, isDirectory: false });
    viewer.render(24);
    viewer.handleInput("G");
    expect(viewer.render(24).filter(line => line.includes("<selectedBg>"))[0]).toContain("2 │ const final = 2;");
  });

  it("loads a diff for a shell-like filename without executing it", async () => {
    const { root, filePath } = await createChangedFile("special $(touch injected).ts");
    const loaded = loadFileContent(filePath, { cwd: root, diffMode: true, hasChanges: true, width: 80, renderDocument: false, wordWrap: false }, theme);

    expect(loaded.logicalLines.join("\n")).toContain("export const value = 2;");
    await expect(stat(join(root, "injected"))).rejects.toThrow();
  });

  it("keeps a wrapped diff comment stable across widths", async () => {
    const { root, filePath } = await createChangedFile();
    const ansiTheme = { ...theme, fg: (_color: string, text: string) => `\x1b[38;5;123m${text}\x1b[0m` } as unknown as Theme;
    const wrappedDiff = loadFileContent(filePath, { cwd: root, diffMode: true, hasChanges: true, width: 24, renderDocument: false, wordWrap: true }, ansiTheme);
    expect(wrappedDiff.lines.slice(1).some(line => line.includes("\x1b[38;5;123m"))).toBe(true);

    const comments: Array<{ payload: CommentPayload; comment: string }> = [];
    const viewer = createViewer({ getRoot: () => root, projectCwd: root }, theme, (payload, comment) => comments.push({ payload, comment }));
    viewer.setFile({ name: "changed.ts", path: filePath, isDirectory: false, gitStatus: "M" });

    viewer.render(24);
    viewer.handleInput("/");
    viewer.handleInput("value = 2");
    viewer.handleInput("\r");
    expect(viewer.render(24).filter(line => line.includes("<selectedBg>"))[0]).toContain("+");

    viewer.handleInput("\u001b");
    viewer.handleInput("g");
    viewer.handleInput("w");
    viewer.render(24);
    viewer.handleInput("v");
    viewer.handleInput("c");
    viewer.render(120);
    viewer.handleInput("note");
    viewer.handleInput("\u0004");

    expect(comments[0]?.payload).toMatchObject({
      lineRange: "diff lines 1-1",
      selectedText: "- export const value = 1;",
    });
  });

  it("renders and selects staged modifications", async () => {
    const { root, filePath } = await createChangedFile();
    await execFile("git", ["add", "changed.ts"], { cwd: root });
    const comments: Array<{ payload: CommentPayload; comment: string }> = [];
    const viewer = createViewer({ getRoot: () => root, projectCwd: root }, theme, (payload, comment) => comments.push({ payload, comment }));
    viewer.setFile({ name: "changed.ts", path: filePath, isDirectory: false, gitStatus: "M" });

    expect(viewer.render(80).join("\n")).toMatch(/\+ \d+ │ export const value = 2;/);
    viewer.handleInput("v");
    viewer.handleInput("c");
    viewer.handleInput("staged note");
    viewer.handleInput("\u0004");

    expect(comments[0]?.payload).toMatchObject({
      lineRange: "diff lines 1-1",
      selectedText: "- export const value = 1;",
    });
  });

  it("renders staged-added files and keeps untracked files in normal view", async () => {
    const { root } = await createChangedFile();
    const stagedPath = join(root, "added.ts");
    await writeFile(stagedPath, "export const added = true;\n");
    await execFile("git", ["add", "added.ts"], { cwd: root });

    const staged = loadFileContent(stagedPath, { cwd: root, diffMode: true, hasChanges: true, width: 80, renderDocument: false, wordWrap: false }, theme);
    expect(staged.lines.join("\n")).toMatch(/\+ \d+ │ export const added = true;/);

    const untrackedPath = join(root, "untracked.ts");
    await writeFile(untrackedPath, "export const untracked = true;\n");
    const viewer = createViewer({ getRoot: () => root, projectCwd: root }, theme, () => {});
    viewer.setFile({ name: "untracked.ts", path: untrackedPath, isDirectory: false, gitStatus: "??" });
    expect(viewer.render(80).join("\n")).toContain("1 │ export const untracked = true;");
  });

  it("prefers an unstaged diff when a file also has staged changes", async () => {
    const { root, filePath } = await createChangedFile();
    await execFile("git", ["add", "changed.ts"], { cwd: root });
    await writeFile(filePath, "export const value = 3;\n");

    const loaded = loadFileContent(filePath, { cwd: root, diffMode: true, hasChanges: true, width: 80, renderDocument: false, wordWrap: false }, theme);
    const rendered = loaded.lines.join("\n");
    expect(rendered).toMatch(/- \d+ │ export const value = 2;/);
    expect(rendered).toMatch(/\+ \d+ │ export const value = 3;/);
    expect(rendered).not.toContain("export const value = 1;");
  });

  it("keeps the current rendered Markdown paragraph anchored across a width change", async () => {
    const filePath = await createSourceFile(
      "# Title\n\nThis paragraph contains a distinctive anchor phrase that should remain visible after the terminal becomes wider.\n\nAnother paragraph.\n",
      "README.md"
    );
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false });
    viewer.render(24);
    viewer.handleInput("w");

    let selected = "";
    for (let index = 0; index < 10; index++) {
      selected = viewer.render(24).find(line => line.includes("<selectedBg>")) ?? "";
      if (selected.includes("distinctive")) break;
      viewer.handleInput("j");
    }
    expect(selected).toContain("distinctive");

    const resized = viewer.render(80).find(line => line.includes("<selectedBg>")) ?? "";
    expect(resized).toContain("terminal becomes wider");
  });

  it("keeps the current rendered Markdown paragraph when the terminal narrows", async () => {
    const filePath = await createSourceFile(
      "# Title\n\nThis paragraph contains a distinctive anchor phrase that should remain visible after the terminal becomes narrower.\n\nAnother paragraph.\n",
      "README.md"
    );
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false });
    viewer.render(80);
    viewer.handleInput("w");

    let selected = "";
    for (let index = 0; index < 10; index++) {
      selected = viewer.render(80).find(line => line.includes("<selectedBg>")) ?? "";
      if (selected.includes("distinctive")) break;
      viewer.handleInput("j");
    }
    expect(selected).toContain("distinctive");

    const narrowed = viewer.render(24).find(line => line.includes("<selectedBg>")) ?? "";
    expect(narrowed).toContain("This paragraph");
  });
  it("resets rendered Markdown to the top when an anchor is ambiguous", async () => {
    const filePath = await createSourceFile(
      "# Title\n\nRepeated paragraph text.\n\nRepeated paragraph text.\n",
      "README.md"
    );
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false });
    viewer.render(24);
    viewer.handleInput("w");

    let repeatedRows = 0;
    for (let index = 0; index < 12; index++) {
      const selected = viewer.render(24).find(line => line.includes("<selectedBg>")) ?? "";
      if (selected.includes("Repeated paragraph text.")) repeatedRows++;
      if (repeatedRows === 2) break;
      viewer.handleInput("j");
    }
    expect(repeatedRows).toBe(2);

    const resized = viewer.render(80);
    const selected = resized.find(line => line.includes("<selectedBg>")) ?? "";
    expect(selected.replace(/\x1b\[[0-?]*[ -/]*[@-~]|<\/?selectedBg>/g, "")).toContain("Title");
  });
  it("resets rendered Markdown to the top when its anchor no longer exists", async () => {
    const filePath = await createSourceFile(
      "# Title\n\nThis paragraph contains a distinctive anchor phrase.\n",
      "README.md"
    );
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false });
    viewer.render(24);
    viewer.handleInput("w");
    viewer.handleInput("j");
    await writeFile(filePath, "# Replacement\n\nNew paragraph.\n");

    const resized = viewer.render(80);
    expect(resized.join("\n")).toContain("Replacement");
    const selected = resized.find(line => line.includes("<selectedBg>")) ?? "";
    expect(selected.replace(/<\/?selectedBg>/g, "").trim()).toBe("");
  });

  it("resets rendered Markdown selection to a source-aligned raw line", async () => {
    const filePath = await createSourceFile("# Title\n\nThis paragraph is deliberately long enough to wrap when rendered in a narrow viewer.\n", "README.md");
    const comments: Array<{ payload: CommentPayload; comment: string }> = [];
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir() }, theme, (payload, comment) => comments.push({ payload, comment }));
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false });
    const noWrap = loadFileContent(filePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 24, renderDocument: true, wordWrap: false }, theme);
    const wrapped = loadFileContent(filePath, { cwd: tmpdir(), diffMode: false, hasChanges: false, width: 24, renderDocument: true, wordWrap: true }, theme);
    expect(wrapped.lines.length).toBeGreaterThan(noWrap.lines.length);
    expect(noWrap.lines.every(line => !line.endsWith(" "))).toBe(true);

    const noWrapView = viewer.render(80);
    expect(noWrapView[0]).toContain("[NO WRAP]");
    expect(noWrapView.filter(line => line.includes("This paragraph")).length).toBe(1);

    const narrowNoWrapView = viewer.render(24);
    expect(narrowNoWrapView.some(line => line.includes("..."))).toBe(true);
    viewer.handleInput("w");
    const wrappedView = viewer.render(24);
    expect(wrappedView.filter(line => /This paragraph|deliberately long|enough to wrap|rendered in a|narrow viewer/.test(line)).length).toBeGreaterThan(1);
    expect(viewer.render(80)[0]).toContain("[WRAP]");
    expect(viewer.render(48)[0]).toContain("[WRAP]");
    viewer.handleInput("j");
    viewer.handleInput("v");
    expect(viewer.render(24)[0]).toContain("[RAW]");
    viewer.handleInput("c");
    viewer.handleInput("note");
    viewer.handleInput("\u0004");

    expect(comments[0]?.payload).toMatchObject({ lineRange: "line 1", selectedText: "# Title" });
  });

  it("leaves diff mode when a refreshed Markdown file becomes untracked", async () => {
    const filePath = await createSourceFile("# Title\n", "README.md");
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false, gitStatus: " M" });
    expect(viewer.render(100)[0]).toContain("[DIFF]");
    expect(viewer.render(100).at(-1)).toContain("d: diff");
    expect(viewer.render(100).at(-1)).not.toContain("m/r:");
    viewer.handleInput("?");
    expect(viewer.render(100).slice(-2).join("\n")).toContain("d: diff");
    expect(viewer.render(100).slice(-2).join("\n")).not.toContain("m/r:");
    viewer.handleInput("?");
    viewer.handleInput("v");
    expect(viewer.render(100).at(-1)).toContain("v/Esc: cancel");

    viewer.updateFileRef({ name: "README.md", path: filePath, isDirectory: false, gitStatus: "??" });
    await new Promise(resolve => setTimeout(resolve, 20));
    const header = viewer.render(100)[0];
    expect(header).toContain("[UNTRACKED]");
    expect(header).toContain("[RENDERED]");
    expect(header).not.toContain("[DIFF]");
    expect(viewer.render(100).at(-1)).toContain("m/r: raw/render");
    expect(viewer.render(100).at(-1)).not.toContain("d: diff");
    viewer.handleInput("?");
    expect(viewer.render(100).slice(-2).join("\n")).toContain("m/r: raw/render");
    expect(viewer.render(100).slice(-2).join("\n")).not.toContain("d: diff");
  });

  it("toggles Markdown rendering with r", async () => {
    const filePath = await createSourceFile("# Title\n\nText\n", "README.md");
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false, gitStatus: "??" });
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(viewer.render(100)[0]).toContain("[UNTRACKED]");
    expect(viewer.render(100)[0]).toContain("[RENDERED]");
    viewer.handleInput("r");
    expect(viewer.render(100)[0]).toContain("[RAW]");
    viewer.handleInput("r");
    expect(viewer.render(100)[0]).toContain("[RENDERED]");
    viewer.handleInput("m");
    expect(viewer.render(100)[0]).toContain("[RAW]");

    const sourcePath = await createSourceFile("const value = 1;\n", "source.ts");
    viewer.setFile({ name: "source.ts", path: sourcePath, isDirectory: false });
    viewer.handleInput("r");
    expect(viewer.render(100)[0]).not.toContain("[RAW]");
  });
  it("positions source lines in raw Markdown and clamps beyond the last line", async () => {
    const content = `${Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n")}`;
    const filePath = await createSourceFile(content, "notes.md");
    const preview = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir(), readOnly: true }, theme, () => {});
    preview.setFile({ name: "notes.md", path: filePath, isDirectory: false }, 37);
    const positioned = preview.render(40).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    expect(positioned).toContain("37 │ line 37");
    expect(positioned).not.toMatch(/\n\s*1 │ line 1(?:\n|$)/);
    preview.setFile({ name: "notes.md", path: filePath, isDirectory: false }, 900);
    const clamped = preview.render(40).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    expect(clamped).toContain("40 │ line 40");
  });
  it("shows both endpoints of a requested source range when the viewport can fit them", async () => {
    const content = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n");
    const filePath = await createSourceFile(content, "range.md");
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "range.md", path: filePath, isDirectory: false }, 126, 140);
    const visible = viewer.render(80).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    expect(visible).toContain("126 │ line 126");
    expect(visible).toContain("140 │ line 140");
    expect(visible).not.toContain("125 │ line 125");
    expect(visible).not.toContain("[RENDERED]");
    viewer.setFile({ name: "range.md", path: filePath, isDirectory: false }, 126, 180);
    const longRange = viewer.render(80).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    expect(longRange).toContain("126 │ line 126");
    expect(longRange).not.toContain("180 │ line 180");
    viewer.setFile({ name: "range.md", path: filePath, isDirectory: false }, 900, 999);
    expect(viewer.render(80).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")).toContain("200 │ line 200");
  });
  it("keeps a fitting source range visible after rewrapping at a narrower width", async () => {
    const content = Array.from({ length: 200 }, (_, index) => `line ${index + 1} ${"x".repeat(84)}`).join("\n");
    const filePath = await createSourceFile(content, "wrapped-range.md");
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir(), wordWrapByPath: new Map([[filePath, true]]) }, theme, () => {});
    viewer.setFile({ name: "wrapped-range.md", path: filePath, isDirectory: false }, 126, 130);
    const withoutAnsi = (width: number) => viewer.render(width).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    expect(withoutAnsi(120)).toContain("130 │ line 130");
    const narrow = withoutAnsi(70);
    expect(narrow).toContain("126 │ line 126");
    expect(narrow).toContain("130 │ line 130");
  });

  it("releases range positioning when a search has no matches", async () => {
    const content = Array.from({ length: 200 }, (_, index) => `line ${index + 1} ${"x".repeat(84)}`).join("\n");
    const filePath = await createSourceFile(content, "searched-range.md");
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir(), wordWrapByPath: new Map([[filePath, true]]) }, theme, () => {});
    viewer.setFile({ name: "searched-range.md", path: filePath, isDirectory: false }, 126, 130);
    viewer.render(120);
    viewer.handleInput("/");
    viewer.handleInput("Z");
    viewer.handleInput("\r");
    const narrow = viewer.render(70).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    expect(narrow).toContain("126 │ line 126");
    expect(narrow).not.toContain("130 │ line 130");
  });

  it("uses source rather than diff line numbers for a changed file target", async () => {
    const { root, filePath } = await createChangedFile();
    const preview = createViewer({ getRoot: () => root, projectCwd: root, readOnly: true }, theme, () => {});
    preview.setFile({ name: "changed.ts", path: filePath, isDirectory: false, gitStatus: "M" }, 1);
    expect(preview.render(80)[0]).not.toContain("[DIFF]");
    preview.setFile({ name: "changed.ts", path: filePath, isDirectory: false, gitStatus: "M" });
    expect(preview.render(80)[0]).toContain("[DIFF]");
  });
  it("shows ignored files as normal content rather than an unavailable diff", async () => {
    const filePath = await createSourceFile("ignored content\n", "ignored.txt");
    const viewer = createViewer({ getRoot: () => tmpdir(), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "ignored.txt", path: filePath, isDirectory: false, gitStatus: "!!" });
    const lines = viewer.render(80).join("\n");
    expect(lines).toContain("ignored content");
    expect(lines).not.toContain("[DIFF]");
    expect(viewer.handleInput("d")).toEqual({ type: "none" });
  });
});

describe("document rendering", () => {
  it("renders HTML once converted and toggles to its highlighted source", async () => {
    const html = "<html><head><title>Page</title><script>alert(1)</script></head><body><h1>Heading</h1><p>Some <b>bold</b> text</p></body></html>\n";
    const filePath = await createSourceFile(html, "page.html");
    const requestRender = vi.fn();
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir(), requestRender }, theme, () => {});
    viewer.setFile({ name: "page.html", path: filePath, isDirectory: false });

    const pending = viewer.render(80);
    expect(pending[0]).toContain("[RENDERED]");
    expect(pending.join("\n")).toContain("Rendering…");
    await documentSettled(filePath, "html");
    expect(requestRender).toHaveBeenCalled();

    const rendered = viewer.render(80).join("\n");
    expect(rendered).toContain("Heading");
    expect(rendered).toContain("Some bold text");
    expect(rendered).not.toContain("<h1>");
    expect(rendered).not.toContain("alert(1)");
    expect(viewer.render(80).at(-1)).toContain("m/r: raw/render");

    viewer.handleInput("r");
    const raw = viewer.render(80);
    expect(raw[0]).toContain("[RAW]");
    expect(raw.join("\n")).toContain("1 │ <html>");
  });

  it("renders a PDF's extracted text and comments on its source lines", async () => {
    const filePath = await createSourceFile(minimalPdf(["Hello PDF world"]), "doc.pdf");
    const comments: CommentPayload[] = [];
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir() }, theme, payload => comments.push(payload));
    // The browser counts newlines in the PDF's bytes; the viewer shows the extracted text's lines.
    viewer.setFile({ name: "doc.pdf", path: filePath, isDirectory: false, gitStatus: " M", lineCount: 33 });

    const pending = viewer.render(80);
    expect(pending[0]).not.toContain("33L");
    expect(pending[0]).toContain("[RENDERED]");
    expect(pending[0]).not.toContain("[DIFF]");
    expect(pending.at(-1)).not.toContain("d: diff");
    await documentSettled(filePath, "pdf");

    const rendered = viewer.render(80);
    expect(rendered.join("\n")).toContain("Hello PDF world");
    expect(rendered.join("\n")).not.toContain("Preview unavailable");
    const extracted = convertDocument(filePath, "pdf");
    if (extracted.status !== "ready") throw new Error(`PDF conversion ${extracted.status}`);
    expect(rendered[0]).toContain(` ${extracted.markdown.split("\n").length}L`);

    viewer.handleInput("/");
    for (const character of "Hello") viewer.handleInput(character);
    viewer.handleInput("\r");
    const raw = viewer.render(80);
    expect(raw[0]).toContain("[RAW]");
    expect(raw[0]).toContain("[1/1]");
    viewer.handleInput("v");
    viewer.handleInput("c");
    viewer.handleInput("note");
    viewer.handleInput("\u0004");
    expect(comments[0]?.selectedText).toContain("Hello PDF world");
  });

  it("labels each PDF page in the rendered view and keeps the source markers raw", async () => {
    const filePath = await createSourceFile(minimalPdf(["First page text", "Second page text"]), "pages.pdf");
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "pages.pdf", path: filePath, isDirectory: false });
    viewer.render(80);
    await documentSettled(filePath, "pdf");

    const rendered = viewer.render(80).join("\n");
    expect(rendered).toMatch(/── Page 1 ──[\s\S]*First page text[\s\S]*── Page 2 ──[\s\S]*Second page text/);
    expect(rendered).not.toContain("<!--");

    viewer.handleInput("r");
    const raw = viewer.render(80).join("\n");
    expect(raw).toContain("<!-- Page 2 -->");
    expect(raw).not.toContain("── Page 2 ──");
  });

  it("opens a requested PDF source line once its text is extracted", async () => {
    const filePath = await createSourceFile(minimalPdf(["First line"]), "lines.pdf");
    await documentSettled(filePath, "pdf");
    const extracted = convertDocument(filePath, "pdf");
    if (extracted.status !== "ready") throw new Error(`PDF conversion ${extracted.status}`);
    const lineCount = extracted.markdown.split("\n").length;
    await writeFile(filePath, minimalPdf(["Changed line"]));
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "lines.pdf", path: filePath, isDirectory: false }, lineCount);

    expect(viewer.render(80).join("\n")).toContain("Rendering…");
    await documentSettled(filePath, "pdf");
    const opened = viewer.render(80);
    expect(opened[0]).toContain("[RAW]");
    const cursorRow = opened.find(line => line.includes("<selectedBg>")) ?? "";
    expect(cursorRow).toContain(`${lineCount} │`);
  });

  it("reports a PDF that cannot be converted", async () => {
    const filePath = await createSourceFile("not a pdf\n", "broken.pdf");
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "broken.pdf", path: filePath, isDirectory: false });
    viewer.render(80);
    await documentSettled(filePath, "pdf");
    expect(viewer.render(80).join("\n")).toContain("Unable to render: PDF conversion failed");
  });

  it("ignores a conversion that finishes after the viewer moved to another file", async () => {
    const pdfPath = await createSourceFile(minimalPdf(["Left behind"]), "left.pdf");
    const sourcePath = await createSourceFile("const value = 1;\n", "next.ts");
    const requestRender = vi.fn();
    const viewer = createViewer({ getRoot: () => dirname(pdfPath), projectCwd: tmpdir(), requestRender }, theme, () => {});
    viewer.setFile({ name: "left.pdf", path: pdfPath, isDirectory: false });
    viewer.render(80);
    viewer.setFile({ name: "next.ts", path: sourcePath, isDirectory: false });
    viewer.render(80);
    await documentSettled(pdfPath, "pdf");
    expect(requestRender).not.toHaveBeenCalled();
    expect(viewer.render(80).join("\n")).toContain("const value = 1;");
  });

  it("renders Markdown again after leaving its diff", async () => {
    const { root, filePath } = await createChangedFile("README.md", "# Title\n\nBody\n", "# Title\n\nChanged body\n");
    const viewer = createViewer({ getRoot: () => root, projectCwd: root }, theme, () => {});
    viewer.setFile({ name: "README.md", path: filePath, isDirectory: false, gitStatus: " M" });
    expect(viewer.render(80)[0]).toContain("[DIFF]");
    viewer.handleInput("d");
    const rendered = viewer.render(80);
    expect(rendered[0]).toContain("[RENDERED]");
    expect(rendered.join("\n")).not.toContain("# Title");
  });

  it("keeps a preview rendered after its file is briefly unreadable", async () => {
    const filePath = await createSourceFile("# Title\n\nBody\n", "README.md");
    const preview = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir(), readOnly: true }, theme, () => {});
    preview.setFile({ name: "README.md", path: filePath, isDirectory: false });
    expect(preview.render(80)[0]).toContain("[RENDERED]");

    await rm(filePath);
    expect(preview.render(80).join("\n")).toContain("Error loading file");
    await writeFile(filePath, "# Title\n\nBody again\n");
    const restored = preview.render(80);
    expect(restored[0]).toContain("[RENDERED]");
    expect(restored.join("\n")).toContain("Body again");
    expect(restored.join("\n")).not.toContain("# Title");
  });

  it("renders .markdown files like .md files", async () => {
    const filePath = await createSourceFile("# Notes\n\nBody\n", "notes.markdown");
    const viewer = createViewer({ getRoot: () => dirname(filePath), projectCwd: tmpdir() }, theme, () => {});
    viewer.setFile({ name: "notes.markdown", path: filePath, isDirectory: false });
    const rendered = viewer.render(80);
    expect(rendered[0]).toContain("[RENDERED]");
    expect(rendered.join("\n")).not.toContain("# Notes");
  });
});
