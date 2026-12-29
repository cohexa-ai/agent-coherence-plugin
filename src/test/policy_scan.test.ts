/**
 * The policy pre-scan: the library's four rules, problem texts and marks on
 * js-yaml, before anything is built.
 *
 * Unless a test says otherwise, every expected text and mark below was taken
 * from the library's Python scan (`policy_scan_problem`) run on the same body,
 * and every warning form from its `policy_yaml_problem`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { load as yamlLoad, Schema, Type, YAMLException, type Mark, type State } from "js-yaml";
import { escapeControlChars, policyYamlProblem, scanNewPolicyYaml, scanPolicyYaml } from "../policy_scan.js";

const TEXT = "the text it holds, aliases written out, is longer than 65536 characters";
const NESTING = "collections nest deeper than 64 levels";
const TAG = "a %TAG directive is not allowed in a policy file";
const LIST_ALIAS = "*a aliases a list or mapping";

const x = (n: number): string => "x".repeat(n);
const face = (n: number): string => "\u{1F600}".repeat(n);
const nest = (open: string, inner: string, close: string, n: number): string =>
  open.repeat(n) + inner + close.repeat(n) + "\n";
const mappings = (n: number): string => Array.from({ length: n }, (_, i) => "  ".repeat(i) + "k:\n").join("");

/** The loader-side refusal as Python words it, or null; the writer side must agree. */
function scanProblem(text: string): string | null {
  const loader = scanPolicyYaml(text);
  const writer = scanNewPolicyYaml(text);
  const problem = loader === null ? null : policyYamlProblem(loader);
  assert.equal(writer === null ? null : policyYamlProblem(writer), problem);
  return problem;
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  assert.fail("expected an error");
}

/** A js-yaml error with a deliberately wrong line, column and snippet: only the position may be used. */
function yamlError(reason: string, buffer: string, position: number): YAMLException {
  const mark: Mark = { buffer, position, line: 99, column: 99, name: "", snippet: "snippet" };
  return new YAMLException(reason, mark);
}

test("text bound: 65536 code points of text are admitted and one more is refused at the crossing scalar", () => {
  assert.equal(scanProblem("- a\n- " + x(65535) + "\n"), null);
  assert.equal(scanProblem("- a\n- " + x(65536) + "\n"), ` near line 2, column 3: ${TEXT}`);
});

test("text bound counts code points: 1024 astral characters written out 64 times are admitted, 65 refused", () => {
  const anchored = '- &s "' + face(1024) + '"\n';
  assert.equal(scanProblem(anchored + "- *s\n".repeat(63)), null);
  assert.equal(scanProblem(anchored + "- *s\n".repeat(64)), ` near line 65, column 3: ${TEXT}`);
});

test("a mark's column counts code points: astral characters earlier on the line are one column each", () => {
  const body = '- ["' + face(2) + '", "' + x(65535) + '"]\n';
  assert.equal(scanProblem(body), ` near line 1, column 10: ${TEXT}`);
});

test("keys and non-string scalars count as their source text: 12345, true, ~, a folded scalar and a key", () => {
  // 5 + 4 + 1 + 12 ("folded text\n") + 4 = 26 characters after the filler.
  const items = '- 12345\n- true\n- ~\n- >\n  folded\n  text\n- kkkk: ""\n';
  assert.equal(scanProblem("- " + x(65536 - 26) + "\n" + items), null);
  assert.equal(scanProblem("- " + x(65537 - 26) + "\n" + items), ` near line 8, column 3: ${TEXT}`);
});

test("a node whose anchor sits on the line before it is refused at the anchor", () => {
  assert.equal(scanProblem("- &a\n  " + x(65537) + "\n"), ` near line 1, column 3: ${TEXT}`);
});

test("each node's text counts once: a block entry, an alias entry, an anchored scalar and an anchored key", () => {
  assert.equal(scanProblem("- " + x(65536) + "\n"), null);
  assert.equal(scanProblem('- &s "' + x(1024) + '"\n' + "- *s\n".repeat(63)), null);
  assert.equal(scanProblem("- &a " + x(65536) + "\n"), null);
  assert.equal(scanProblem("- " + x(65534) + "\n- &a k: v\n"), null);
});

