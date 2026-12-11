/**
 * Files overlay for omp
 *
 * Provides an in-terminal file browser and viewer.
 * Use /files (or /readfiles) to open the file browser, navigate with j/k, Enter to view.
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir, setTerminalSizeSource, truncateToWidth, visibleWidth } from "./host";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { POLL_INTERVAL_MS } from "./constants";
import { formatCommentMessage } from "./comment";
import { getObservedToolActivityPaths } from "./activity";
import { createOverlayActivityPresenter, type OverlayActivityPresenter } from "./overlay-activity";
import { sanitizeTerminalLabel } from "./utils";

/** The extension's own settings file: omp keeps its settings in `config.yml`, which extensions do not write. */
export function getRestoreBrowsePositionSettingsPath(agentDirectory = getAgentDir()): string {
  return join(agentDirectory, "files-overlay.json");
}

/** Read-only opt-in: malformed, absent, or non-boolean settings stay disabled. */
export function readRestoreBrowsePositionSetting(settingsPath = getRestoreBrowsePositionSettingsPath()): boolean {
  try {
    const settings: unknown = JSON.parse(readFileSync(settingsPath, "utf-8"));
    if (!settings || typeof settings !== "object") return false;
    const namespace = (settings as Record<string, unknown>).piFilesWidgetOverlay;
    return !!namespace && typeof namespace === "object" && (namespace as Record<string, unknown>).restoreBrowsePosition === true;
  } catch {
    return false;
  }
}

export function sanitizeRestorePathLabel(path: string): string {
  return sanitizeTerminalLabel(path);
}
export interface RootAnchorConfig {
  id: string;
  path: string;
  label: string;
}

