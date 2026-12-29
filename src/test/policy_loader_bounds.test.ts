/**
 * The policy loader's bounds: the read cap, the pre-scan before the load, and
 * rejected entries recorded as the library's Python loader records them.
 *
 * Every expected warning, record and mark below was taken from the library's
 * Python loader (`_load_yaml_patterns`) run on the same body, with two
 * exceptions a test names: where js-yaml's own error is the problem, its
 * wording and mark are js-yaml's (the parsers word their errors differently),
 * and what is pinned is the form around it, the escaping and the cut; and a
 * whole float, which js-yaml loads as an integer.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TrackedArtifactPolicy, type RejectedPattern } from "../policy.js";

const PREFIX = "agent-coherence: WARNING — ";
const FILE_NAME = ".coherence/tracked.yaml";
const NOT_VALID: RejectedPattern = { pattern: FILE_NAME, reason: "not valid YAML, so the file loads as no entries" };
const TEXT = "the text it holds, aliases written out, is longer than 65536 characters";
const LIST_ALIAS = "*a aliases a list or mapping";
const NESTING = "collections nest deeper than 64 levels";
const TAG = "a %TAG directive is not allowed in a policy file";
const ESC = "\x1b";

const x = (n: number): string => "x".repeat(n);
const FACE = "\u{1F600}";

/** `head`, then a comment line that brings the file to `total` bytes. */
function padded(head: string, total: number): string {
  return head + "#" + x(total - Buffer.byteLength(head, "utf8") - 2) + "\n";
}

/** One anchored scalar of 1024 characters, then `aliases` aliases of it. */
const aliased = (aliases: number): string => '- &s "' + x(1024) + '"\n' + "- *s\n".repeat(aliases);

interface Loaded {
  policy: TrackedArtifactPolicy;
  warnings: string[];
  path: string;
}

