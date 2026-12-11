import { execFile as execFileCallback } from "node:child_process";
import * as fsp from "node:fs/promises";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { promisify } from "node:util";

import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi, type Mock } from "bun:test";

import { createFileBrowser } from "../src/browser.ts";
import * as git from "../src/git.ts";
import { getGitBranchAsync, getGitDiffStats, getGitDiffStatsAsync, getGitFileList, getGitFileListAsync, getGitStatus, getGitStatusAsync } from "../src/git.ts";
import * as host from "../src/host.ts";
import { CURSOR_MARKER, getAgentDir, setTerminalSizeSource, visibleWidth, type Theme } from "../src/host.ts";
import editorExtension, { createRootAnchors, getCommandRootKey, getOverlayPathWidths, getRestoreBrowsePositionSettingsPath, hasMultipleDistinctCommandRoots, parseReadfilesPaths, readPinnedRoots, readRestoreBrowsePositionSetting, resolveReadfilesTarget, resolveRestoredPosition, sanitizeRestorePathLabel, shouldCaptureBrowsePosition, shouldRestoreBrowsePosition, writePinnedRoots } from "../src/index.ts";
import { createOverlayActivityPresenter } from "../src/overlay-activity.ts";
import { advanceTimersByTimeAsync, runAllTimersAsync } from "./timers.ts";

const execFile = promisify(execFileCallback);
// The host's colorless theme, so highlighted and rendered rows are plain text.
const theme = { ...PLAIN_THEME, bold: (text: string) => text } as unknown as Theme;

const directories: string[] = [];

async function createChangedRepository(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
  directories.push(directory);
  await mkdir(join(directory, "src", "nested"), { recursive: true });
  await mkdir(join(directory, "deep", "a", "b", "c", "d", "e", "f", "g"), { recursive: true });
  await mkdir(join(directory, ".pi"), { recursive: true });
  await writeFile(join(directory, "src", "nested", "changed.ts"), "export const value = 1;\n");
  await writeFile(join(directory, "src", "nested", "unchanged.ts"), "export const stable = true;\n");
  await writeFile(join(directory, "unchanged.ts"), "export const stable = true;\n");
  await writeFile(join(directory, "deep", "a", "b", "c", "d", "e", "f", "g", "leaf.ts"), "export const deep = true;\n");
  await execFile("git", ["init"], { cwd: directory });
  await execFile("git", ["config", "user.email", "test@example.com"], { cwd: directory });
  await execFile("git", ["config", "user.name", "Test User"], { cwd: directory });
  await execFile("git", ["add", "."], { cwd: directory });
  await execFile("git", ["commit", "-m", "initial"], { cwd: directory });
  await writeFile(join(directory, "src", "nested", "changed.ts"), "export const value = 2;\n");
  await writeFile(join(directory, ".pi", "settings.json"), "{}\n");
  return directory;
}

async function createNestedRepository(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
  directories.push(directory);
  await mkdir(join(directory, "parent", "nested"), { recursive: true });
  await writeFile(join(directory, "parent", "nested", "leaf.ts"), "export const leaf = true;\n");
  await execFile("git", ["init"], { cwd: directory });
  await execFile("git", ["config", "user.email", "test@example.com"], { cwd: directory });
  await execFile("git", ["config", "user.name", "Test User"], { cwd: directory });
  await execFile("git", ["add", "."], { cwd: directory });
  await execFile("git", ["commit", "-m", "initial"], { cwd: directory });
  return directory;
}

async function addChangedRootFile(root: string): Promise<string> {
  const fileName = "root-changed.ts";
  const filePath = join(root, fileName);
  await writeFile(filePath, "export const version = 1;\n");
  await execFile("git", ["add", "--", fileName], { cwd: root });
  await execFile("git", ["commit", "-m", "add root change fixture"], { cwd: root });
  await writeFile(filePath, "export const version = 2;\n");
  return fileName;
}

/** Run `run` with content search answering each query from `matchesByQuery`: root-relative paths of the files that match. */
async function withMockedContentSearch<T>(matchesByQuery: Record<string, string[]>, run: () => Promise<T>): Promise<T> {
  const search = spyOn(host, "findFilesContaining").mockImplementation((root, literal) =>
    Promise.resolve((matchesByQuery[literal] ?? []).map(path => join(root, path)))
  );
  try {
    return await run();
  } finally {
    search.mockRestore();
  }
}

/** Fail every directory read of a path `isBlocked` accepts; the others reach the filesystem. */
function failDirectoryReads(isBlocked: (path: string) => boolean): Mock<typeof fsp.readdir> {
  const readDirectory = fsp.readdir;
  return spyOn(fsp, "readdir").mockImplementation((async (path: string, options: { withFileTypes: true }) => {
    if (isBlocked(path)) throw new Error("unavailable");
    return readDirectory(path, options);
  }) as typeof fsp.readdir);
}

async function waitForScanComplete(browser: { getActivityLabel(): string }): Promise<void> {
  await waitFor(() => browser.getActivityLabel() === "");
}

