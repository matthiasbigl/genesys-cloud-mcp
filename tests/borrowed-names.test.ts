import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Spelled backwards so this file does not contain the words it looks for.
const BANNED = ["sohcra", "itolip"].map((w) => [...w].reverse().join(""));

const root = new URL("../", import.meta.url);

function trackedFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
}

describe("borrowed names", () => {
  it("no file in the repository names the design system the pages borrow from", () => {
    const files = trackedFiles();
    expect(files.length).toBeGreaterThan(10);
    const hits: string[] = [];
    for (const file of files) {
      const path = file.toLowerCase();
      let text: string;
      try {
        text = readFileSync(new URL(file, root)).toString("latin1").toLowerCase();
      } catch {
        continue; // listed but deleted in the working tree
      }
      for (const word of BANNED) {
        if (path.includes(word) || text.includes(word)) hits.push(`${file}: ${word}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