/** Loads a workspace whose tracked.yaml holds `body`, the WARNING lines captured. */
function loadTracked(t: TestContext, body: string): Loaded {
  const root = mkdtempSync(join(tmpdir(), "policy-loader-bounds-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".coherence"));
  const path = join(root, ".coherence", "tracked.yaml");
  writeFileSync(path, body, "utf8");
  const warnings: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => (warnings.push(String(chunk)), true));
  const policy = TrackedArtifactPolicy.load(root);
  t.mock.restoreAll();
  return { policy, warnings, path };
}

/** The file loaded as no entries, with one malformed-YAML warning ending `problem` and one record. */
function assertNotValid(loaded: Loaded, problem: string): void {
  const { policy, warnings, path } = loaded;
  assert.deepEqual(warnings, [
    `${PREFIX}malformed YAML at ${path}; falling back to defaults. The parser stopped${problem}\n`,
  ]);
  assert.deepEqual(policy.rejectedPatterns, [NOT_VALID]);
  assert.deepEqual(policy.userAddedPatterns, []);
}

// ---------------------------------------------------------------------- the read cap

test("loader: a policy file of exactly 65536 bytes is read", (t) => {
  const { policy, warnings } = loadTracked(t, padded('- "a.md"\n', 65536));
  assert.deepEqual(policy.userAddedPatterns, ["a.md"]);
  assert.deepEqual(policy.rejectedPatterns, []);
  assert.deepEqual(warnings, []);
});

test("loader: a policy file of 65537 bytes loads as no entries, with its own warning and record", (t) => {
  const { policy, warnings, path } = loadTracked(t, padded('- "a.md"\n', 65537));
  assert.deepEqual(warnings, [`${PREFIX}${path} is larger than 65536 bytes; it loads as no entries\n`]);
  assert.deepEqual(policy.rejectedPatterns, [
    { pattern: FILE_NAME, reason: "larger than 65536 bytes, so the file loads as no entries" },
  ]);
  assert.deepEqual(policy.userAddedPatterns, []);
});

// ---------------------------------------------------------------------- the pre-scan

test("loader: 65536 characters of text with aliases written out load; one alias more loads as no entries", (t) => {
  const within = loadTracked(t, aliased(63));
  assert.equal(within.policy.userAddedPatterns.length, 64);
  assert.deepEqual(within.warnings, []);
  assertNotValid(loadTracked(t, aliased(64)), ` near line 65, column 3: ${TEXT}`);
});

test("loader: a file that aliases a list or a mapping loads as no entries", (t) => {
  assertNotValid(loadTracked(t, "- &a [x]\n- *a\n"), ` near line 2, column 3: ${LIST_ALIAS}`);
  assertNotValid(loadTracked(t, "- &a {k: v}\n- *a\n"), ` near line 2, column 3: ${LIST_ALIAS}`);
  assertNotValid(loadTracked(t, "- &a [x]\n- [*a, *a]\n"), ` near line 2, column 4: ${LIST_ALIAS}`);
});

test("loader: collections 64 deep load; 65 deep load as no entries", (t) => {
  const within = loadTracked(t, "- ".repeat(64) + "x\n");
  assert.deepEqual(within.policy.rejectedPatterns, [{ pattern: "<list>", reason: "non-string pattern (list)" }]);
  assert.deepEqual(within.warnings, []);
  assertNotValid(loadTracked(t, "- ".repeat(65) + "x\n"), ` near line 1, column 129: ${NESTING}`);
});

test("loader: a file with a %TAG directive loads as no entries", (t) => {
  const body = "%TAG !e! tag:example.com,2000:\n---\n- a.md\n";
  assertNotValid(loadTracked(t, body), ` near line 1, column 1: ${TAG}`);
});

// ---------------------------------------------------------------------- js-yaml's own errors

test("loader: a tag js-yaml cannot construct loads as no entries through the same catch", (t) => {
  // js-yaml's wording and mark; the library's parser stops at line 1, column 3 with its own.
  assertNotValid(loadTracked(t, "- !foo x\n- a.md\n"), " near line 1, column 9: unknown tag !<!foo>");
});

test("loader: an escape character on the line a syntax error names never reaches the warning raw", (t) => {
  const loaded = loadTracked(t, '- a.md\n- "' + ESC + '[31mred\n');
  assertNotValid(loaded, " near line 2, column 12: expected valid JSON character");
  assert.ok(!loaded.warnings.join("").includes(ESC));
});

test("loader: a percent-encoded escape character in an unknown tag is escaped in the warning", (t) => {
  const loaded = loadTracked(t, "- !%1B x\n");
  assertNotValid(loaded, " near line 1, column 9: unknown tag !<!\\u001b>");
  assert.ok(!loaded.warnings.join("").includes(ESC));
});

test("loader: an over-long unknown alias name gives a problem cut at 300 characters", (t) => {
  const problem = 'unidentified alias "' + "n".repeat(280);
  assertNotValid(loadTracked(t, "- *" + "n".repeat(400) + "\n"), ` near line 1, column 404: ${problem}...`);
});

// ---------------------------------------------------------------------- rejected entries

test("loader: a non-string entry is recorded by its Python type name, never converted", (t) => {
  const { policy } = loadTracked(t, "- 12345\n- 1.5\n- true\n- ~\n- [a, b]\n- {a: 1}\n");
  const names = ["int", "float", "bool", "NoneType", "list", "dict"];
  assert.deepEqual(
    policy.rejectedPatterns,
    names.map((name) => ({ pattern: `<${name}>`, reason: `non-string pattern (${name})` })),
  );
});

test("loader: a whole float is recorded as <int>, where the library records <float>", (t) => {
  // js-yaml loads 4.0 as the number 4, so the two loaders name it differently;
  // only the rejected count reaches /status, and it is the same.
  const { policy } = loadTracked(t, "- 4.0\n");
  assert.deepEqual(policy.rejectedPatterns, [{ pattern: "<int>", reason: "non-string pattern (int)" }]);
});

test("loader: a rejected entry of 200 code points is recorded whole, an astral character last", (t) => {
  const entry = "/" + x(198) + FACE;
  const { policy } = loadTracked(t, `- "${entry}"\n`);
  assert.deepEqual(policy.rejectedPatterns, [{ pattern: entry, reason: "absolute path" }]);
});

test("loader: a rejected entry of 201 code points is cut after 200, never inside the astral character there", (t) => {
  const head = "/" + x(198) + FACE;
  const { policy } = loadTracked(t, `- "${head}z"\n`);
  assert.deepEqual(policy.rejectedPatterns, [
    { pattern: `${head}... (201 characters in all)`, reason: "absolute path" },
  ]);
});

// ---------------------------------------------------------------------- the hook client's read

/** readQuietly over a strict_mode.yaml holding `within`, then `past`: the second reading, and what reached stderr. */
function readQuietlyAcross(t: TestContext, bodies: { within: string; past: string }): Loaded {
  const root = mkdtempSync(join(tmpdir(), "policy-loader-bounds-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".coherence"));
  const path = join(root, ".coherence", "strict_mode.yaml");
  const warnings: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => (warnings.push(String(chunk)), true));
  writeFileSync(path, bodies.within, "utf8");
  assert.deepEqual(TrackedArtifactPolicy.readQuietly(root).strictModePaths.slice(0, 1), ["plan.md"]);
  writeFileSync(path, bodies.past, "utf8");
  const policy = TrackedArtifactPolicy.readQuietly(root);
  t.mock.restoreAll();
  return { policy, warnings, path };
}

test("readQuietly: a strict_mode.yaml past the text bound gives no strict entries, and nothing on stderr", (t) => {
  const strict = (aliases: number): string => '- "plan.md"\n' + aliased(aliases);
  const { policy, warnings } = readQuietlyAcross(t, { within: strict(62), past: strict(63) });
  assert.deepEqual(policy.strictModePaths, []);
  assert.deepEqual(policy.rejectedPatterns, [
    { pattern: ".coherence/strict_mode.yaml", reason: "not valid YAML, so the file loads as no entries" },
  ]);
  assert.deepEqual(warnings, []);
});

test("readQuietly: a strict_mode.yaml past the byte cap gives no strict entries, and nothing on stderr", (t) => {
  const strict = (bytes: number): string => padded('- "plan.md"\n', bytes);
  const { policy, warnings } = readQuietlyAcross(t, { within: strict(65536), past: strict(65537) });
  assert.deepEqual(policy.strictModePaths, []);
  assert.deepEqual(policy.rejectedPatterns, [
    { pattern: ".coherence/strict_mode.yaml", reason: "larger than 65536 bytes, so the file loads as no entries" },
  ]);
  assert.deepEqual(warnings, []);
});
