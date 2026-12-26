// Every flag the README, the docs, the website and --help show for the hookwarden command must be
// accepted by it. --history was documented and implemented, but missing from the argument parser,
// for four releases: the other tests call the command functions directly and never saw it.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { glob } from "tinyglobby";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "../src/index.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// Shown in the docs, refused by the command. Remove an entry when its flag starts working.
const KNOWN_REFUSED = [
  "--fix", // cli/fix.mdx explains why `scan --fix` does not exist
];

afterEach(() => vi.restoreAllMocks());

async function accepted(flag: string): Promise<boolean> {
  // A value flag swallows the first --help; the second one stops before anything runs.
  if ((await main(["scan", flag, "--help", "--help"])) === 0) return true;
  return (await main([flag])) === 0; // top level only, like --version
}

function documentedFlags(text: string): string[] {
  const lines = text.replace(/\\\n/g, " ").split("\n");
  const commands = lines.flatMap(
    (l) => /(?<![@/\w-])hookwarden(?:@\S+)? +(?:[a-z]+\b|--)[^`]*/.exec(l)?.[0] ?? [],
  );
  const inline = text.match(/`--[a-z][^`\n]*`/g) ?? [];
  return [...commands, ...inline].flatMap((s) => s.match(/(?<![\w-])--[a-z][a-z-]*/g) ?? []);
}

it("scan --fix points to the fix command", async () => {
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  expect(await main(["scan", ".", "--fix"])).toBe(3);
  expect(stderr.mock.calls.join("")).toContain("hookwarden fix [<path>]");
});

it("accepts every documented flag", async () => {
  let help = "";
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    help += String(chunk);
    return true;
  });
  await main(["--help"]);
  const flags = new Set(help.match(/(?<![\w-])--[a-z][a-z-]*/g));

  const files = await glob(
    [
      "README.md",
      "{packages,python-packages}/*/README.md",
      "apps/docs/src/content/docs/**/*.mdx",
      "apps/web/src/pages/**/*.astro",
    ],
    // @hookwarden/mcp is a separate command with its own flags.
    { cwd: REPO, ignore: ["packages/mcp/**", "**/docs/mcp/**", "**/node_modules/**"] },
  );
  for (const f of files) {
    for (const flag of documentedFlags(readFileSync(path.join(REPO, f), "utf8"))) flags.add(flag);
  }
  expect(files.length).toBeGreaterThan(5);
  expect([...flags]).toEqual(expect.arrayContaining(["--history", "--since", "--fail-on"]));

  const refused: string[] = [];
  for (const flag of flags) if (!(await accepted(flag))) refused.push(flag);
  expect(refused.sort()).toEqual(KNOWN_REFUSED);
});