async function waitForChangedFiles(browser: { getActivityLabel(): string; render(width: number): string[] }, fileNames: string[]): Promise<void> {
  await waitForScanComplete(browser);
  await waitFor(() => {
    const rendered = browser.render(100).join("\n");
    return fileNames.every(fileName => rendered.split("\n").some(line => line.includes(fileName) && line.includes(" M")));
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for browser state");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function removeDirectoryWithRetry(directory: string): Promise<void> {
  // `git status` refreshes its index via a short-lived lock. Browser instances
  // intentionally load Git metadata in the background, so CI can reach cleanup
  // while that lock is still being removed on Linux.
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true, maxRetries: 0 });
      return;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" || attempt === 9) throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}

let copyToClipboard: Mock<typeof host.copyToClipboard>;

beforeEach(() => {
  copyToClipboard = spyOn(host, "copyToClipboard").mockResolvedValue(undefined);
});

afterEach(async () => {
  await Promise.all(directories.splice(0).map(removeDirectoryWithRetry));
  copyToClipboard.mockRestore();
  // The command handler points the terminal size at its overlay's ui.
  setTerminalSizeSource(() => ({ columns: process.stdout.columns, rows: process.stdout.rows }));
});

describe("file browser expanded changed view", () => {
  it("toggles the expanded changed view with C", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    browser.handleInput("C");
    const rendered = browser.render(100).join("\n");

    expect(rendered).toContain("changed.ts");
    expect(rendered).not.toContain("unchanged.ts");

    browser.handleInput("C");
    expect(browser.render(100).join("\n")).toContain("unchanged.ts");
  });
  it("copies the selected directory path", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);

    browser.render(100);
    browser.handleInput("p");
    browser.handleInput("y");
    await waitFor(() => copyToClipboard.mock.calls.length > 0);
    await waitFor(() => browser.isPathCopied());
    expect(copyToClipboard).toHaveBeenCalledWith(browser.getBrowsePosition().directoryPath);
    expect(browser.isPathCopied()).toBe(true);
  });

  it("discards browser copy feedback after re-rooting", async () => {
    const parent = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-parent-"));
    directories.push(parent);
    const root = join(parent, "root");
    await mkdir(root);
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    let resolveCopy!: () => void;
    const pendingCopy = new Promise<void>(resolve => { resolveCopy = resolve; });
    copyToClipboard.mockImplementationOnce(() => pendingCopy);

    try {
      browser.render(40);
      browser.handleInput("y");
      browser.handleInput("u");
      expect(browser.getRootPath()).toBe(parent);
      resolveCopy();
      await Promise.resolve();
      await Promise.resolve();

      expect(browser.isPathCopied()).toBe(false);
    } finally {
      browser.handleInput("q");
    }
  });

  it("reports browser copy failures without preview", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    browser.render(100);
    browser.handleInput("p");
    copyToClipboard.mockRejectedValueOnce(new Error("clipboard unavailable"));

    browser.handleInput("y");
    await waitFor(() => browser.isPathCopyError());
    expect(browser.isPathCopied()).toBe(false);
  });

  it("shows browser copy feedback in an available preview", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    browser.render(100);

    browser.handleInput("y");
    await waitFor(() => browser.render(100).join("\n").includes("Path copied"));
    expect(browser.isPathCopied()).toBe(false);
  });

  it("keeps advanced shortcuts out of the default browser help", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);

    const help = browser.render(160).at(-1) ?? "";
    expect(help).toContain("?: help");
    expect(help).not.toContain("y: copy path");
    expect(help).not.toContain("*: pin");
    expect(help).not.toContain("q: close");
  });

  it("shows root switching only in expanded multi-root help", async () => {
    const first = await createChangedRepository();
    const second = await createChangedRepository();
    const browser = createFileBrowser(first, new Set(), theme, () => {}, () => {}, () => {}, first, undefined, undefined, [
      { id: first, path: first, label: "First" },
      { id: second, path: second, label: "Second" },
    ]);
    await waitForScanComplete(browser);

    expect(browser.render(160).at(-1)).not.toContain("Tab/⇧Tab: roots");
    browser.handleInput("?");
    expect(browser.render(160).slice(-3).join("\n")).toContain("Tab/⇧Tab: roots");
    browser.handleInput("c");
    const changedHelp = browser.render(160).slice(-3);
    expect(changedHelp.join("\n")).toContain("[changed]");
    expect(changedHelp.every(line => visibleWidth(line) <= 79)).toBe(true);
  });

  it("keeps top-level directories with only deep tracked paths", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    expect(browser.render(100).join("\n")).toContain("deep");
  });

  it("fills the selected row and uses the text theme token", async () => {
    const root = await createChangedRepository();
    const colors: string[] = [];
    const visualTheme = {
      ...theme,
      fg: (color: string, text: string) => {
        colors.push(color);
        return text;
      },
      bg: (_color: string, text: string) => `<selectedBg>${text}</selectedBg>`,
    } as unknown as Theme;
    const browser = createFileBrowser(root, new Set(), visualTheme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    const selected = browser.render(60).find(line => line.includes("<selectedBg>")) ?? "";
    expect(selected.replace(/<\/?selectedBg>/g, "")).toHaveLength(60);
    expect(colors).toContain("text");
  });

  it("keeps Git status visible when a narrow browser truncates names", async () => {
    const root = await createChangedRepository();
    const changedFile = await addChangedRootFile(root);
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForChangedFiles(browser, [changedFile]);
    browser.handleInput("C");
    const narrowChangedLine = () => browser.render(12).find(line => line.includes("root-"));
    await waitFor(() => narrowChangedLine()?.includes(" M") ?? false);
    expect(narrowChangedLine()).toContain("…");
    expect(visibleWidth(narrowChangedLine()!)).toBeLessThanOrEqual(12);
    expect(narrowChangedLine()).toContain(" M");
  });
  it("uses stable labels for background activity", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    const rendered = browser.render(100).join("\n");
    expect(browser.getActivityLabel()).toBe("");
    expect(rendered).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
  });

  it("marks files modified by the current agent session with a robot", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set([join(root, "unchanged.ts")]), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    expect(browser.render(100).join("\n")).toContain("🤖");
    browser.handleInput("c");
    expect(browser.render(100).join("\n")).toContain("unchanged.ts");
  });

  it("exposes the root path for the overlay title", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});

    expect(browser.getRootPath()).toBe(root);
  });

  it("cancels an empty browser search with backspace", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});

    browser.handleInput("/");
    browser.handleInput("\u007f");

    expect(browser.render(100).join("\n")).not.toContain(`${CURSOR_MARKER}█`);
  });

  it("closes the browser on q or Escape", async () => {
    const root = await createChangedRepository();
    let closes = 0;
    const createBrowser = () => createFileBrowser(root, new Set(), theme, () => { closes += 1; }, () => {}, () => {});

    createBrowser().handleInput("q");
    createBrowser().handleInput("\u001b");

    expect(closes).toBe(2);
  });

  it("cancels an in-flight scan when closing a browser", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-scan-"));
    directories.push(root);
    let started!: () => void;
    let release!: () => void;
    let renders = 0;
    const scanStarted = new Promise<void>(resolve => { started = resolve; });
    const unblockScan = new Promise<void>(resolve => { release = resolve; });
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => { renders += 1; }, root, undefined, undefined, undefined, {
      readDirectory: async path => {
        if (path === root) {
          started();
          await unblockScan;
        }
        return [];
      },
    });

    await scanStarted;
    browser.handleInput("q");
    renders = 0;
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(browser.getActivityLabel()).toBe("");
    expect(renders).toBe(0);
  });
  it("restores a recorded file selection in its directory", async () => {
    const root = await createChangedRepository();
    const selectedFile = join(root, "unchanged.ts");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, selectedFile);

    await waitForScanComplete(browser);

    expect(browser.getBrowsePosition()).toEqual({
      rootPath: root,
      directoryPath: root,
      selectedFilePath: selectedFile,
    });
  });
  it("opens a command file directly in the viewer at its source line, then returns to its selected parent browser", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-file-target-"));
    directories.push(root);
    const file = join(root, "target.ts");
    await writeFile(file, `${Array.from({ length: 45 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n")}\n`);
    const pin = vi.fn(async () => ({ anchors: [{ id: root, path: root, label: "root", pinned: true }], message: "Pinned" }));
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, file, undefined,
      [{ id: root, path: root, label: "root" }], { commandFilePath: file, initialSourceLine: 37, initialSourceEndLine: 40, togglePinnedRoot: pin });
    expect(browser.render(120).join("\n")).toContain("const line37 = 37;");
    expect(browser.render(120).join("\n")).toContain("const line40 = 40;");
    expect(browser.render(120).join("\n")).not.toContain("const line1 = 1;");
    await waitFor(() => browser.getBrowsePosition().selectedFilePath === file);
    browser.handleInput("q");
    expect(browser.getBrowsePosition()).toEqual({ rootPath: root, directoryPath: root, selectedFilePath: file });
    expect(browser.render(120).join("\n")).toContain("target.ts");
    expect(browser.render(120).join("\n")).toContain("const line37 = 37;");
    expect(browser.render(120).join("\n")).toContain("const line40 = 40;");
    browser.handleInput("*");
    await waitFor(() => pin.mock.calls.length === 1);
    expect(pin).toHaveBeenCalledWith(root);
  });
  it("opens a command file without a line immediately and keeps its browser selection", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-file-target-"));
    directories.push(root);
    const file = join(root, "plain.txt");
    await writeFile(file, "plain body\n");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, file, undefined,
      [{ id: root, path: root, label: "root" }], { commandFilePath: file });
    const title = browser.render(50)[0];
    expect(title).toStartWith("plain.txt");
    expect(title).toEndWith(" 2L");
    browser.handleInput("q");
    await waitFor(() => browser.getBrowsePosition().selectedFilePath === file);
  });
  it("opens a narrow command file directly and clamps an out-of-range source line", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-file-target-"));
    directories.push(root);
    const file = join(root, "target.ts");
    await writeFile(file, "first\nlast\n");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, file, undefined,
      [{ id: root, path: root, label: "root" }], { commandFilePath: file, initialSourceLine: resolveReadfilesTarget(`${file}:900-999`, root).line });
    expect(browser.render(50).join("\n")).toContain("last");
    await waitFor(() => browser.getBrowsePosition().selectedFilePath === file);
    browser.handleInput("q");
    expect(browser.getBrowsePosition().selectedFilePath).toBe(file);
  });
  it("keeps the command viewer open as Git metadata replaces the provisional file node", async () => {
    const root = await createChangedRepository();
    const parent = join(root, "src", "nested");
    const file = join(parent, "changed.ts");
    const browser = createFileBrowser(parent, new Set(), theme, () => {}, () => {}, () => {}, root, file, undefined,
      [{ id: parent, path: parent, label: "nested" }], { commandFilePath: file });
    expect(browser.render(120).join("\n")).toContain("changed.ts");
    await waitFor(() => browser.render(120).join("\n").includes("d: diff"));
    browser.handleInput("q");
    expect(browser.getBrowsePosition().selectedFilePath).toBe(file);
  });
  it("keeps a command-selected Git-ignored file after the Git tree replaces the scan", async () => {
    const root = await createChangedRepository();
    const file = join(root, "ignored.ts");
    await writeFile(join(root, ".gitignore"), "ignored.ts\n");
    await writeFile(file, `${Array.from({ length: 45 }, (_, index) => `line ${index + 1}`).join("\n")}\n`);
    const browser = createFileBrowser(root, new Set([file]), theme, () => {}, () => {}, () => {}, root, file, undefined,
      [{ id: root, path: root, label: "root" }], { commandFilePath: file, initialSourceLine: 37 });
    expect(browser.render(50).join("\n")).toContain("line 37");
    browser.handleInput("q");
    await waitForScanComplete(browser);
    const { stdout: branch } = await execFile("git", ["branch", "--show-current"], { cwd: root });
    await waitFor(() => browser.render(50).join("\n").includes(`(${branch.trim()})`));
    expect(browser.getBrowsePosition().selectedFilePath).toBe(file);
    expect(browser.render(120).join("\n")).toContain("line 37");
    browser.handleInput("c");
    expect(browser.render(50).join("\n")).not.toContain("ignored.ts");
  });
  it.skipIf(sep !== "/")("keeps command-selected Git filenames with trailing spaces or backslashes intact", async () => {
    const root = await createChangedRepository();
    await writeFile(join(root, ".gitignore"), "name\\ \n");
    const { stdout: branch } = await execFile("git", ["branch", "--show-current"], { cwd: root });
    for (const name of ["name ", "slash\\name", "untracked "]) {
      const file = join(root, name);
      await writeFile(file, "target body\n");
      const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, file, undefined,
        [{ id: root, path: root, label: "root" }], { commandFilePath: file });
      browser.handleInput("q");
      await waitFor(() => browser.render(50).join("\n").includes(`(${branch.trim()})`));
      expect(browser.getBrowsePosition().selectedFilePath).toBe(file);
      expect(browser.render(120).join("\n")).not.toContain("[DIFF]");
      if (name === "untracked ") {
        expect(browser.render(50).filter(line => line.includes("untracked"))).toHaveLength(1);
      }
    }
  });
  it("allows an explicitly requested hidden file without revealing other hidden files", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-hidden-target-"));
    directories.push(root);
    const file = join(root, ".env");
    await writeFile(file, "SECRET=example\n");
    await writeFile(join(root, "other.ts"), "other\n");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, file, undefined,
      [{ id: root, path: root, label: "root" }], { commandFilePath: file });
    browser.handleInput("q");
    await waitFor(() => browser.getBrowsePosition().selectedFilePath === file);
    expect(browser.render(100).join("\n")).toContain(".env");
  });
  it("does not reuse a command file line after returning to the browser and re-rooting", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-reroot-target-"));
    directories.push(root);
    const file = join(root, "target.ts");
    await writeFile(file, `${Array.from({ length: 45 }, (_, index) => `line ${index + 1}`).join("\n")}\n`);
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, file, undefined,
      [{ id: root, path: root, label: "root" }], { commandFilePath: file, initialSourceLine: 37 });
    expect(browser.render(50).join("\n")).toContain("line 37");
    browser.handleInput("q");
    await waitFor(() => browser.getBrowsePosition().selectedFilePath === file);
    browser.handleInput("u");
    await waitFor(() => browser.getBrowsePosition().rootPath !== root);
    browser.handleInput(".");
    await waitFor(() => browser.getBrowsePosition().selectedFilePath === file);
    expect(browser.render(120).join("\n")).toContain("line 1");
    expect(browser.render(120).join("\n")).not.toContain("line 37");
    browser.handleInput("\r");
    expect(browser.render(120).join("\n")).toContain("line 1");
    expect(browser.render(120).join("\n")).not.toContain("line 37");
  });
  it("preserves a provisional selection, expansions, and open viewer when Git publishes its tree", async () => {
    const listGitFiles = git.getGitFileListAsync;
    const delayedList = spyOn(git, "getGitFileListAsync").mockImplementation(async (cwd, signal) => {
      const result = await listGitFiles(cwd, signal);
      await new Promise(resolve => setTimeout(resolve, 100));
      return result;
    });
    try {
      const root = await createChangedRepository();
      const selectedFile = join(root, "src", "nested", "changed.ts");
      const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, selectedFile);

      await waitFor(() => browser.getBrowsePosition().selectedFilePath === selectedFile);
      browser.handleInput("\r");
      await waitFor(() => browser.render(100).join("\n").includes("export const value = 2"));
      await waitForScanComplete(browser);

      expect(browser.getBrowsePosition().selectedFilePath).toBe(selectedFile);
      expect(browser.render(100).join("\n")).toContain("export const value = 2");
    } finally {
      delayedList.mockRestore();
    }
  });
  it("keeps the provisional tree when the status half of the Git listing fails", async () => {
    const failedList = spyOn(git, "getGitFileListAsync").mockResolvedValue({ files: [], failed: true, trackedFailed: false, statusFailed: true });
    try {
      const root = await createChangedRepository();
      const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});

      await waitFor(() => browser.render(100).join("\n").includes("unchanged.ts"));
      expect(browser.render(100).join("\n")).toContain("changed.ts");
    } finally {
      failedList.mockRestore();
    }
  });

  it("keeps a restored empty directory after Git replaces the provisional tree", async () => {
    const root = await createChangedRepository();
    const emptyDirectory = join(root, "empty");
    await mkdir(emptyDirectory);
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, undefined, emptyDirectory);

    await waitFor(() => browser.getBrowsePosition().directoryPath === emptyDirectory);
    expect(browser.getRestorePath()).toBe("empty");
  });

  it("derives browse-position settings from omp's configured agent directory", () => {
    expect(getRestoreBrowsePositionSettingsPath("/custom/omp-agent")).toBe("/custom/omp-agent/files-overlay.json");
    expect(getRestoreBrowsePositionSettingsPath()).toBe(join(getAgentDir(), "files-overlay.json"));
  });

  it("reads browse-position restoration only from the explicit global opt-in", async () => {
    const settingsDirectory = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-settings-"));
    directories.push(settingsDirectory);
    const settings = join(settingsDirectory, "files-overlay.json");
    await writeFile(settings, JSON.stringify({ piFilesWidgetOverlay: { restoreBrowsePosition: true } }));
    expect(readRestoreBrowsePositionSetting(settings)).toBe(true);
    await writeFile(settings, JSON.stringify({ piFilesWidgetOverlay: { restoreBrowsePosition: "true" } }));
    expect(readRestoreBrowsePositionSetting(settings)).toBe(false);
    await writeFile(settings, "not JSON");
    expect(readRestoreBrowsePositionSetting(settings)).toBe(false);
  });

  it("parses quoted command-line multi-root paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-root-"));
    const sibling = await mkdtemp(join(tmpdir(), "pi-files widget overlay root-"));
    directories.push(root, sibling);

    expect(parseReadfilesPaths(`./src "${sibling}" ./test`)).toEqual(["./src", sibling, "./test"]);
    // `pinned` is not on the declared anchor type.
    expect(createRootAnchors([root, sibling], [sibling])).toEqual<unknown>([
      { id: root, path: root, label: basename(root) },
      { id: sibling, path: sibling, label: basename(sibling), pinned: true },
    ]);
  });

  it("resolves one file and an optional source line without confusing directory roots", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-target-"));
    directories.push(root);
    await mkdir(join(root, "nested directory"));
    const file = join(root, "nested directory", "example.ts");
    const literalColon = join(root, "literal:12");
    const literalRange = join(root, "literal:2-3");
    await writeFile(file, "one\ntwo\nthree\n");
    await writeFile(literalColon, "literal\n");
    await writeFile(literalRange, "literal range\n");
    expect(resolveReadfilesTarget("nested directory/example.ts", root)).toEqual({ path: join(root, "nested directory"), selectedFilePath: file });
    expect(resolveReadfilesTarget("nested directory/example.ts:3", root)).toEqual({ path: join(root, "nested directory"), selectedFilePath: file, line: 3 });
    expect(resolveReadfilesTarget("nested directory/example.ts:2-3", root)).toEqual({ path: join(root, "nested directory"), selectedFilePath: file, line: 2, endLine: 3 });
    expect(resolveReadfilesTarget(`${file}:2-999`, root)).toEqual({ path: join(root, "nested directory"), selectedFilePath: file, line: 2, endLine: 999 });
    expect(resolveReadfilesTarget(`${file}:999`, root)).toEqual({ path: join(root, "nested directory"), selectedFilePath: file, line: 999 });
    expect(resolveReadfilesTarget("literal:12", root)).toEqual({ path: root, selectedFilePath: literalColon });
    expect(resolveReadfilesTarget("literal:2-3", root)).toEqual({ path: root, selectedFilePath: literalRange });
    expect(resolveReadfilesTarget("nested directory", root)).toEqual({ path: join(root, "nested directory") });
    expect(parseReadfilesPaths('"nested directory/example.ts:2"')).toEqual(["nested directory/example.ts:2"]);
    expect(resolveReadfilesTarget("nested directory/example.ts:0", root).error).toContain("Invalid line number");
    expect(resolveReadfilesTarget("nested directory/example.ts:0-3", root).error).toContain("Invalid line number");
    expect(resolveReadfilesTarget("nested directory/example.ts:3-2", root).error).toContain("Invalid line range");
    expect(resolveReadfilesTarget("missing.ts", root).error).toContain("not an accessible file or directory");
    expect(resolveReadfilesTarget("missing.ts:2-3", root).error).toContain("not an accessible file or directory");
    const child = join(root, "nested directory");
    expect(resolveReadfilesTarget(`${child}/../nested directory/example.ts:3`, root)).toEqual({ path: child, selectedFilePath: file, line: 3 });
    expect(resolveReadfilesTarget(`${child}/../nested directory/example.ts:2-3`, root)).toEqual({ path: child, selectedFilePath: file, line: 2, endLine: 3 });
  });

  it("routes a single quoted file command directly to its viewer and rejects multiple file arguments", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-command-"));
    directories.push(root);
    await mkdir(join(root, "nested"));
    const file = join(root, "file with spaces.ts");
    await writeFile(file, `${Array.from({ length: 45 }, (_, index) => `line ${index + 1}`).join("\n")}\n`);
    type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
    type OverlayUi = { requestRender: () => void; size: () => { columns: number; rows: number } };
    type OverlayView = { render: (width: number) => string[]; handleInput: (key: string) => void; dispose: () => void };
    const handlers = new Map<string, CommandHandler>();
    editorExtension({ registerCommand: (name: string, command: { handler: CommandHandler }) => {
      handlers.set(name, command.handler);
    }, on: () => {} } as unknown as ExtensionAPI);
    expect([...handlers.keys()]).toEqual(["files", "readfiles"]);
    expect(handlers.get("files")).toBe(handlers.get("readfiles")!);
    const handler = handlers.get("readfiles");
    const notices: string[] = [];
    const custom = vi.fn(async (factory: (ui: OverlayUi, theme: Theme, kb: unknown, done: () => void) => OverlayView, options: unknown) => {
      expect(options).toEqual({ overlay: true, fullscreen: true });
      let done!: () => void;
      let closes = 0;
      const finished = new Promise<void>(resolve => { done = () => { closes += 1; resolve(); }; });
      const component = factory({ requestRender: () => {}, size: () => ({ columns: 120, rows: 40 }) }, theme, {}, done);
      expect(Object.keys(component).sort()).toEqual(["dispose", "handleInput", "render"]);
      await waitFor(() => component.render(120).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").includes("line 37"));
      expect(component.render(120).join("\n")).toContain("file with spaces.ts");
      expect(component.render(120)).toHaveLength(40);
      if (custom.mock.calls.length === 2) {
        expect(component.render(120).join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")).toContain("line 40");
      }
      component.handleInput("q");
      expect(closes).toBe(0);
      await waitFor(() => component.render(120).join("\n").includes("file with spaces.ts"));
      component.handleInput("q");
      expect(closes).toBe(1);
      await finished;
    });
    const ctx = { cwd: root, isIdle: () => true, ui: { notify: (message: string) => notices.push(message), custom } } as unknown as ExtensionCommandContext;
    await handler?.('"file with spaces.ts:37"', ctx);
    expect(custom).toHaveBeenCalledTimes(1);
    await handler?.(`"${root}/nested/../file with spaces.ts:37-40"`, ctx);
    expect(custom).toHaveBeenCalledTimes(2);
    await handler?.('"file with spaces.ts" "file with spaces.ts"', ctx);
    expect(notices).toContain("Multiple paths must all be directories; open a file by itself");
    expect(custom).toHaveBeenCalledTimes(2);
    await handler?.("missing.ts", ctx);
    expect(notices.some(message => message.includes("missing.ts") && message.includes("not an accessible file or directory"))).toBe(true);
    expect(custom).toHaveBeenCalledTimes(2);
  });

  it("reads and writes pinned roots without discarding settings", async () => {
    const settingsDirectory = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-settings-"));
    directories.push(settingsDirectory);
    const settings = join(settingsDirectory, "files-overlay.json");
    await writeFile(settings, JSON.stringify({ theme: "dark", piFilesWidgetOverlay: { restoreBrowsePosition: true, pinnedRoots: ["./src", "./src"] } }));
    expect(readPinnedRoots("/workspace", settings)).toEqual(["/workspace/src"]);
    writePinnedRoots(["/workspace/docs", "/workspace/docs"], settings);
    expect(JSON.parse(await readFile(settings, "utf-8"))).toEqual({ theme: "dark", piFilesWidgetOverlay: { restoreBrowsePosition: true, pinnedRoots: ["/workspace/docs"] } });

    await writeFile(settings, "{ malformed");
    expect(() => writePinnedRoots(["/workspace/other"], settings)).toThrow();
    expect(await readFile(settings, "utf-8")).toBe("{ malformed");

    const missing = join(settingsDirectory, "missing.json");
    writePinnedRoots(["/workspace/new"], missing);
    expect(JSON.parse(await readFile(missing, "utf-8"))).toEqual({ piFilesWidgetOverlay: { pinnedRoots: ["/workspace/new"] } });
  });
  it("restores the first root for default and multi-root commands only", () => {
    expect(shouldRestoreBrowsePosition(true, false, false)).toBe(true);
    expect(shouldRestoreBrowsePosition(true, true, true)).toBe(true);
    expect(shouldRestoreBrowsePosition(true, true, false)).toBe(false);
    expect(shouldRestoreBrowsePosition(false, true, true)).toBe(false);
    expect(hasMultipleDistinctCommandRoots(["/workspace/src", "/workspace/src/"])).toBe(false);
    expect(hasMultipleDistinctCommandRoots(["/workspace/src", "/workspace/test"])).toBe(true);
  });

  it("keys independent single-root positions by normalized command root", () => {
    const positions = new Map<string, string>();
    positions.set(getCommandRootKey("."), "default");
    positions.set(getCommandRootKey(".."), "parent");
    expect(positions.get(getCommandRootKey("./"))).toBe("default");
    expect(positions.get(getCommandRootKey("../"))).toBe("parent");
    expect(shouldCaptureBrowsePosition(true, false)).toBe(true);
    expect(shouldCaptureBrowsePosition(true, true)).toBe(false);
  });

  it("switches roots directly with Tab and Shift-Tab", async () => {
    const first = await createChangedRepository();
    const second = await createChangedRepository();
    const browser = createFileBrowser(first, new Set(), theme, () => {}, () => {}, () => {}, first, undefined, undefined, [
      { id: first, path: first, label: "First" },
      { id: second, path: second, label: "Second" },
    ]);
    await waitForScanComplete(browser);
    const renderedHeight = browser.render(160).length;
    const activityPresenter = createOverlayActivityPresenter(() => {});
    browser.handleInput("\t");
    expect(activityPresenter.present(browser.getActivityLabel(), browser.getBrowsePosition().rootPath)).toBe("");
    expect(browser.render(160)).toHaveLength(renderedHeight);
    activityPresenter.dispose();
    await waitFor(() => browser.getBrowsePosition().rootPath === second);
    expect(browser.getRootAnchor()).toEqual({ label: "Second", index: 2, count: 2 });
    browser.handleInput("\u001b[Z");
    await waitFor(() => browser.getBrowsePosition().rootPath === first);
  });

  it("keeps preview blank while a non-Git root scan is pending", async () => {
    const first = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-first-"));
    const second = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-second-"));
    directories.push(first, second);
    const nested = join(second, "nested");
    await mkdir(nested);
    const browser = createFileBrowser(first, new Set(), theme, () => {}, () => {}, () => {}, first, undefined, undefined, [
      { id: first, path: first, label: "First" },
      { id: second, path: second, label: "Second" },
    ], {
      readDirectory: path => path === nested ? new Promise<never>(() => {}) : readdir(path, { withFileTypes: true }),
    });
    await waitForScanComplete(browser);

    browser.handleInput("\t");
    expect(browser.render(160).join("\n")).not.toContain("Preview unavailable");
    await waitFor(() => browser.render(160).join("\n").includes("nested"));
    browser.handleInput("j");
    expect(browser.render(160).join("\n")).not.toContain("Directory selected");
    browser.handleInput("q");
  });


  it("keeps the active anchor after unpinning it", async () => {
    const first = await createChangedRepository();
    const second = await createChangedRepository();
    let toggledPath: string | undefined;
    const browser = createFileBrowser(first, new Set(), theme, () => {}, () => {}, () => {}, first, undefined, undefined, [
      { id: first, path: first, label: "First", pinned: true },
      { id: second, path: second, label: "Second" },
    ], { togglePinnedRoot: async path => { toggledPath = path; return { anchors: [{ id: second, path: second, label: "Second" }], message: "Unpinned" }; } });
    await waitForScanComplete(browser);
    browser.handleInput("j");
    browser.handleInput("j");
    browser.handleInput("j");
    browser.handleInput("*");
    await waitFor(() => toggledPath !== undefined && browser.getRootAnchor()?.label === "First");
    expect(toggledPath).toBe(first);
    expect(browser.getRootAnchor()).toEqual({ label: "First", index: 2, count: 2 });
    expect(browser.getActivityLabel()).toBe("Unpinned");
    expect(browser.render(100).join("\n")).not.toContain("Unpinned");
    browser.handleInput("\t");
    await waitFor(() => browser.getBrowsePosition().rootPath === second);
    expect(browser.getRootAnchor()).toBeNull();
  });

  it("discards a superseded pin update", async () => {
    const first = await createChangedRepository();
    const second = await createChangedRepository();
    const pending: Array<{ resolve: (value: { anchors: Array<{ id: string; path: string; label: string }>; message: string }) => void; reject: (error: Error) => void }> = [];
    const browser = createFileBrowser(first, new Set(), theme, () => {}, () => {}, () => {}, first, undefined, undefined, [{ id: first, path: first, label: "First" }], {
      togglePinnedRoot: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    });
    await waitForScanComplete(browser);
    browser.handleInput("*");
    browser.handleInput("*");
    await waitFor(() => pending.length === 2);
    pending[1].resolve({ anchors: [{ id: second, path: second, label: "Second" }], message: "Newest" });
    await waitFor(() => browser.getActivityLabel() === "Newest");
    pending[0].reject(new Error("old failure"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(browser.getActivityLabel()).toBe("Newest");
    expect(browser.getRootAnchor()).toEqual({ label: "First", index: 2, count: 2 });
  });

  it("discards a superseded successful pin update", async () => {
    const first = await createChangedRepository();
    const second = await createChangedRepository();
    const pending: Array<(value: { anchors: Array<{ id: string; path: string; label: string }>; message: string }) => void> = [];
    const browser = createFileBrowser(first, new Set(), theme, () => {}, () => {}, () => {}, first, undefined, undefined, [{ id: first, path: first, label: "First" }], { togglePinnedRoot: () => new Promise(resolve => pending.push(resolve)) });
    await waitForScanComplete(browser);
    browser.handleInput("*");
    browser.handleInput("*");
    await waitFor(() => pending.length === 2);
    pending[1]({ anchors: [{ id: second, path: second, label: "Second" }], message: "Newest" });
    await waitFor(() => browser.getActivityLabel() === "Newest");
    pending[0]({ anchors: [{ id: first, path: first, label: "First" }], message: "Old" });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(browser.getActivityLabel()).toBe("Newest");
    expect(browser.getRootAnchor()).toEqual({ label: "First", index: 2, count: 2 });
  });

  it("returns from a restored multi-root location to the first anchor with dot", async () => {
    const parent = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-restored-root-"));
    const first = join(parent, "first");
    const second = parent;
    directories.push(parent);
    await mkdir(first);
    const browser = createFileBrowser(parent, new Set(), theme, () => {}, () => {}, () => {}, first, undefined, undefined, [
      { id: first, path: first, label: "First" },
      { id: second, path: second, label: "Second" },
    ]);
    await waitFor(() => browser.getBrowsePosition().rootPath === parent);
    expect(browser.getRootAnchor()).toEqual({ label: "First", index: 1, count: 2 });
    browser.handleInput(".");
    await waitFor(() => browser.getBrowsePosition().rootPath === first);
  });
  it("sanitizes restore labels and reserves header room for scanning", () => {
    expect(sanitizeRestorePathLabel("safe\u001b[31mname")).toBe("safe�[31mname");
    expect(getOverlayPathWidths(40, 10, "scanning...", true)).toEqual({ availableWidth: 17, rootWidth: 8 });
    expect(getOverlayPathWidths(40, 10, " Path copied", false).availableWidth).toBeLessThan(getOverlayPathWidths(40, 10, "", false).availableWidth);
  });
  it("sanitizes control characters in filesystem labels without changing the opened path", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(root);
    const unsafeName = "unsafe\u001b[31m\nname.ts";
    await writeFile(join(root, unsafeName), "export const safe = true;\n");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});

    await waitFor(() => browser.render(60).join("\n").includes("unsafe�[31m�name.ts"));
    const rendered = browser.render(60);
    const label = rendered.find(line => line.includes("unsafe")) ?? "";
    expect(label).not.toContain("\u001b");
    expect(label).not.toContain("\n");

    browser.handleInput("\r");
    expect(browser.render(60).join("\n")).toContain("export const safe = true;");
  });
  it("sanitizes scan errors that include a directory name", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(root);
    const unsafeName = "blocked\u001b[31m-directory";
    const blocked = join(root, unsafeName);
    await mkdir(blocked);
    const failedReads = failDirectoryReads(path => path.includes("blocked"));
    try {
      const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
      await waitFor(() => browser.render(100).join("\n").includes("blocked�[31m-directory"));
      browser.handleInput("\r");
      await waitFor(() => browser.render(100).join("\n").includes("Unable to scan"));
      expect(browser.render(100).join("\n")).not.toContain("\u001b[31m");
    } finally {
      failedReads.mockRestore();
    }
  });

  it("keeps the provisional tree and applies status when tracked Git listing fails", async () => {
    const failedList = spyOn(git, "getGitFileListAsync").mockResolvedValue({ files: [], failed: true, trackedFailed: true, statusFailed: false });
    try {
      const root = await createChangedRepository();
      const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});

      await waitFor(() => {
        const rendered = browser.render(100).join("\n");
        return rendered.includes("unchanged.ts") && rendered.includes("changed.ts");
      });
      await waitForScanComplete(browser);
      browser.handleInput("C");
      await waitFor(() => {
        const rendered = browser.render(100).join("\n");
        return rendered.includes("changed.ts") && rendered.includes(" M");
      });
      const rendered = browser.render(100).join("\n");
      expect(rendered).toContain("changed.ts");
      expect(rendered).toContain(" M");
      browser.handleInput("p");
      await waitFor(() => browser.render(200).join("\n").includes("tracked file list unavailable"));
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 3_001);
      browser.render(100);
      await waitFor(() => browser.render(200).join("\n").includes("tracked file list unavailable"));
      clock.mockRestore();
    } finally {
      failedList.mockRestore();
    }
  });

  it("restores a nested position without changing the dot root", async () => {
    const root = await createChangedRepository();
    const directory = join(root, "src", "nested");
    const selectedFile = join(directory, "changed.ts");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, selectedFile, directory);

    await waitForScanComplete(browser);

    expect(browser.getBrowsePosition()).toEqual({ rootPath: root, directoryPath: directory, selectedFilePath: selectedFile });
    expect(browser.getRestorePath()).toBe("src/nested");
    browser.handleInput(".");
    expect(browser.getBrowsePosition().rootPath).toBe(root);
    expect(browser.getRestorePath()).toBeNull();
  });
  it("falls back safely when a recorded browse position becomes invalid", async () => {
    const root = await createChangedRepository();
    const fallback = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-fallback-"));
    directories.push(fallback);
    const directory = join(root, "restored");
    const selectedFile = join(directory, "selected.ts");
    await mkdir(directory);
    await writeFile(selectedFile, "export const selected = true;\n");
    const position = { rootPath: root, directoryPath: directory, selectedFilePath: selectedFile };

    expect(resolveRestoredPosition(fallback, position)).toEqual({ rootPath: root, directoryPath: directory, selectedFilePath: selectedFile, restored: true });
    await rm(selectedFile);
    expect(resolveRestoredPosition(fallback, position)).toEqual({ rootPath: root, directoryPath: directory, restored: true });
    await rm(directory, { recursive: true });
    const invalidRestore = resolveRestoredPosition(fallback, position);
    expect(invalidRestore).toEqual({ rootPath: fallback, directoryPath: fallback, restored: false });
    const browser = createFileBrowser(
      invalidRestore.rootPath,
      new Set(),
      theme,
      () => {},
      () => {},
      () => {},
      fallback,
      invalidRestore.restored ? invalidRestore.selectedFilePath : undefined,
      invalidRestore.restored ? invalidRestore.directoryPath : undefined
    );
    expect(browser.getRestorePath()).toBeNull();
  });

  it("shows a confirmed browser search and clears it before closing on Escape", async () => {
    const root = await createChangedRepository();
    let closes = 0;
    const browser = createFileBrowser(root, new Set(), theme, () => { closes += 1; }, () => {}, () => {});

    browser.handleInput("/");
    browser.handleInput("changed");
    browser.handleInput("\r");

    expect(browser.render(100).join("\n")).toContain("/changed  (Esc clears)");

    browser.handleInput("\u001b");
    expect(closes).toBe(0);
    expect(browser.render(100).join("\n")).not.toContain("/changed");

    browser.handleInput("\u001b");
    expect(closes).toBe(1);
  });

  it("shows the active browser search query", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});

    browser.handleInput("/");
    browser.handleInput("changed");

    const rendered = browser.render(100).join("\n");
    expect(rendered).toContain("/changed");
    expect(rendered).toContain(`${CURSOR_MARKER}█`);

    browser.handleInput("/");
    const cleared = browser.render(100).join("\n");
    expect(cleared).not.toContain("/changed");
    expect(cleared).toContain(`/${CURSOR_MARKER}█`);
  });
  it("preserves word wrap when opening a previewed file", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(root);
    await writeFile(join(root, "long.ts"), `export const value = "${"wrapped ".repeat(30)}";\n`);
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);

    browser.handleInput("j");
    browser.render(100);
    browser.handleInput("w");
    expect(browser.render(100).join("\n")).toContain("[WRAP]");

    browser.handleInput("\r");
    expect(browser.render(100).join("\n")).toContain("[WRAP]");

    browser.handleInput("w");
    expect(browser.render(100).join("\n")).toContain("[NO WRAP]");
    browser.handleInput("\u001b");
    expect(browser.render(100).join("\n")).toContain("[NO WRAP]");
  });

  it("shows a read-only preview on wide terminals and falls back on narrow terminals", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    const wide = browser.render(100);
    expect(wide.join("\n")).toContain("Directory selected - expand it in the file tree instead of opening it.");
    expect(wide.some(line => line.includes("│"))).toBe(true);
    expect(wide.at(-1)).toContain("j/k/↑/↓: move");
    expect(wide.at(-1)).toContain("?: help");
    expect(wide.at(-1)).not.toContain("*: pin");
    expect(wide.at(-1)).not.toContain("│");
    browser.handleInput("?");
    const fullHelpLines = browser.render(100).slice(-3);
    const fullHelp = fullHelpLines.join("\n");
    expect(fullHelp).toContain("j/k/↑/↓: move");
    expect(fullHelp).toContain("Enter: open");
    expect(fullHelp).toContain("h/l←→: folder");
    expect(fullHelp).toContain("c: changed only");
    expect(fullHelp).toContain("C: expand changes");
    expect(fullHelpLines[1]).toContain("p: preview  u: parent");
    expect(fullHelpLines[2]).toContain(".: root  *: pin");
    expect(fullHelpLines.every(line => visibleWidth(line) <= 79)).toBe(true);
    expect(fullHelp).toContain("*: pin");
    expect(fullHelp).toContain("?: hide");
    expect(fullHelp).toContain("q/Esc: close");
    const narrowHelp = browser.render(24).slice(-3);
    expect(narrowHelp).toHaveLength(3);
    expect(narrowHelp.every(line => visibleWidth(line) <= 24)).toBe(true);
    browser.handleInput("?");
    expect(browser.render(100).at(-1)).toContain("?: help");

    browser.handleInput("p");
    expect(browser.render(100).some(line => line.includes("│"))).toBe(false);
    const beforePaging = browser.render(100).find(line => /\d+\/\d+ \(\d+%\)/.test(line));
    browser.handleInput("\u001b[6~");
    expect(browser.render(100).find(line => /\d+\/\d+ \(\d+%\)/.test(line))).not.toBe(beforePaging);
    browser.handleInput("p");
    expect(browser.render(100).some(line => line.includes("│"))).toBe(true);

    expect(browser.render(79).some(line => line.includes("│"))).toBe(false);
    browser.handleInput("p");
    expect(browser.render(79).some(line => line.includes("│"))).toBe(false);
  });

  it("fills the terminal below the overlay title with and without full help", async () => {
    setTerminalSizeSource(() => ({ columns: 100, rows: 40 }));
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    expect(browser.render(100)).toHaveLength(39);
    expect(browser.render(60)).toHaveLength(39);
    browser.handleInput("?");
    expect(browser.render(100)).toHaveLength(39);
    browser.handleInput("/");
    expect(browser.render(100)).toHaveLength(39);

    setTerminalSizeSource(() => ({ columns: 100, rows: 50 }));
    expect(browser.render(100)).toHaveLength(49);
  });
  it("shows hidden project files while keeping .git internal", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    const rendered = browser.render(100).join("\n");

    expect(rendered).toContain(".pi");
    expect(rendered).not.toContain(".git");
    const status = getGitStatus(root);
    expect(status.get(".pi")).toBe("??");
    expect(status.has(".pi/")).toBe(false);
  });

  it("preserves special paths and rename destinations in Git metadata", async () => {
    const root = await createChangedRepository();
    const oldPath = join(root, "src", "old $(unsafe).ts");
    await writeFile(oldPath, "export const renamed = true;\n");
    await execFile("git", ["add", "--", "src/old $(unsafe).ts"], { cwd: root });
    await execFile("git", ["commit", "-m", "add special path"], { cwd: root });
    await execFile("git", ["mv", "--", "src/old $(unsafe).ts", "src/new name [renamed].ts"], { cwd: root });

    expect(getGitStatus(root).get("src/new name [renamed].ts")).toBe("R");
    expect(getGitFileList(root)).toContain("src/new name [renamed].ts");
    expect(getGitDiffStats(root).get("src/new name [renamed].ts")).toEqual({ additions: 0, deletions: 0 });

    const [statusResult, diffStatsResult] = await Promise.all([getGitStatusAsync(root), getGitDiffStatsAsync(root)]);
    expect(statusResult.status.get("src/new name [renamed].ts")).toBe("R");
    expect(diffStatsResult.stats.get("src/new name [renamed].ts")).toEqual({ additions: 0, deletions: 0 });
  });

  it("does not double-count staged diff statistics", async () => {
    const root = await createChangedRepository();
    await execFile("git", ["add", "--", "src/nested/changed.ts"], { cwd: root });
    await writeFile(join(root, "src", "nested", "changed.ts"), "export const value = 3;\n");
    expect(getGitDiffStats(root).get("src/nested/changed.ts")).toEqual({ additions: 1, deletions: 1 });
    const result = await getGitDiffStatsAsync(root);
    expect(result.stats.get("src/nested/changed.ts")).toEqual({ additions: 1, deletions: 1 });
  });

  it("loads Git metadata asynchronously", async () => {
    const root = await createChangedRepository();
    await mkdir(join(root, "untracked", "deep"), { recursive: true });
    await writeFile(join(root, "untracked", "deep", "file.ts"), "export const untracked = true;\n");
    const [statusResult, diffStatsResult, branch, fileListResult] = await Promise.all([
      getGitStatusAsync(root, { includeUntracked: true }),
      getGitDiffStatsAsync(root),
      getGitBranchAsync(root),
      getGitFileListAsync(root),
    ]);

    expect(statusResult).toMatchObject({ failed: false });
    expect(statusResult.status.get("src/nested/changed.ts")).toBe("M");
    expect(statusResult.status.get("untracked/deep/file.ts")).toBe("??");
    expect(diffStatsResult).toMatchObject({ failed: false });
    expect(diffStatsResult.stats.get("src/nested/changed.ts")).toEqual({ additions: 1, deletions: 1 });
    expect(branch).not.toBe("");
    expect(fileListResult).toMatchObject({ failed: false });
    expect(fileListResult.files).toContain("untracked/deep/file.ts");
  });

  it("keeps Git metadata paths relative to a repository subdirectory", async () => {
    const root = await createChangedRepository();
    const subdirectory = join(root, "src");

    expect(getGitFileList(subdirectory)).toContain("nested/changed.ts");
    expect(getGitStatus(subdirectory).get("nested/changed.ts")).toBe("M");
    expect(getGitDiffStats(subdirectory).get("nested/changed.ts")).toEqual({ additions: 1, deletions: 1 });
  });

  it("scans only the restored nested path after entering safe mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-safe-"));
    directories.push(root);
    const directory = join(root, "..restored", "nested");
    const selectedFile = join(directory, "selected.ts");
    await mkdir(directory, { recursive: true });
    await writeFile(selectedFile, "export const selected = true;\n");
    await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(join(root, `entry-${index}.ts`), "\n")));
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, selectedFile, directory);

    await waitFor(() => browser.getBrowsePosition().selectedFilePath === selectedFile);

    expect(browser.render(100).join("\n")).toContain("selected.ts");
    expect(browser.getRestorePath()).toContain("restored");
  });

  it("falls back to a restored safe-mode directory when its selected file is gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-safe-"));
    directories.push(root);
    const directory = join(root, "..restored", "nested");
    const selectedFile = join(directory, "gone.ts");
    await mkdir(directory, { recursive: true });
    await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(join(root, `entry-${index}.ts`), "\n")));
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, selectedFile, directory);

    await waitFor(() => browser.getBrowsePosition().directoryPath === directory);
    expect(browser.getBrowsePosition().selectedFilePath).toBeNull();
  });

  it("abandons a missing restored safe-mode directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-safe-"));
    directories.push(root);
    await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(join(root, `entry-${index}.ts`), "\n")));
    const missingDirectory = join(root, "missing", "nested");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, join(missingDirectory, "gone.ts"), missingDirectory);

    await waitForScanComplete(browser);
    expect(browser.getBrowsePosition().directoryPath).toBe(root);
  });

  it("abandons a safe-mode restore when a saved directory becomes a file", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-safe-"));
    directories.push(root);
    await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(join(root, `entry-${index}.ts`), "\n")));
    const replacedDirectory = join(root, "replaced");
    await writeFile(replacedDirectory, "not a directory\n");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {}, root, join(replacedDirectory, "gone.ts"), replacedDirectory);

    await waitForScanComplete(browser);
    expect(browser.getBrowsePosition().directoryPath).toBe(root);
  });

  it("discards scans queued for a previous root", async () => {
    const parent = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(parent);
    const oldRoot = join(parent, "old");
    await mkdir(oldRoot);
    await writeFile(join(oldRoot, "stale.ts"), "export const stale = true;\n");
    await writeFile(join(parent, "fresh.ts"), "export const fresh = true;\n");
    const browser = createFileBrowser(oldRoot, new Set(), theme, () => {}, () => {}, () => {});

    browser.handleInput("u");
    await rm(oldRoot, { recursive: true, force: true });
    await waitForScanComplete(browser);

    const rendered = browser.render(100).join("\n");
    expect(rendered).toContain("fresh.ts");
    expect(rendered).not.toContain("stale.ts");
  });

  it("terminates ancestor symlink cycles", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-"));
    directories.push(root);
    await symlink(".", join(root, "loop"), "dir");
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});

    await waitForScanComplete(browser);
    expect(browser.render(100).join("\n")).toContain("loop");
    browser.handleInput("l");
    await waitForScanComplete(browser);
    expect(browser.render(100).join("\n")).toContain("loop");
  });

  it("enters first children with right input and collapses parents with left input", async () => {
    const root = await createNestedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    browser.handleInput("l");
    browser.handleInput("l");
    browser.handleInput("h");
    expect(browser.render(100).join("\n")).not.toContain("leaf.ts");

    browser.handleInput("h");
    expect(browser.render(100).join("\n")).not.toContain("nested");
  });

  it("keeps only the latest asynchronous Git re-root result", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(join(root, "src", "nested"), new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);

    browser.handleInput("u");
    browser.handleInput("u");
    expect(browser.render(100).join("\n")).toContain("(loading...)");
    await waitForScanComplete(browser);

    const rendered = browser.render(100).join("\n");
    expect(browser.getRootPath()).toBe(root);
    expect(rendered).toContain("deep");
    expect(rendered).toContain("changed.ts");
  });
  it("isolates @ search failures and clears them after success or cancellation", async () => {
    const searches: Array<{ resolve: (files: string[]) => void; reject: (error: unknown) => void }> = [];
    const search = spyOn(host, "findFilesContaining").mockImplementation(() => {
      const { promise, resolve, reject } = Promise.withResolvers<string[]>();
      searches.push({ resolve, reject });
      return promise;
    });
    try {
      const root = await createChangedRepository();
      const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
      await waitFor(() => browser.render(80).join("\n").includes("changed.ts"));

      vi.useFakeTimers();
      browser.handleInput("@");
      browser.handleInput("f");
      await advanceTimersByTimeAsync(150);
      searches[0]!.reject("failed\u001b[31m");
      await runAllTimersAsync();
      browser.handleInput("\r");
      expect(browser.render(70).join("\n")).toContain("Content search: failed�[31m");

      browser.handleInput("@");
      browser.handleInput("s");
      await advanceTimersByTimeAsync(150);
      searches[1]!.resolve([join(root, "changed.ts")]);
      await runAllTimersAsync();
      browser.handleInput("\r");
      expect(browser.render(70).join("\n")).not.toContain("Content search:");

      browser.handleInput("@");
      browser.handleInput("c");
      await advanceTimersByTimeAsync(150);
      searches[2]!.reject(new Error("cancelled"));
      await Promise.resolve();
      await runAllTimersAsync();
      browser.handleInput("\u001b");
      expect(browser.render(70).join("\n")).not.toContain("Content search:");
    } finally {
      vi.useRealTimers();
      search.mockRestore();
    }
  });

  it("preserves scan errors beside @ failures and clears only the search error on re-root", async () => {
    let rejectSearch: ((error: Error) => void) | undefined;
    const failedReads = failDirectoryReads(path => path.endsWith("/blocked"));
    const search = spyOn(host, "findFilesContaining").mockImplementation(() => {
      const { promise, reject } = Promise.withResolvers<string[]>();
      rejectSearch = reject;
      return promise;
    });
    try {
      const parent = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-errors-"));
      directories.push(parent);
      const root = join(parent, "root");
      await mkdir(join(root, "blocked"), { recursive: true });
      const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
      await waitFor(() => browser.render(100).join("\n").includes("blocked"));
      browser.handleInput("j");
      browser.handleInput("\r");
      await waitFor(() => browser.render(100).join("\n").includes("Unable to scan blocked"));
      expect(browser.getActivityLabel()).toContain("⚠ Unable to scan blocked");

      vi.useFakeTimers();
      browser.handleInput("@");
      browser.handleInput("x");
      await advanceTimersByTimeAsync(150);
      rejectSearch!(new Error("grep failed"));
      await runAllTimersAsync();
      browser.handleInput("\r");
      const withBothErrors = browser.render(70).join("\n");
      expect(withBothErrors).toContain("Unable to scan blocked");
      expect(withBothErrors).toContain("Content search: grep failed");

      browser.handleInput("u");
      expect(browser.getRootPath()).toBe(parent);
      expect(browser.render(70).join("\n")).not.toContain("Content search:");
    } finally {
      vi.useRealTimers();
      failedReads.mockRestore();
      search.mockRestore();
    }
  });

  it("discards stale @ content searches after query, root, and overlay changes", async () => {
    const searches: Array<{ root: string; pattern: string; resolve: (files: string[]) => void; reject: (error: Error) => void }> = [];
    const search = spyOn(host, "findFilesContaining").mockImplementation((root, pattern) => {
      const { promise, resolve, reject } = Promise.withResolvers<string[]>();
      searches.push({ root, pattern, resolve, reject });
      return promise;
    });
    try {
      const parent = await mkdtemp(join(tmpdir(), "pi-files-widget-overlay-search-"));
      directories.push(parent);
      const oldRoot = join(parent, "old");
      await mkdir(oldRoot);
      await Promise.all([
        writeFile(join(oldRoot, "old.ts"), "old\n"),
        writeFile(join(oldRoot, "fresh.ts"), "fresh\n"),
        writeFile(join(parent, "parent.ts"), "parent\n"),
      ]);
      const browser = createFileBrowser(oldRoot, new Set(), theme, () => {}, () => {}, () => {});
      await waitFor(() => browser.render(60).join("\n").includes("fresh.ts"));

      vi.useFakeTimers();
      browser.handleInput("@");
      browser.handleInput("o");
      await advanceTimersByTimeAsync(150);
      expect(searches).toHaveLength(1);
      browser.handleInput("l");
      await advanceTimersByTimeAsync(150);
      expect(searches).toHaveLength(2);
      searches[0]!.resolve([join(oldRoot, "old.ts")]);
      await runAllTimersAsync();
      expect(browser.render(60).join("\n")).not.toContain("old.ts");
      searches[1]!.resolve([join(oldRoot, "fresh.ts")]);
      await runAllTimersAsync();
      expect(browser.render(60).join("\n")).toContain("fresh.ts");

      browser.handleInput("d");
      await advanceTimersByTimeAsync(150);
      expect(searches).toHaveLength(3);
      browser.handleInput("\r");
      browser.handleInput("u");
      searches[2]!.reject(new Error("stale\u001b[31m failure"));
      await runAllTimersAsync();
      expect(browser.getRootPath()).toBe(parent);
      expect(browser.render(60).join("\n")).not.toContain("old.ts");

      const closed = createFileBrowser(oldRoot, new Set(), theme, () => {}, () => {}, () => {});
      closed.handleInput("@");
      closed.handleInput("o");
      await advanceTimersByTimeAsync(150);
      const pending = searches.at(-1)!;
      closed.handleInput("\r");
      closed.handleInput("q");
      pending.resolve([join(oldRoot, "old.ts")]);
      await runAllTimersAsync();
      expect(closed.render(60).join("\n")).not.toContain("old.ts");
    } finally {
      vi.useRealTimers();
      search.mockRestore();
    }
  });

  it("filters files by content with @", async () => {
    await withMockedContentSearch({ "value = 2": ["src/nested/changed.ts"] }, async () => {
      const root = await createChangedRepository();
      const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
      await waitForScanComplete(browser);

      browser.handleInput("@");
      for (const character of "value = 2") browser.handleInput(character);
      browser.handleInput("\r");
      await waitFor(() => {
        const rendered = browser.render(100).join("\n");
        return rendered.includes("changed.ts") && !rendered.includes("unchanged.ts");
      });

      const rendered = browser.render(100).join("\n");
      expect(rendered).toContain("changed.ts");
      expect(rendered).not.toContain("unchanged.ts");
    });
  });

  it("keeps the selected content result when confirming search", async () => {
    await withMockedContentSearch({ true: ["src/nested/unchanged.ts", "unchanged.ts"] }, async () => {
      const root = await createChangedRepository();
      const selectedTheme = { ...theme, bg: (_color: string, text: string) => `[selected]${text}` } as unknown as Theme;
      const browser = createFileBrowser(root, new Set(), selectedTheme, () => {}, () => {}, () => {});
      await waitForScanComplete(browser);

      browser.handleInput("@");
      for (const character of "true") browser.handleInput(character);
      await waitFor(() => browser.render(100).filter(line => line.includes(".ts")).length >= 2);
      browser.handleInput("\u001b[B");
      const selectedBefore = browser.render(100).find(line => line.includes("[selected]"));
      browser.handleInput("\r");

      expect(browser.render(100).find(line => line.includes("[selected]"))).toBe(selectedBefore);
      expect(browser.render(100).join("\n")).toContain("@true  (Esc clears)");

      browser.handleInput("\u001b");
      expect(browser.render(100).join("\n")).not.toContain("@true  (Esc clears)");
    });
  });
  it("scopes changed navigation to confirmed filename and content search results", async () => {
    await withMockedContentSearch({ needle: ["match-one.ts", "match-two.ts"] }, async () => {
      const root = await createChangedRepository();
      const matchOne = join(root, "match-one.ts");
      const matchTwo = join(root, "match-two.ts");
      await writeFile(matchOne, "export const matchOne = 'needle';\n");
      await writeFile(matchTwo, "export const matchTwo = 'needle';\n");
      await execFile("git", ["add", "--", "match-one.ts", "match-two.ts"], { cwd: root });
      await execFile("git", ["commit", "-m", "add search navigation fixtures"], { cwd: root });
      await writeFile(matchOne, "export const matchOne = 'needle changed';\n");
      await writeFile(matchTwo, "export const matchTwo = 'needle changed';\n");
      const selectedTheme = { ...theme, bg: (_color: string, text: string) => `[selected]${text}` } as unknown as Theme;
      const browser = createFileBrowser(root, new Set(), selectedTheme, () => {}, () => {}, () => {});
      await waitForChangedFiles(browser, ["match-one.ts", "match-two.ts"]);

      browser.handleInput("/");
      browser.handleInput("match");
      browser.handleInput("\r");
      expect(browser.render(100).find(line => line.includes("[selected]"))).toContain("match-one.ts");
      browser.handleInput("[");
      expect(browser.render(100).find(line => line.includes("[selected]"))).toContain("match-two.ts");
      browser.handleInput("]");
      expect(browser.render(100).find(line => line.includes("[selected]"))).toContain("match-one.ts");

      browser.handleInput("\u001b");
      browser.handleInput("@");
      for (const character of "needle") browser.handleInput(character);
      await waitFor(() => {
        const rendered = browser.render(100).join("\n");
        return rendered.includes("match-one.ts") && rendered.includes("match-two.ts") && !rendered.includes("changed.ts");
      });
      browser.handleInput("\r");
      expect(browser.render(100).find(line => line.includes("[selected]"))).toContain("match-one.ts");
      browser.handleInput("[");
      expect(browser.render(100).find(line => line.includes("[selected]"))).toContain("match-two.ts");
      browser.handleInput("]");
      expect(browser.render(100).find(line => line.includes("[selected]"))).toContain("match-one.ts");
    });
  });

  it("leaves the tree unchanged when no retained search result has changes", async () => {
    const root = await createChangedRepository();
    const changedFile = await addChangedRootFile(root);
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForChangedFiles(browser, [changedFile]);
    const before = browser.render(79).join("\n");

    browser.handleInput("/");
    browser.handleInput("unchanged");
    browser.handleInput("\r");
    const retained = browser.render(79).join("\n");
    const position = browser.getBrowsePosition();
    browser.handleInput("[");
    expect(browser.render(79).join("\n")).toBe(retained);
    expect(browser.getBrowsePosition()).toEqual(position);
    browser.handleInput("]");
    expect(browser.render(79).join("\n")).toBe(retained);
    expect(browser.getBrowsePosition()).toEqual(position);
    browser.handleInput("\u001b");

    expect(browser.render(79).join("\n")).toBe(before);
  });

  it("applies c and C within retained search results", async () => {
    const root = await createChangedRepository();
    const changedFile = await addChangedRootFile(root);
    const cBrowser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    const expandedBrowser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await Promise.all([
      waitForChangedFiles(cBrowser, [changedFile]),
      waitForChangedFiles(expandedBrowser, [changedFile]),
    ]);

    cBrowser.handleInput("/");
    cBrowser.handleInput("unchanged");
    cBrowser.handleInput("\r");
    cBrowser.handleInput("c");
    expect(cBrowser.render(79).join("\n")).toContain("no files matching 'unchanged'");

    expandedBrowser.handleInput("/");
    expandedBrowser.handleInput("unchanged");
    expandedBrowser.handleInput("\r");
    expandedBrowser.handleInput("C");
    expect(expandedBrowser.render(79).join("\n")).toContain("no files matching 'unchanged'");
  });

  it("shares changed-only state between c and C", async () => {
    const root = await createChangedRepository();
    const browser = createFileBrowser(root, new Set(), theme, () => {}, () => {}, () => {});
    await waitForScanComplete(browser);
    browser.handleInput("c");
    expect(browser.render(100).join("\n")).not.toContain("unchanged.ts");

    browser.handleInput("C");
    expect(browser.render(100).join("\n")).toContain("changed.ts");

    browser.handleInput("c");
    expect(browser.render(100).join("\n")).not.toContain("unchanged.ts");

    browser.handleInput("c");
    expect(browser.render(100).join("\n")).toContain("unchanged.ts");

    browser.handleInput("c");
    browser.handleInput("C");
    browser.handleInput("C");
    expect(browser.render(100).join("\n")).toContain("unchanged.ts");
  });
});
