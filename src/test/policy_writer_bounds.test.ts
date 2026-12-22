/**
 * appendPolicyYaml's bounds: it reads the policy file with the byte cap,
 * refuses a file the loader's scan refuses, and checks new content in the
 * library's order (the byte cap, then the scan, then the load-back), each
 * with the library's text.
 *
 * Every expected text and mark here is the one the library's Python
 * coordinator gives for the same body and request. A syntax error or a tag
 * js-yaml cannot build is the exception: the parser's own words differ, so
 * those cases pin the text around them only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { appendPolicyYaml, PolicyRef } from "../policy.js";
import { ArtifactRegistry } from "../registry.js";
import { SessionRegistry } from "../sessions.js";
import { createServer } from "../server.js";

const HINT = 'Rewrite it with one entry per line, each a double-quoted string such as - "*.md", then retry.';
const CAP_TEXT = "policy YAML cap of 65536 bytes would be exceeded";
const UNCLOSED_CAUSE = "An unclosed quote or bracket on an earlier line can cause this. ";
const STOPPED =
  ".coherence/tracked.yaml is not valid YAML, so it loads as no entries; nothing was written. The parser stopped";

/** A body built from runs of one segment, as the protocol corpus writes its setup files. */
function repeated(runs: ReadonlyArray<readonly [string, number]>): string {
  return runs.map(([segment, count]) => segment.repeat(count)).join("");
}

/** Text that holds `chars` code points with its alias written out, under one anchored scalar of astral characters. */
function aliasedText(chars: number): string {
  return repeated([
    ['- "docs/**"\n- [&a "', 1],
    ["\u{1F600}", 1023],
    ['"', 1],
    [", *a", 63],
    [']\n- "', 1],
    ["b", chars - 7 - 64 * 1023],
    ['"\n', 1],
  ]);
}

function notValid(problem: string): string {
  return `${STOPPED}${problem}. ${HINT}`;
}