/** Parse whitespace-separated paths, preserving single- and double-quoted paths. */
export function parseReadfilesPaths(args: string | undefined): string[] {
  if (!args?.trim()) return [];
  const paths: string[] = [];
  const expression = /(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  for (const match of args.matchAll(expression)) paths.push(match[1] ?? match[2] ?? match[3]);
  return paths;
}

export function createRootAnchors(paths: string[], pinnedPaths: string[] = []): RootAnchorConfig[] {
  const uniquePaths = [...new Set(paths.map(path => resolve(path)))];
  const pinned = new Set(pinnedPaths.map(path => resolve(path)));
  const labels = uniquePaths.map(path => basename(path) || path);
  for (let index = 0; index < uniquePaths.length; index++) {
    if (labels.filter(label => label === labels[index]).length > 1) labels[index] = `${basename(dirname(uniquePaths[index]))}/${labels[index]}`;
  }
  return uniquePaths.map((path, index) => ({ id: path, path, label: labels[index], ...(pinned.has(path) ? { pinned: true } : {}) }));
}

export function readPinnedRoots(cwd: string, settingsPath = getRestoreBrowsePositionSettingsPath()): string[] {
  try {
    const settings: unknown = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const roots = settings && typeof settings === "object" && (settings as Record<string, unknown>).piFilesWidgetOverlay && typeof (settings as Record<string, unknown>).piFilesWidgetOverlay === "object"
      ? ((settings as { piFilesWidgetOverlay: Record<string, unknown> }).piFilesWidgetOverlay.pinnedRoots)
      : null;
    return Array.isArray(roots) ? [...new Set(roots.filter((root): root is string => typeof root === "string").map(root => resolve(cwd, root)))] : [];
  } catch { return []; }
}

export function writePinnedRoots(roots: string[], settingsPath = getRestoreBrowsePositionSettingsPath()): void {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    if (!settings || Array.isArray(settings)) throw new Error("Invalid settings");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const namespace = settings.piFilesWidgetOverlay && typeof settings.piFilesWidgetOverlay === "object" && !Array.isArray(settings.piFilesWidgetOverlay)
    ? settings.piFilesWidgetOverlay as Record<string, unknown>
    : {};
  settings.piFilesWidgetOverlay = { ...namespace, pinnedRoots: [...new Set(roots.map(root => resolve(root)))] };
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}
export function shouldRestoreBrowsePosition(restoreEnabled: boolean, hasExplicitPath: boolean, multiRoot: boolean): boolean {
  return restoreEnabled && (!hasExplicitPath || multiRoot);
}

export function shouldCaptureBrowsePosition(restoreEnabled: boolean, multiRoot: boolean): boolean {
  return restoreEnabled && !multiRoot;
}

export function getCommandRootKey(path: string): string {
  return resolve(path);
}

export function hasMultipleDistinctCommandRoots(paths: string[]): boolean {
  return new Set(paths.map(getCommandRootKey)).size > 1;
}


export function getOverlayPathWidths(innerWidth: number, prefixWidth: number, activity: string, hasRestorePath: boolean): { availableWidth: number; rootWidth: number } {
  const activityWidth = activity ? visibleWidth(` ${activity}`) : 0;
  const availableWidth = Math.max(0, innerWidth - prefixWidth - 1 - activityWidth);
  return { availableWidth, rootWidth: hasRestorePath ? Math.floor(availableWidth / 2) : availableWidth };
}

function resolveCommandPath(arg: string, cwd: string): string {
  let candidate = arg;
  if (candidate === "~") candidate = homedir();
  else if (candidate.startsWith("~/")) candidate = join(homedir(), candidate.slice(2));
  return resolve(cwd, candidate);
}

export interface ReadfilesTarget {
  path: string;
  selectedFilePath?: string;
  line?: number;
  endLine?: number;
  error?: string;
}

/** A literal existing path wins over a trailing :line or :start-end suffix (filenames may contain colons). */
export function resolveReadfilesTarget(arg: string | undefined, cwd: string): ReadfilesTarget {
  if (!arg) return { path: cwd };
  const absolute = resolveCommandPath(arg, cwd);
  const lineMatch = arg.match(/^(.*):(\d+)(?:-(\d+))?$/);
  let candidate = absolute;
  let line: number | undefined;
  let endLine: number | undefined;
  let info: ReturnType<typeof statSync> | undefined;
  try { info = statSync(candidate); } catch { /* A missing literal path may carry a line suffix. */ }
  if (!info && lineMatch) {
    candidate = resolveCommandPath(lineMatch[1], cwd);
    line = Number(lineMatch[2]);
    if (!Number.isSafeInteger(line) || line < 1) return { path: cwd, error: `Invalid line number: ${lineMatch[2]}` };
    if (lineMatch[3] !== undefined) {
      endLine = Number(lineMatch[3]);
      if (!Number.isSafeInteger(endLine) || endLine < line) return { path: cwd, error: `Invalid line range: ${lineMatch[2]}-${lineMatch[3]}` };
    }
    try { info = statSync(candidate); } catch { /* Report the requested path below. */ }
  }
  if (info?.isFile()) return { path: dirname(candidate), selectedFilePath: candidate, ...(line ? { line } : {}), ...(endLine ? { endLine } : {}) };
  if (info?.isDirectory() && line === undefined) return { path: candidate };
  return { path: cwd, error: `${absolute} is not an accessible file or directory` };
}

function resolveInitialPath(arg: string | undefined, cwd: string): { path: string; error?: string } {
  const target = resolveReadfilesTarget(arg, cwd);
  if (target.selectedFilePath) return { path: cwd, error: `${arg} is not a directory` };
  return { path: target.path, error: target.error };
}
export interface BrowsePosition {
  rootPath: string;
  directoryPath: string;
  selectedFilePath: string | null;
}

function isAccessibleDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export type ResolvedBrowsePosition = {
  rootPath: string;
  directoryPath: string;
  selectedFilePath?: string;
  restored: boolean;
};

export function resolveRestoredPosition(defaultPath: string, position: BrowsePosition | null): ResolvedBrowsePosition {
  if (!position || !isAccessibleDirectory(position.rootPath)) return { rootPath: defaultPath, directoryPath: defaultPath, restored: false };
  const relativeDirectory = relative(position.rootPath, position.directoryPath);
  if (relativeDirectory === ".." || relativeDirectory.startsWith(`..${sep}`) || !isAccessibleDirectory(position.directoryPath)) {
    return { rootPath: defaultPath, directoryPath: defaultPath, restored: false };
  }
  if (position.selectedFilePath) {
    try {
      if (statSync(position.selectedFilePath).isFile() && dirname(position.selectedFilePath) === position.directoryPath) {
        return { rootPath: position.rootPath, directoryPath: position.directoryPath, selectedFilePath: position.selectedFilePath, restored: true };
      }
    } catch {
      // The file was removed between close and reopen; restore its directory.
    }
  }
  return { rootPath: position.rootPath, directoryPath: position.directoryPath, restored: true };
}
function truncatePathTail(path: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(path) <= width) return path;
  if (width === 1) return "…";
  let suffix = "";
  for (const character of [...path].reverse()) {
    if (visibleWidth(`…${character}${suffix}`) > width) break;
    suffix = character + suffix;
  }
  return `…${suffix}`;
}