test("an entry is not a level: 64 block sequences around a scalar or around a flow list are admitted", () => {
  assert.equal(scanProblem("- ".repeat(64) + "x\n"), null);
  assert.equal(scanProblem("- ".repeat(63) + "[a]\n"), null);
});

test("an alias of a list or of a mapping is refused at the alias", () => {
  assert.equal(scanProblem("- &a [x]\n- *a\n"), ` near line 2, column 3: ${LIST_ALIAS}`);
  assert.equal(scanProblem("- &a {k: v}\n- *a\n"), ` near line 2, column 3: ${LIST_ALIAS}`);
});

test("an anchor on the line before a collection names the collection", () => {
  assert.equal(scanProblem("- &a\n  [x]\n- &a y\n- *a\n"), ` near line 4, column 3: ${LIST_ALIAS}`);
  assert.equal(scanProblem("k: &a\n  {x: y}\nj: &a z\nl: *a\n"), ` near line 4, column 4: ${LIST_ALIAS}`);
  assert.equal(scanProblem("- &a\n  [&a y, *a]\n"), ` near line 2, column 10: ${LIST_ALIAS}`);
  assert.equal(scanProblem("- &a\n  k: &a y\n  j: *a\n"), ` near line 3, column 6: ${LIST_ALIAS}`);
  assert.equal(scanProblem("k: &a\n  [x]\nj: *a\n"), ` near line 3, column 4: ${LIST_ALIAS}`);
});

test("a name that ever anchored a collection stays refused after a scalar takes it", () => {
  assert.equal(scanProblem("- &a [x]\n- &a y\n- *a\n"), ` near line 3, column 3: ${LIST_ALIAS}`);
});

test("an anchor on a key, on a scalar entry or on an empty node names a scalar", () => {
  assert.equal(scanProblem("- &a k: v\n- *a\n"), null);
  assert.equal(scanProblem("- &a\n  foo\n- *a\n"), null);
  assert.equal(scanProblem("- &e\n- *e\n"), null);
  assert.equal(scanProblem("k: &e\nj: *e\n"), null);
});

test("the alias problem quotes a long anchor name as an excerpt of 200 code points", () => {
  const ascii = (n: number): string => "- &" + "n".repeat(n) + " [x]\n- *" + "n".repeat(n) + "\n";
  const head = " near line 2, column 3: *";
  assert.equal(scanProblem(ascii(200)), head + "n".repeat(200) + " aliases a list or mapping");
  assert.equal(
    scanProblem(ascii(201)),
    head + "n".repeat(200) + "... (201 characters in all) aliases a list or mapping",
  );
  // PyYAML refuses a non-ASCII anchor name before its scan, so these two
  // expectations come from the library's policy_excerpt and its reader's mark.
  const astral = (n: number): string => "- &" + face(n) + " [x]\n- *" + face(n) + "\n";
  assert.equal(scanProblem(astral(200)), head + face(200) + " aliases a list or mapping");
  assert.equal(scanProblem(astral(201)), head + face(200) + "... (201 characters in all) aliases a list or mapping");
});

test("keys the real load types apart are not a duplicate to the scan", () => {
  const body = '- {"~": a, ~: b}\n';
  assert.equal(scanProblem(body), null);
  assert.deepEqual(yamlLoad(body), [{ "~": "a", null: "b" }]);
});

test("a body the parser stops on: the writer side reports no refusal, the loader side rethrows js-yaml's error", () => {
  const body = "- [a\n";
  assert.equal(scanNewPolicyYaml(body), null);
  const expected = caught(() => yamlLoad(body)) as YAMLException;
  const thrown = caught(() => scanPolicyYaml(body));
  assert.ok(thrown instanceof YAMLException);
  assert.equal(thrown.reason, expected.reason);
  assert.equal(thrown.mark.position, expected.mark.position);
});

test("an empty value before a sibling starting with -, [, ? or * adds no level and no text", () => {
  // Each body is 64 levels deep at the empty value, so a level for it would cross the bound.
  assert.equal(scanProblem("- ".repeat(63) + "k:\n" + " ".repeat(124) + "- x\n"), null);
  assert.equal(scanProblem("- ".repeat(63) + "k:\n" + " ".repeat(124) + "- [x]\n"), null);
  const question = "- ".repeat(63) + "k:\n" + " ".repeat(126) + "? x\n" + " ".repeat(126) + ": y\n";
  assert.equal(scanProblem(question), null);
  // a0, xyz, k, *a (3), v and f come to 11 characters before the filler.
  assert.equal(scanProblem("a0: &a xyz\nk:\n*a : v\nf: " + x(65536 - 11) + "\n"), null);
  assert.equal(scanProblem("a0: &a xyz\nk:\n*a : v\nf: " + x(65537 - 11) + "\n"), ` near line 4, column 4: ${TEXT}`);
});