/** Runs `body` with `.coherence/tracked.yaml` holding `seed`, then removes the workspace. */
function withPolicyFile(seed: string, body: (yamlPath: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "policy-bounds-"));
  try {
    mkdirSync(join(root, ".coherence"));
    const yamlPath = join(root, ".coherence", "tracked.yaml");
    writeFileSync(yamlPath, seed, "utf8");
    body(yamlPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Asserts the append of `paths` throws exactly `expected` and leaves the file as it was. */
function assertRefused(seed: string, paths: string[], expected: string | RegExp): void {
  withPolicyFile(seed, (yamlPath) => {
    assert.throws(
      () => appendPolicyYaml(yamlPath, paths),
      (err: Error) => {
        if (typeof expected === "string") assert.equal(err.message, expected);
        else assert.match(err.message, expected);
        return true;
      },
    );
    assert.equal(readFileSync(yamlPath, "utf8"), seed);
  });
}

// ----------------------------------------------------------------------
// The byte cap on the file as read
// ----------------------------------------------------------------------

test("appendPolicyYaml: a policy file of exactly the byte cap is read, and takes an entry that fits", () => {
  // The trailing newlines are trimmed before the new line goes on, so the result fits.
  const seed = repeated([['- "docs/**"\n', 1], ["\n", 65524]]);
  assert.equal(Buffer.byteLength(seed), 65536);
  withPolicyFile(seed, (yamlPath) => {
    assert.deepEqual(appendPolicyYaml(yamlPath, ["docs/**"]).added, []);
    assert.equal(readFileSync(yamlPath, "utf8"), seed);
    assert.deepEqual(appendPolicyYaml(yamlPath, ["ok.md"]).added, ["ok.md"]);
    assert.equal(readFileSync(yamlPath, "utf8"), '- "docs/**"\n- "ok.md"\n');
  });
});

test("appendPolicyYaml: a policy file at the byte cap refuses an entry that would take it past the cap", () => {
  const seed = repeated([['- "docs/**"\n# ', 1], ["x", 65521], ["\n", 1]]);
  assert.equal(Buffer.byteLength(seed), 65536);
  assertRefused(seed, ["ok.md"], CAP_TEXT);
});

test("appendPolicyYaml: an append that ends exactly at the byte cap is written, and one byte more is refused", () => {
  withPolicyFile(repeated([['- "docs/**"\n# ', 1], ["x", 65511], ["\n", 1]]), (yamlPath) => {
    assert.deepEqual(appendPolicyYaml(yamlPath, ["ok.md"]).added, ["ok.md"]);
    assert.equal(readFileSync(yamlPath).length, 65536);
  });
  assertRefused(repeated([['- "docs/**"\n# ', 1], ["x", 65512], ["\n", 1]]), ["ok.md"], CAP_TEXT);
});

test("appendPolicyYaml: a policy file larger than the byte cap is refused with the cap in the text", () => {
  const seed = repeated([['- "docs/**"\n# ', 1], ["x", 65522], ["\n", 1]]);
  assert.equal(Buffer.byteLength(seed), 65537);
  assertRefused(
    seed,
    ["ok.md"],
    ".coherence/tracked.yaml is larger than 65536 bytes, so it loads as no entries; nothing was written. " +
      "Remove entries until it is smaller, then retry.",
  );
});

// ----------------------------------------------------------------------
// The order the new content is checked in
// ----------------------------------------------------------------------

test("appendPolicyYaml: the byte cap is checked before whether the file can take a new line", () => {
  // A block line after this flow list stops it parsing, and the entry also takes it past the cap.
  const seed = repeated([["[docs/old.md]\n# ", 1], ["x", 65515], ["\n", 1]]);
  assertRefused(seed, ["ok.md"], CAP_TEXT);
});

const TEXT_BOUND_APPEND =
  ".coherence/tracked.yaml would load as no entries with the new entries in it; nothing was written. " +
  "The parser would stop near line 4, column 3: the text it holds, aliases written out, is longer than " +
  `65536 characters. ${HINT}`;

test("appendPolicyYaml: an entry that takes the text past the bound is refused with the scan's mark", () => {
  assertRefused(aliasedText(65536), ["ok.md"], TEXT_BOUND_APPEND);
});

test("appendPolicyYaml: an entry that brings the text exactly to the bound is appended", () => {
  withPolicyFile(aliasedText(65531), (yamlPath) => {
    assert.deepEqual(appendPolicyYaml(yamlPath, ["ok.md"]).added, ["ok.md"]);
  });
});

test("appendPolicyYaml: an entry that only breaks the file's syntax gets the new-line text, not the parser's", () => {
  assertRefused(
    "[docs/old.md]\n",
    ["ok.md"],
    ".coherence/tracked.yaml cannot take a new line without breaking what it holds (such as a [ ... ] list, " +
      `an indented list, a "..." end marker or a lone ~ or null); nothing was written. ${HINT}`,
  );
});

// ----------------------------------------------------------------------
// A policy file the loader's scan refuses
// ----------------------------------------------------------------------

const SCAN_REFUSED: ReadonlyArray<{ rule: string; seed: string; problem: string }> = [
  {
    rule: "its text is past the bound",
    seed: aliasedText(65537),
    problem: " near line 3, column 3: the text it holds, aliases written out, is longer than 65536 characters",
  },
  {
    rule: "it aliases a list",
    seed: '- "docs/**"\n- &a [x]\n- *a\n',
    problem: " near line 3, column 3: *a aliases a list or mapping",
  },
  {
    rule: "it aliases a list after astral characters on the same line",
    seed: '- ["\u{1F600}\u{1F600}", &a [x], *a]\n',
    problem: " near line 1, column 18: *a aliases a list or mapping",
  },
  {
    rule: "its collections nest deeper than 64 levels",
    seed: repeated([['- "docs/**"\n- ', 1], ["[", 64], ["]", 64], ["\n", 1]]),
    problem: " near line 2, column 66: collections nest deeper than 64 levels",
  },
  {
    rule: "it has a %TAG directive",
    seed: '%TAG !e! tag:example.com,2000:\n---\n- "docs/**"\n',
    problem: " near line 1, column 1: a %TAG directive is not allowed in a policy file",
  },
];

for (const { rule, seed, problem } of SCAN_REFUSED) {
  test(`appendPolicyYaml: a policy file is refused as not valid YAML, with no cause sentence, when ${rule}`, () => {
    assertRefused(seed, ["ok.md"], notValid(problem));
  });
}

test("appendPolicyYaml: a file whose collections nest exactly 64 levels deep takes an entry", () => {
  withPolicyFile(repeated([['- "docs/**"\n- ', 1], ["[", 63], ["]", 63], ["\n", 1]]), (yamlPath) => {
    assert.deepEqual(appendPolicyYaml(yamlPath, ["ok.md"]).added, ["ok.md"]);
  });
});

// ----------------------------------------------------------------------
// A policy file the parser or the loader stops on
// ----------------------------------------------------------------------

const ANY_MARK = /(?: near line \d+, column \d+)?/.source;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The library's text around the parser's own words: up to and with the mark, and from the cause sentence on. */
function aroundParserWords(mark: string, cause: string): RegExp {
  return new RegExp(`^${escapeRegExp(STOPPED)}${mark}: [^\\n]+${escapeRegExp(`. ${cause}${HINT}`)}$`);
}

test("appendPolicyYaml: an unclosed quote keeps the sentence naming its likely cause", () => {
  const mark = escapeRegExp(" near line 3, column 1");
  assertRefused('- "keep.md"\n- "open\n', ["ok.md"], aroundParserWords(mark, UNCLOSED_CAUSE));
});

test("appendPolicyYaml: a syntax error's column counts astral characters once, as the library does", () => {
  const mark = escapeRegExp(" near line 1, column 8");
  assertRefused('- "\u{1F600}\u{1F600}" x\n', ["ok.md"], aroundParserWords(mark, UNCLOSED_CAUSE));
});

test("appendPolicyYaml: a second document keeps the sentence naming the extra separator", () => {
  // js-yaml gives no mark for a second document where the library marks its start, so any mark is allowed.
  const cause = "The file holds more than one YAML document; remove the extra --- separators. ";
  assertRefused('- "a.md"\n---\n- "b.md"\n', ["ok.md"], aroundParserWords(ANY_MARK, cause));
});

test("appendPolicyYaml: a tag the loader cannot build refuses the append", () => {
  for (const seed of ['- "docs/**"\n- !foo x\n', '- "docs/**"\n- !!int x\n']) {
    assertRefused(seed, ["ok.md"], aroundParserWords(ANY_MARK, UNCLOSED_CAUSE));
  }
});

// ----------------------------------------------------------------------
// Over HTTP
// ----------------------------------------------------------------------

const SECRET = "s".repeat(32);

/** POSTs `body` to `path` on a coordinator over a workspace whose .coherence holds `files`. */
async function postWith(files: Record<string, string>, path: string, body: unknown) {
  const root = mkdtempSync(join(tmpdir(), "policy-bounds-http-"));
  mkdirSync(join(root, ".coherence"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, ".coherence", name), text, "utf8");
  const registry = new ArtifactRegistry(join(root, ".coherence", "state.db"));
  const deps = { registry, policy: PolicyRef.load(root), sessions: new SessionRegistry() };
  const server = createServer({ secret: SECRET, startedAtMs: Date.now(), version: "test", ...deps });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, Host: "127.0.0.1", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as unknown, files: readCoherence(root, files) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function readCoherence(root: string, files: Record<string, string>): Record<string, string> {
  const read = (name: string): [string, string] => [name, readFileSync(join(root, ".coherence", name), "utf8")];
  return Object.fromEntries(Object.keys(files).map(read));
}

test("policy routes answer 400 with the writer's text for a file past the cap or the text bound", async () => {
  const overCap = repeated([['- "docs/**"\n# ', 1], ["x", 65522], ["\n", 1]]);
  const untrack = await postWith({ "ignored.yaml": overCap }, "/policy/untrack", { paths: ["ok.md"] });
  assert.equal(untrack.status, 400);
  assert.deepEqual(untrack.body, {
    error:
      ".coherence/ignored.yaml is larger than 65536 bytes, so it loads as no entries; nothing was written. " +
      "Remove entries until it is smaller, then retry.",
  });
  assert.deepEqual(untrack.files, { "ignored.yaml": overCap });

  const atBound = aliasedText(65536);
  const track = await postWith({ "tracked.yaml": atBound }, "/policy/track", { paths: ["ok.md"] });
  assert.equal(track.status, 400);
  assert.deepEqual(track.body, { error: TEXT_BOUND_APPEND });
  assert.deepEqual(track.files, { "tracked.yaml": atBound });
});