export default function editorExtension(pi: ExtensionAPI): void {
  const agentModifiedFiles = new Set<string>();
  const restoreBrowsePosition = readRestoreBrowsePositionSetting();
  const browsePositions = new Map<string, BrowsePosition>();
  const command: Parameters<ExtensionAPI["registerCommand"]>[1] = {
    description: "Open file browser at a directory or one selected file (optional :line or :start-end), with multiple directory roots supported",
    handler: async (args, ctx) => {
      const cwd = ctx.cwd;
      const requestedPaths = parseReadfilesPaths(args);
      if (requestedPaths.length > 1 && requestedPaths.some(path => resolveReadfilesTarget(path, cwd).selectedFilePath)) {
        ctx.ui.notify("Multiple paths must all be directories; open a file by itself", "error");
        return;
      }
      const primary: ReadfilesTarget = requestedPaths.length === 1
        ? resolveReadfilesTarget(requestedPaths[0], cwd)
        : resolveInitialPath(requestedPaths[0], cwd);
      const commandRoots = requestedPaths.length === 1 && primary.selectedFilePath
        ? [primary.path]
        : requestedPaths.map(path => resolveCommandPath(path, cwd));
      const pinnedRoots = readPinnedRoots(cwd);
      const accessiblePinnedRoots = pinnedRoots.filter(isAccessibleDirectory);
      if (pinnedRoots.length > accessiblePinnedRoots.length) ctx.ui.notify("Some pinned roots are unavailable", "warning");
      const commandPaths = commandRoots.length > 0 ? [...commandRoots, ...accessiblePinnedRoots] : [cwd, ...accessiblePinnedRoots];
      const hasExplicitPath = requestedPaths.length > 0;
      if (primary.error) {
        ctx.ui.notify(sanitizeTerminalLabel(primary.error), "error");
        return;
      }
      const resolved = primary;
      const rootAnchors = createRootAnchors([primary.path, ...commandPaths.slice(1).map(path => resolveCommandPath(path, cwd))], accessiblePinnedRoots);
      const multiRoot = rootAnchors.length > 1;
      const hasMultipleCommandRoots = hasMultipleDistinctCommandRoots(commandRoots);
      const commandRoot = getCommandRootKey(resolved.path);
      const restoredPosition = browsePositions.get(commandRoot) ?? null;
      const restored = shouldRestoreBrowsePosition(restoreBrowsePosition, hasExplicitPath, hasMultipleCommandRoots) && restoredPosition
        ? resolveRestoredPosition(resolved.path, restoredPosition)
        : undefined;
      const initialRootPath = restored?.rootPath ?? resolved.path;
      const initialDirectoryPath = restored?.restored ? restored.directoryPath : undefined;
      const initialSelectedPath = primary.selectedFilePath ?? (restored?.restored ? restored.selectedFilePath : undefined);
      const { createFileBrowser } = await import("./browser");

      await ctx.ui.custom<void>((ui, theme, _kb, done) => {
        let pollInterval: ReturnType<typeof setInterval> | null = null;
        let captureBrowsePosition: (() => void) | null = null;
        let activityPresenter: OverlayActivityPresenter | null = null;
        let released = false;

        // Runs once, whether the browser closes itself or the host drops the view.
        const release = () => {
          if (released) return;
          released = true;
          if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
          }
          activityPresenter?.dispose();
          if (restoreBrowsePosition) captureBrowsePosition?.();
        };
        const cleanup = () => {
          release();
          done();
        };
        setTerminalSizeSource(() => ui.size());

        const requestComment = (payload: { relPath: string; lineRange: string; ext: string; selectedText: string }, comment: string) => {
          const message = formatCommentMessage(payload, comment);
          if (ctx.isIdle()) {
            pi.sendUserMessage(message);
            ctx.ui.notify(`Comment sent to agent for ${sanitizeTerminalLabel(payload.relPath)} (${payload.lineRange})`, "info");
          } else {
            pi.sendUserMessage(message, { deliverAs: "followUp" });
            ctx.ui.notify(`Comment queued for agent for ${sanitizeTerminalLabel(payload.relPath)} (${payload.lineRange})`, "info");
          }
        };

        const requestRender = () => ui.requestRender();
        activityPresenter = createOverlayActivityPresenter(requestRender);
        const browser = createFileBrowser(
          initialRootPath,
          agentModifiedFiles,
          theme,
          cleanup,
          requestComment,
          requestRender,
          cwd,
          initialSelectedPath,
          initialDirectoryPath,
          rootAnchors,
          {
            commandFilePath: primary.selectedFilePath,
            initialSourceLine: primary.line,
            initialSourceEndLine: primary.endLine,
            togglePinnedRoot: async path => {
              const pins = readPinnedRoots(cwd);
              const pinned = pins.includes(path);
              const nextPins = pinned ? pins.filter(root => root !== path) : [...pins, path];
              writePinnedRoots(nextPins);
              const roots = createRootAnchors([...(commandRoots.length > 0 ? commandRoots : [cwd]), ...nextPins.filter(isAccessibleDirectory)], nextPins);
              return { anchors: roots, message: `${pinned ? "Unpinned" : "Pinned"}: ${sanitizeTerminalLabel(path)}` };
            },
          }
        );
        if (shouldCaptureBrowsePosition(restoreBrowsePosition, multiRoot)) {
          captureBrowsePosition = () => {
            browsePositions.set(commandRoot, browser.getBrowsePosition());
          };
        }

        pollInterval = setInterval(() => {
          requestRender();
        }, POLL_INTERVAL_MS);

        const renderOverlay = (width: number): string[] => {
          // One title row above the browser or viewer, which draw to the screen's edges.
          const activity = activityPresenter?.present(browser.getActivityLabel(), browser.getBrowsePosition().rootPath) ?? browser.getActivityLabel();
          const copyHint = browser.isPathCopied() ? " Path copied" : browser.isPathCopyError() ? " Unable to copy path" : "";
          const restoredPath = browser.getRestorePath();
          const rootAnchor = browser.getRootAnchor();
          const anchorBadge = rootAnchor
            ? ` [${sanitizeTerminalLabel(rootAnchor.label)}${rootAnchor.pinned ? theme.fg("accent", "*") : ""} ${rootAnchor.index}/${rootAnchor.count}]`
            : "";
          const prefix = theme.fg("accent", theme.bold(" Files ")) + theme.fg("dim", `—${anchorBadge} `);
          const safeRootPath = sanitizeRestorePathLabel(browser.getRootPath());
          const safeRestoredPath = restoredPath ? sanitizeRestorePathLabel(restoredPath) : null;
          const { availableWidth, rootWidth } = getOverlayPathWidths(width, visibleWidth(prefix), `${activity}${copyHint}`, !!safeRestoredPath);
          const root = truncatePathTail(safeRootPath, rootWidth);
          const restoredPrefix = " ↳ restored: ";
          const restored = safeRestoredPath
            ? theme.fg("dim", `${restoredPrefix}${truncatePathTail(safeRestoredPath, Math.max(0, availableWidth - visibleWidth(root) - visibleWidth(restoredPrefix)))}`)
            : "";
          const copyTone = browser.isPathCopyError() ? "error" : "dim";
          const title = prefix + theme.fg("text", root) + restored + (activity ? theme.fg("dim", ` ${activity}`) : "") + (copyHint ? theme.fg(copyTone, copyHint) : "");

          return [truncateToWidth(title, width, "", true), ...browser.render(width)];
        };

        return {
          render: renderOverlay,
          handleInput: (data: string) => {
            browser.handleInput(data);
            requestRender();
          },
          dispose: release,
        };
      }, { overlay: true, fullscreen: true });
    },
  };
  pi.registerCommand("files", command);
  pi.registerCommand("readfiles", command);

  pi.on("tool_result", async (event, ctx) => {
    if (event.isError) return;
    for (const filePath of getObservedToolActivityPaths(event.toolName, event.input, ctx.cwd)) agentModifiedFiles.add(filePath);
  });

  pi.on("session_start", async () => {
    agentModifiedFiles.clear();
    browsePositions.clear();
  });

  pi.on("session_before_switch", () => {
    agentModifiedFiles.clear();
    browsePositions.clear();
  });
}