test("nesting: flow, block sequence and block mapping are admitted at 64 levels and refused at the 65th", () => {
  assert.equal(scanProblem(nest("[", "x", "]", 64)), null);
  assert.equal(scanProblem(nest("[", "x", "]", 65)), ` near line 1, column 65: ${NESTING}`);
  assert.equal(scanProblem("- ".repeat(64) + "x\n"), null);
  assert.equal(scanProblem("- ".repeat(65) + "x\n"), ` near line 1, column 129: ${NESTING}`);
  assert.equal(scanProblem(mappings(64)), null);
  assert.equal(scanProblem(mappings(65)), ` near line 65, column 129: ${NESTING}`);
});

test("a single-pair mapping inside a flow list is a level", () => {
  for (const pair of ["a: b", "a:", "? a", "? a : b"]) {
    assert.equal(scanProblem(nest("[", pair, "]", 63)), null, pair);
    assert.equal(scanProblem(nest("[", pair, "]", 64)), ` near line 1, column 65: ${NESTING}`, pair);
  }
});

test("an empty-key pair inside a flow list is a level, as js-yaml builds it", () => {
  // The library's parser stops on `[: b]` at the same mark ("expected the node
  // content, but found ':'"), so its scan gives no refusal at either depth;
  // js-yaml builds the pair, so the scan counts its level.
  assert.equal(scanProblem(nest("[", ": b", "]", 63)), null);
  assert.equal(scanProblem(nest("[", ": b", "]", 64)), ` near line 1, column 65: ${NESTING}`);
});

test("a flow collection as a block mapping's first key is one level under the mapping", () => {
  assert.equal(scanProblem(nest("{a: ", "x", "}", 63).trimEnd() + ": v\n"), null);
  assert.equal(scanProblem(nest("{a: ", "x", "}", 64).trimEnd() + ": v\n"), ` near line 1, column 253: ${NESTING}`);
  assert.equal(scanProblem(nest("[", "x", "]", 64).trimEnd() + ": v\n"), ` near line 1, column 64: ${NESTING}`);
});

test("a mapping's key sits a level under the mapping from its first character", () => {
  assert.equal(scanProblem(nest("[", "[{a: x}]: v", "]", 63)), ` near line 1, column 64: ${NESTING}`);
  assert.equal(scanProblem(nest("[", "[[{a: x}]: v]: w", "]", 61)), ` near line 1, column 63: ${NESTING}`);
  // The library's parser reads ahead for the `:` and opens the mapping first.
  const blockKey = (n: number): string => "- " + nest("{a: ", "x", "}", n).trimEnd() + ": v\n";
  assert.equal(scanProblem(blockKey(64)), ` near line 1, column 251: ${NESTING}`);
  assert.equal(scanProblem(blockKey(63)), ` near line 1, column 251: ${NESTING}`);
});

test("a key's level is refused before a problem met later inside the key", () => {
  const body = "- &b [x]\n- " + nest("[", "{k: *b}: v", "]", 62);
  assert.equal(scanProblem(body), ` near line 2, column 65: ${NESTING}`);
});

test("a second alias of a list or mapping ends the scan without waiting on the key around it", () => {
  // The library's scan reads on to the key's `:` and reports the level at column 65; both refuse the file.
  const body = "- &b [x]\n- " + nest("[", "{k: *b, j: *b}: v", "]", 62);
  assert.equal(scanProblem(body), " near line 2, column 69: *b aliases a list or mapping");
});

test("a mapping's level and its key's text crossing at one position: the level is refused", () => {
  // 65530 + 7 characters: the key's own text crosses the text bound where the mapping opens.
  const body = (key: string): string => "- " + x(65530) + "\n- " + nest("[", key + ": v", "]", 63);
  assert.equal(scanProblem(body("kkkkkkk")), ` near line 2, column 66: ${NESTING}`);
  assert.equal(scanProblem(body("kkkkkk")), ` near line 2, column 66: ${NESTING}`);
});

