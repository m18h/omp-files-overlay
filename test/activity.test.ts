import { resolve } from "node:path";

import { describe, expect, it } from "bun:test";

import { getObservedToolActivityPaths } from "../src/activity.ts";

describe("observed tool activity paths", () => {
  const cwd = "/project";

  it("reads and normalizes write.path", () => {
    expect(getObservedToolActivityPaths("write", { path: "src/index.ts" }, cwd)).toEqual([resolve(cwd, "src/index.ts")]);
  });

  it("reads every section header of a multi-file edit", () => {
    const input = [
      "[src/index.ts#A1B2]",
      "PUT 1.=1:",
      "+[not/a/header.ts#ZZZZ]",
      "[/tmp/example.ts#00ff]",
      "CUT 3.=4",
    ].join("\n");
    expect(getObservedToolActivityPaths("edit", { input }, cwd)).toEqual([resolve(cwd, "src/index.ts"), resolve("/tmp/example.ts")]);
  });

  it("falls back to edit.path when the edit has no section input", () => {
    expect(getObservedToolActivityPaths("edit", { path: "/tmp/example.ts" }, cwd)).toEqual([resolve("/tmp/example.ts")]);
  });

  it("drops internal URLs", () => {
    expect(getObservedToolActivityPaths("write", { path: "local://plan.md" }, cwd)).toEqual([]);
    expect(getObservedToolActivityPaths("edit", { input: "[agent://Main#A1B2]\n[src/kept.ts#C3D4]" }, cwd)).toEqual([resolve(cwd, "src/kept.ts")]);
  });

  it("ignores unsupported tools and malformed inputs", () => {
    expect(getObservedToolActivityPaths("bash", { path: "script.ts" }, cwd)).toEqual([]);
    expect(getObservedToolActivityPaths("edit", { file: "missing-path-field.ts" }, cwd)).toEqual([]);
    expect(getObservedToolActivityPaths("edit", { input: "no section header" }, cwd)).toEqual([]);
    expect(getObservedToolActivityPaths("write", { path: "   " }, cwd)).toEqual([]);
    expect(getObservedToolActivityPaths("write", { path: 7 }, cwd)).toEqual([]);
    expect(getObservedToolActivityPaths("write", null, cwd)).toEqual([]);
    expect(getObservedToolActivityPaths("write", "src/index.ts", cwd)).toEqual([]);
  });
});