test("a `:` more than 1024 characters after its key starts leaves the key where it is", () => {
  const spaced = (key: string, spaces: number): string => nest("[", key + " ".repeat(spaces) + ": v", "]", 63);
  assert.equal(scanProblem(spaced("[{a: x}]", 1016)), ` near line 1, column 64: ${NESTING}`);
  assert.equal(scanProblem(spaced("[{a: x}]", 1017)), ` near line 1, column 65: ${NESTING}`);
  assert.equal(scanProblem(nest("[", "[{a: " + x(1100) + "}]: v", "]", 63)), ` near line 1, column 65: ${NESTING}`);
  // The window counts code points: 507 + 517 is 1024 of them, in 1524 UTF-16 units.
  assert.equal(scanProblem(spaced("[{a: " + face(500) + "}]", 517)), ` near line 1, column 64: ${NESTING}`);
  assert.equal(scanProblem(spaced("[{a: " + face(500) + "}]", 518)), ` near line 1, column 65: ${NESTING}`);
});

test("js-yaml stopping inside a key that holds a refusal: the refusal is reported, not js-yaml's error", () => {
  // js-yaml refuses a list of lists as a key, after the scan met the 65th level inside it.
  assert.equal(scanProblem(nest("[", "[[x]]: v", "]", 63)), ` near line 1, column 64: ${NESTING}`);
});

test("%TAG is refused at the document's first directive: first document, empty document, later document", () => {
  assert.equal(scanProblem("%TAG ! tag:x,2000:\n---\n- a\n"), ` near line 1, column 1: ${TAG}`);
  assert.equal(scanProblem("%TAG ! tag:x,2000:\n---\n"), ` near line 1, column 1: ${TAG}`);
  assert.equal(scanProblem("- a\n...\n%TAG ! tag:x,2000:\n---\n- b\n"), ` near line 3, column 1: ${TAG}`);
  assert.equal(scanProblem("# c\n%YAML 1.2\n%TAG ! tag:x,2000:\n---\n- a\n"), ` near line 2, column 1: ${TAG}`);
  const secondDocument = "%YAML 1.2\n---\n- a\n...\n%TAG ! tag:x,2000:\n---\n- b\n";
  assert.equal(scanProblem(secondDocument), ` near line 5, column 1: ${TAG}`);
});

test("text counts across documents", () => {
  assert.equal(scanProblem("- " + x(40000) + "\n---\n- " + x(25537) + "\n"), ` near line 3, column 3: ${TEXT}`);
  // At the bound the scan admits it; the single-document rule is the real load's.
  const atBound = "- " + x(40000) + "\n---\n- " + x(25536) + "\n";
  assert.equal(scanNewPolicyYaml(atBound), null);
  assert.ok(caught(() => scanPolicyYaml(atBound)) instanceof YAMLException);
});

test("warning form: a js-yaml error gives its reason at its position, never its message or snippet", () => {
  const parseError = caught(() => yamlLoad("- [a\n"));
  assert.equal(
    policyYamlProblem(parseError),
    " near line 2, column 1: unexpected end of the stream within a flow collection",
  );
  const noMark = caught(() => yamlLoad("- a\n---\n- b\n"));
  assert.equal(policyYamlProblem(noMark), ": expected a single document in the stream, but found more");
  assert.equal(policyYamlProblem(new TypeError("bad thing\nsecond line")), ": TypeError: bad thing");
});

test("warning form: lines and columns follow the library's reader", () => {
  const breaks = "a\r\nb\u0085c\u2028d\u2029e\rf\ufeff x";
  assert.equal(policyYamlProblem(yamlError("p", breaks, breaks.indexOf("x"))), " near line 6, column 3: p");
  const astral = "- " + face(2) + " x\n";
  assert.equal(policyYamlProblem(yamlError("p", astral, 6)), " near line 1, column 5: p");
});

test("warning form: a problem past 300 code points is cut without splitting a surrogate pair", () => {
  const astral = "- " + face(2) + " x\n";
  assert.equal(policyYamlProblem(yamlError("r" + face(299), astral, 6)), " near line 1, column 5: r" + face(299));
  assert.equal(
    policyYamlProblem(yamlError("r" + face(300), astral, 6)),
    " near line 1, column 5: r" + face(299) + "...",
  );
});

test("warning form: characters that are not printable are escaped", () => {
  const thrown = caught(() => scanPolicyYaml("- *a\u200bb\n"));
  assert.ok(thrown instanceof YAMLException);
  assert.equal(policyYamlProblem(thrown), ' near line 1, column 7: unidentified alias "a\\u200bb"');
});

test("warning form: hidden characters take the plugin's \\u escapes, a log-only form", () => {
  // Not the library's form: Python writes \x7f, \x85 and \U000e0041 here.
  assert.equal(escapeControlChars("a\x7fb\x85c\u{e0041}d"), "a\\u007fb\\u0085c\\u{e0041}d");
});

/** js-yaml's listener calls on the scan's schema, with the state fields the scan reads. */
function listenerShape(text: string): string[] {
  const rows: string[] = [];
  const schema = new Schema({
    explicit: (["scalar", "sequence", "mapping"] as const).map((kind) => new Type("", { kind, multi: true })),
  });
  const listener = (event: string, raw: State): void => {
    const s = raw as unknown as Record<string, unknown>;
    rows.push(
      event === "open"
        ? `open ${s.depth} ${s.position} ${s.line} ${s.anchor} ${Object.keys(s.tagMap as object).join("|")}`
        : `close ${s.depth} ${s.position} ${s.line} ${s.kind} ${s.anchor} ${JSON.stringify(s.result)}`,
    );
  };
  yamlLoad(text, { schema, json: true, listener });
  return rows;
}

test("event-shape canary: js-yaml's listener calls keep the shapes the scan relies on", () => {
  // Recorded from js-yaml 4.3.2. A change here means the scan's frame rules
  // need a fresh look before the new js-yaml is taken.
  const shapes: Record<string, string[]> = {
    "- a\n- &b c\n": [
      "open 1 0 0 undefined ",
      "open 2 2 0 null ",
      "open 3 2 0 null ",
      'close 3 3 0 scalar null "a"',
      'close 2 3 0 scalar null "a"',
      "open 2 6 1 null ",
      "open 3 6 1 null ",
      'close 3 10 1 scalar b "c"',
      'close 2 10 1 scalar b "c"',
      'close 1 11 2 sequence null ["a","c"]',
    ],
    "k: v\n": [
      "open 1 0 0 undefined ",
      "open 2 0 0 null ",
      'close 2 1 0 scalar null "k"',
      "open 2 2 0 null ",
      'close 2 4 0 scalar null "v"',
      'close 1 5 1 mapping null {"k":"v"}',
    ],
    "[a, b: c]\n": [
      "open 1 0 0 undefined ",
      "open 2 0 0 null ",
      "open 3 1 0 null ",
      'close 3 2 0 scalar null "a"',
      "open 3 4 0 null ",
      'close 3 5 0 scalar null "b"',
      "open 3 7 0 null ",
      'close 3 8 0 scalar null "c"',
      'close 2 9 0 sequence null ["a",{"b":"c"}]',
      'close 1 9 0 sequence null ["a",{"b":"c"}]',
    ],
    "- &a x\n- *a\n": [
      "open 1 0 0 undefined ",
      "open 2 2 0 null ",
      "open 3 2 0 null ",
      'close 3 6 0 scalar a "x"',
      'close 2 6 0 scalar a "x"',
      "open 2 9 1 a ",
      "open 3 9 1 null ",
      'close 3 12 2 null null "x"',
      'close 2 12 2 null null "x"',
      'close 1 12 2 sequence null ["x","x"]',
    ],
    "%TAG ! tag:x,2000:\n---\n- a\n": [
      "open 1 23 2 undefined !",
      "open 2 25 2 null !",
      "open 3 25 2 null !",
      'close 3 26 2 scalar null "a"',
      'close 2 26 2 scalar null "a"',
      'close 1 27 3 sequence null ["a"]',
    ],
  };
  for (const [body, rows] of Object.entries(shapes)) assert.deepEqual(listenerShape(body), rows, body);
});

test("the scan module loads nothing but js-yaml, so the hook client's lazy policy import stays small", () => {
  const built = readFileSync(new URL("../policy_scan.js", import.meta.url), "utf8");
  const specifiers = [...built.matchAll(/\bimport\b[^"';]*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/g)].map(
    (match) => match[1] ?? match[2],
  );
  assert.deepEqual([...new Set(specifiers)], ["js-yaml"]);
});
