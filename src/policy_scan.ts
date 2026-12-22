/**
 * The policy pre-scan: refuse a policy body the library's Python coordinator
 * refuses, with its problem text and mark, before anything is built from it.
 *
 * Python reads a body's parser events first and loads only a body that keeps
 * four rules: no alias of a list or mapping, no %TAG directive, collections at
 * most 64 deep, and at most 65536 characters of text with each alias written
 * out (keys and non-string scalars count as their source text). Here a first
 * js-yaml pass, on a schema that keeps every scalar as its processed source
 * text, applies the same rules from its `listener`, so the real load (the
 * caller's second pass) runs only on a body the rules admit.
 *
 * js-yaml opens a listener frame per call into its node reader, not per YAML
 * node: every block-sequence entry and the first key of every block mapping
 * open a speculative key frame, and a pair inside a flow list opens none. So
 * the scan classifies each frame before it counts text or a level; see
 * `PolicyEventScan`. Python's parser also reads up to 1024 characters ahead
 * for a key's `:` and opens the mapping first, so a refusal met inside a key
 * waits for that `:` or the window's end, and the earliest one is reported;
 * a second alias of a list or mapping ends the wait.
 * Imports only js-yaml, so the hook client's lazy policy import stays small.
 */
import { load, Schema, Type, YAMLException, type EventType, type Mark, type State } from "js-yaml";

const MAX_TEXT_CHARS = 64 * 1024;
const MAX_NESTING = 64;
/** Code points of a name a refusal, a record or a warning quotes whole; past it, the head and the length. */
export const EXCERPT_CHARS = 200;
const PROBLEM_CHARS = 300;
/** How far past a key's start the library's parser looks for its `:`. */
const KEY_WINDOW = 1024;

const TEXT_PROBLEM = `the text it holds, aliases written out, is longer than ${MAX_TEXT_CHARS} characters`;
const NESTING_PROBLEM = `collections nest deeper than ${MAX_NESTING} levels`;
const TAG_PROBLEM = "a %TAG directive is not allowed in a policy file";

/** A body the scan refuses: the problem, and where in js-yaml's input the refused node starts. */
export class PolicyScanRefusal extends Error {
  constructor(
    readonly problem: string,
    /** 0-based UTF-16 offset into `input`. */
    readonly position: number,
    /** The text js-yaml read: a leading BOM removed, a final line break added. */
    readonly input: string,
  ) {
    super(problem);
    this.name = "PolicyScanRefusal";
  }
}

/**
 * The loader's scan, also for the writer's read of the existing file: the
 * refusal, or null when the scan admits `text`. A js-yaml error is rethrown
 * unchanged, the real load would stop on it too, unless a refusal met before
 * it was still waiting on a key's `:`: then that refusal is the answer.
 */
export function scanPolicyYaml(text: string): PolicyScanRefusal | null {
  const scan = new PolicyEventScan();
  try {
    // json: the scan schema keeps keys as source text, so `"~"` and `~` would
    // collide here although the real load keeps them apart.
    load(text, { schema: SCAN_SCHEMA, json: true, listener: scan.listener });
  } catch (err) {
    if (err instanceof PolicyScanRefusal) return err;
    const held = err instanceof YAMLException ? scan.heldRefusal() : null;
    if (held !== null) return held;
    throw err;
  }
  return null;
}

/**
 * The writer's scan of the content it would write: the refusal, or null when
 * the scan admits it or the parser stops first (the round trip that follows
 * reports that), as the library's `policy_scan_problem` answers.
 */
export function scanNewPolicyYaml(text: string): PolicyScanRefusal | null {
  try {
    return scanPolicyYaml(text);
  } catch (err) {
    if (err instanceof YAMLException) return null;
    throw err;
  }
}

/**
 * Where and why a policy body did not load, in the library's form:
 * ` near line L, column C: <problem>`, or `: <problem>` with no mark. A
 * js-yaml error gives its reason at its position, never its message or source
 * snippet; the problem is cut to 300 code points and hidden characters escaped.
 */
export function policyYamlProblem(err: unknown): string {
  const { problem, mark } = describeFailure(err);
  const where = mark === null ? "" : ` near line ${mark.line}, column ${mark.column}`;
  return `${where}: ${escapeControlChars(boundedProblem(problem))}`;
}

/**
 * Characters a refusal must never print raw: controls (Cc), format characters
 * (Cf: zero-width, bidi marks, embeddings and isolates, the Arabic letter mark,
 * soft hyphen, BOM, tags), and line/paragraph separators. By category rather
 * than by list, so a format character nobody listed is still caught; the tag
 * block is named because its unassigned code points are Cn, not Cf.
 */
const HIDDEN_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]/u;

/**
 * Both CLIs print the refusal to a terminal, and the parser's reason quotes
 * file content that could make the printed line read differently from what it
 * is. Iterates by code point: a tag character is two UTF-16 units.
 */
export function escapeControlChars(text: string): string {
  let out = "";
  for (const c of text) {
    out += HIDDEN_CHAR.test(c) ? escapeCodePoint(c.codePointAt(0)!) : c;
  }
  return out;
}

/** `\uXXXX`, or `\u{...}` for a code point outside the BMP. */
function escapeCodePoint(code: number): string {
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
}

// ----------------------------------------------------------------------
// The scan
// ----------------------------------------------------------------------

// Catch-all types for every tag and no implicit types: a scalar stays its
// processed source text (what PyYAML's event carries), no merge runs, and the
// pass accepts any tag on any node, as PyYAML's parser does.
const SCAN_SCHEMA = new Schema({
  explicit: (["scalar", "sequence", "mapping"] as const).map((kind) => new Type("", { kind, multi: true })),
});

/** The js-yaml loader state the scan reads; its typings declare none of these fields. */
interface LoaderState {
  readonly input: string;
  readonly position: number;
  readonly line: number;
  readonly kind: string | null;
  readonly result: unknown;
  readonly anchor: string | null | undefined;
  readonly tagMap: Record<string, string>;
}

/**
 * A frame's part in the YAML structure. "open": nothing seen yet. "pending":
 * its first child opened where its own content starts, so the child is
 * js-yaml's first-key attempt and the frame is a block mapping or only wraps
 * the child. "settled": that child closed with no `:` after it, so the frame
 * wraps the child or reads its own scalar. "collection": a level.
 */
type Role = "open" | "pending" | "settled" | "collection";

/**
 * A node that may yet be a mapping's first key. The library's parser looks up
 * to 1024 characters ahead for a key's `:` and opens the mapping before the
 * key, so everything in the key sits a level deeper there than js-yaml shows
 * until the `:` arrives.
 */
interface KeyContext {
  /** Where the key starts; the window for its `:` counts from here. */
  readonly start: number;
  /** Per level, where the first collection met inside the key at that level starts. */
  readonly firstAt: Map<number, number>;
}

/** The entry a flow list is reading; a `?` or `:` makes it a single-pair mapping, one level deeper. */
interface FlowEntry {
  readonly key: KeyContext;
  pairLevel: number | null;
}

interface HeldRefusal {
  readonly problem: string;
  readonly position: number;
}

interface Frame {
  /** Where the node's event starts: its first property, else its content. */
  readonly start: number;
  /** Its first content character, after any properties. */
  readonly content: number;
  readonly line: number;
  /** The collection level this frame sits in. */
  readonly base: number;
  role: Role;
  level: number;
  /** js-yaml's anchor as the first child opens: this frame's own, not yet reset. */
  anchor: string | null;
  children: number;
  lastKind: string | null;
  lastResult: unknown;
  lastClose: number;
  /** A pending frame: its first child, which is its first key if it becomes a mapping. */
  key: KeyContext | null;
  /** A flow list: the entry being read. */
  entry: FlowEntry | null;
}

/**
 * The library's event rules over js-yaml's open/close calls. Counters and the
 * anchor sets run across documents, as the library's do. A refusal is thrown
 * at the call where the rule is crossed, unless a key around it may still
 * become a mapping's within the library's window: the mapping would then come
 * first, a level up, so the refusal waits for the key's `:` or the window's end.
 */
class PolicyEventScan {
  private input = "";
  private position = 0;
  private readonly frames: Frame[] = [];
  private textChars = 0;
  /** A name that ever anchored a collection stays refused, even after a scalar takes it. */
  private readonly collectionNames = new Set<string>();
  private readonly anchoredChars = new Map<string, number>();
  private documentEnd = 0;
  private held: HeldRefusal | null = null;

  readonly listener = (event: EventType, state: State): void => {
    const loader = state as unknown as LoaderState;
    this.input = loader.input;
    this.position = loader.position;
    if (event === "open") this.open(loader);
    else this.close(loader);
    this.release();
  };

  /** The refusal still waiting on a key, for a pass js-yaml stopped first. */
  heldRefusal(): PolicyScanRefusal | null {
    return this.held === null ? null : new PolicyScanRefusal(this.held.problem, this.held.position, this.input);
  }

  private open(state: LoaderState): void {
    const start = skipSeparation(this.input, state.position);
    const parent = this.frames.at(-1);
    if (parent === undefined) this.checkDirectives(state);
    else this.childOpens(parent, state, start);
    this.frames.push({
      start,
      content: skipProperties(this.input, start),
      line: state.line,
      base: parent === undefined ? 0 : childBase(parent),
      role: "open",
      level: 0,
      anchor: null,
      children: 0,
      lastKind: null,
      lastResult: null,
      lastClose: start,
      key: null,
      entry: null,
    });
  }

  private close(state: LoaderState): void {
    const frame = this.frames.pop() as Frame;
    const parent = this.frames.at(-1);
    // A collection key is classified before its pending parent becomes a
    // mapping, so the mapping's re-check sees the key's level.
    if (frame.role === "open" && isCollectionKind(state.kind)) this.classify(frame, parent, state.anchor ?? null);
    if (parent?.role === "pending") this.settle(parent, frame, state);
    this.closeNode(frame, state, parent);
    if (parent === undefined) {
      this.documentEnd = state.position;
    } else {
      parent.lastKind = state.kind;
      parent.lastResult = state.result;
      parent.lastClose = state.position;
    }
  }

  /** %TAG lands in js-yaml's per-document tag map before the document's root opens, even an empty one. */
  private checkDirectives(state: LoaderState): void {
    if (Object.keys(state.tagMap).length > 0) this.refuse(TAG_PROBLEM, directiveStart(this.input, this.documentEnd));
  }

  private childOpens(parent: Frame, state: LoaderState, childStart: number): void {
    const gapStart = parent.children === 0 ? parent.content + 1 : parent.lastClose;
    if (parent.children === 0) this.firstChildOpens(parent, state, childStart);
    // A second child of a settled frame means js-yaml read a mapping after all.
    else if (parent.role === "settled") this.promote(parent);
    if (parent.role === "collection" && this.input[parent.content] === "[") {
      this.flowEntryOpens(parent, lexGap(this.input, gapStart, state.position), childStart);
    }
    parent.children += 1;
  }

  private firstChildOpens(parent: Frame, state: LoaderState, childStart: number): void {
    parent.anchor = state.anchor ?? null;
    if (state.position === parent.content || state.position === parent.start) {
      parent.role = "pending";
      parent.key = newKey(childStart);
    } else {
      this.classify(parent, this.frames.at(-2), parent.anchor);
    }
  }

  /** The first key of a pending frame closed: a `:` after it on its line makes the frame a mapping. */
  private settle(parent: Frame, child: Frame, state: LoaderState): void {
    const key = parent.key as KeyContext;
    const colon = state.line === child.line ? colonAt(this.input, state.position) : -1;
    parent.key = null;
    if (colon < 0) {
      parent.role = "settled";
    } else {
      this.promote(parent);
      this.keyMeetsColon(key, colon);
    }
  }

  private classify(frame: Frame, parent: Frame | undefined, anchor: string | null): void {
    frame.role = "collection";
    frame.level = frame.base + 1;
    this.enterLevel(frame.level, markFor(frame, parent), frame.start);
    this.nameCollection(anchor);
    // An unsettled parent's anchor names this collection, or the mapping the parent becomes.
    if (isUnsettled(parent)) this.nameCollection(parent.anchor);
  }

  private promote(frame: Frame): void {
    frame.role = "collection";
    frame.level = frame.base + 1;
    this.enterLevel(frame.level, frame.start, frame.start);
    this.nameCollection(frame.anchor);
  }

  /** In a flow list, a `?` before an entry or a `:` after its key makes the entry a pair mapping. */
  private flowEntryOpens(list: Frame, gap: Gap, childStart: number): void {
    const entry = list.entry;
    if (list.children === 0 || gap.comma) {
      list.entry = { key: newKey(childStart), pairLevel: null };
      if (gap.question >= 0) this.openPair(list.entry, list.level + 1, gap.question);
    } else if (gap.colon >= 0 && entry !== null && entry.pairLevel === null) {
      this.openPair(entry, list.level + 1, entry.key.start);
      this.keyMeetsColon(entry.key, gap.colon);
    }
  }

  private openPair(entry: FlowEntry, level: number, at: number): void {
    entry.pairLevel = level;
    this.enterLevel(level, at, at);
  }

  /**
   * A key's `:` arrived. Within the window the library's parser opened the
   * mapping first, so each collection in the key is checked a level deeper.
   * Past it, that parser stops at this `:` instead, after any refusal held so far.
   */
  private keyMeetsColon(key: KeyContext, colon: number): void {
    if (this.held !== null && !withinKeyWindow(this.input, key.start, colon)) this.throwHeld(this.held);
    for (const [level, at] of key.firstAt) this.enterLevel(level + 1, at, at);
  }

  /** Refuses past the bound, and records the level in every key still open around it. */
  private enterLevel(level: number, mark: number, start: number): void {
    if (level > MAX_NESTING) this.refuse(NESTING_PROBLEM, mark);
    for (const key of this.openKeys()) {
      const first = key.firstAt.get(level);
      if (first === undefined || start < first) key.firstAt.set(level, start);
    }
  }

  /** The keys around the current node that may still become a mapping's first key. */
  private openKeys(): KeyContext[] {
    return this.frames.flatMap((frame) => {
      if (frame.key !== null) return [frame.key];
      return frame.entry !== null && frame.entry.pairLevel === null ? [frame.entry.key] : [];
    });
  }

  private nameCollection(name: string | null): void {
    if (name !== null) this.collectionNames.add(name);
  }

  private closeNode(frame: Frame, state: LoaderState, parent: Frame | undefined): void {
    const anchor = state.anchor ?? null;
    if (isCollectionKind(state.kind)) {
      this.nameCollection(anchor);
      return;
    }
    const chars = textLength(state.result);
    // A wrapper closes with its one child's node, which the child already counted.
    const wraps = frame.role === "settled" && frame.children === 1 && frame.lastKind === state.kind;
    if (!(wraps && frame.lastResult === state.result)) {
      const mark = markFor(frame, parent);
      if (!isLeafAlias(this.input, frame, state)) this.count(chars, mark);
      else this.seeAlias(aliasName(this.input, frame.content), state.result, mark);
    }
    if (anchor !== null) this.anchoredChars.set(anchor, chars);
  }

  /**
   * An alias of a list or mapping met while a refusal waits on a key ends the
   * pass: the file is refused either way, so the pass reads no further into it.
   */
  private seeAlias(name: string, target: unknown, mark: number): void {
    if (this.collectionNames.has(name) || (typeof target === "object" && target !== null)) {
      const heldBefore = this.held;
      this.refuse(`*${policyExcerpt(name)} aliases a list or mapping`, mark);
      if (heldBefore !== null) this.throwHeld(this.held ?? heldBefore);
    }
    this.count(this.anchoredChars.get(name) ?? 0, mark);
  }

  private count(chars: number, mark: number): void {
    this.textChars += chars;
    if (this.textChars > MAX_TEXT_CHARS) this.refuse(TEXT_PROBLEM, mark);
  }

  /**
   * Keeps the earliest refusal. At one position a mapping's level wins: the
   * library's parser opens the mapping before reading its key.
   */
  private refuse(problem: string, position: number): void {
    const held = this.held;
    if (held === null || position < held.position || (position === held.position && problem === NESTING_PROBLEM)) {
      this.held = { problem, position };
    }
  }

  /** Throws the held refusal once no key open around it can still become a mapping's within the window. */
  private release(): void {
    const held = this.held;
    if (held === null) return;
    const waits = (key: KeyContext): boolean =>
      key.start <= held.position && withinKeyWindow(this.input, key.start, this.position);
    if (!this.openKeys().some(waits)) this.throwHeld(held);
  }

  private throwHeld(held: HeldRefusal): never {
    throw new PolicyScanRefusal(held.problem, held.position, this.input);
  }
}

function newKey(start: number): KeyContext {
  return { start, firstAt: new Map() };
}

function isCollectionKind(kind: string | null): boolean {
  return kind === "sequence" || kind === "mapping";
}

function isUnsettled(frame: Frame | undefined): frame is Frame {
  return frame?.role === "pending" || frame?.role === "settled";
}

/** An unsettled parent's properties sit before its one child: the library's event for the child starts there. */
function markFor(frame: Frame, parent: Frame | undefined): number {
  return isUnsettled(parent) ? parent.start : frame.start;
}

function childBase(parent: Frame): number {
  return parent.role === "collection" ? (parent.entry?.pairLevel ?? parent.level) : parent.base;
}

function textLength(value: unknown): number {
  return typeof value === "string" ? codePointLength(value) : 0;
}

/** A frame that read `*name` itself; an empty value that only skipped to a sibling's `*` did not. */
function isLeafAlias(input: string, frame: Frame, state: LoaderState): boolean {
  if (frame.children !== 0 || state.kind !== null || input[frame.content] !== "*") return false;
  return state.position >= nameEnd(input, frame.content);
}

function aliasName(input: string, at: number): string {
  return input.slice(at + 1, nameEnd(input, at));
}

// ----------------------------------------------------------------------
// Reading js-yaml's input the way js-yaml does
// ----------------------------------------------------------------------

/** Spaces, tabs, `#` comments and line breaks, as js-yaml's skipSeparationSpace skips them. */
function skipSeparation(input: string, at: number): number {
  let i = at;
  for (;;) {
    while (input[i] === " " || input[i] === "\t") i += 1;
    if (input[i] === "#") i = lineEnd(input, i);
    if (input[i] !== "\n" && input[i] !== "\r") return i;
    i += input[i] === "\r" && input[i + 1] === "\n" ? 2 : 1;
  }
}

function lineEnd(input: string, at: number): number {
  let i = at;
  while (i < input.length && input[i] !== "\n" && input[i] !== "\r" && input[i] !== "\0") i += 1;
  return i;
}

/**
 * Past a node's tag and anchor properties, as composeNode reads them: after a
 * line break, a second tag or anchor belongs to the first key of a nested mapping.
 */
function skipProperties(input: string, start: number): number {
  let at = start;
  const seen = { tag: false, anchor: false, lineBreak: false };
  for (;;) {
    const ch = input[at];
    if (seen.lineBreak && ((ch === "!" && seen.tag) || (ch === "&" && seen.anchor))) return at;
    if (ch === "!") seen.tag = true;
    else if (ch === "&") seen.anchor = true;
    else return at;
    const end = ch === "!" ? tagEnd(input, at) : nameEnd(input, at);
    at = skipSeparation(input, end);
    if (hasLineBreak(input, end, at)) seen.lineBreak = true;
  }
}

function tagEnd(input: string, at: number): number {
  if (input[at + 1] === "<") {
    const close = input.indexOf(">", at + 2);
    return close < 0 ? input.length : close + 1;
  }
  let i = at + 1;
  while (i < input.length && !isWsOrEol(input[i]) && input[i] !== "\0") i += 1;
  return i;
}

/** The end of an anchor or alias name, by js-yaml's rule: up to whitespace or a flow indicator. */
function nameEnd(input: string, at: number): number {
  let i = at + 1;
  while (i < input.length && !isWsOrEol(input[i]) && !",[]{}\0".includes(input[i] as string)) i += 1;
  return i;
}

function isWsOrEol(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function hasLineBreak(input: string, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) if (input[i] === "\n" || input[i] === "\r") return true;
  return false;
}

/** js-yaml's own test after a first key: spaces or tabs, then `:`. Where the `:` is, or -1. */
function colonAt(input: string, at: number): number {
  let i = at;
  while (input[i] === " " || input[i] === "\t") i += 1;
  return input[i] === ":" ? i : -1;
}

/** Whether `to` is at most 1024 code points past `from`: the library's parser looks no further for a key's `:`. */
function withinKeyWindow(input: string, from: number, to: number): boolean {
  if (to - from <= KEY_WINDOW) return true;
  return to - from <= 2 * KEY_WINDOW && codePointLength(input.slice(from, to)) <= KEY_WINDOW;
}

interface Gap {
  comma: boolean;
  colon: number;
  question: number;
}

/** The indicators js-yaml consumed between two entries of a flow list; `#` starts a comment there. */
function lexGap(input: string, from: number, to: number): Gap {
  const gap: Gap = { comma: false, colon: -1, question: -1 };
  for (let i = from; i < to; i += 1) {
    const ch = input[i];
    if (ch === "#") i = lineEnd(input, i) - 1;
    else if (ch === ",") gap.comma = true;
    else if (ch === ":") gap.colon = i;
    else if (ch === "?") gap.question = i;
  }
  return gap;
}

/** A document's first directive: the first `%` that starts a line after the previous document. */
function directiveStart(input: string, from: number): number {
  for (let i = from; i < input.length; i += 1) {
    if (input[i] === "%" && (i === 0 || input[i - 1] === "\n" || input[i - 1] === "\r")) return i;
  }
  return from;
}

// ----------------------------------------------------------------------
// Python's counting: code points, its marks, its excerpts
// ----------------------------------------------------------------------

function describeFailure(err: unknown): { problem: string; mark: { line: number; column: number } | null } {
  if (err instanceof PolicyScanRefusal) return { problem: err.problem, mark: pythonMark(err.input, err.position) };
  if (err instanceof YAMLException) {
    const mark = err.mark as Mark | undefined;
    return { problem: err.reason ?? "", mark: mark === undefined ? null : pythonMark(mark.buffer, mark.position) };
  }
  // The library names an error that is not a parser's by its type and first line.
  if (err instanceof Error) return { problem: `${err.name}: ${firstLine(err.message)}`, mark: null };
  return { problem: "unknown error", mark: null };
}

/** The line breaks Python's `str.splitlines` splits on. */
const LINE_BREAKS = new Set(["\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"]);

function firstLine(text: string): string {
  let end = 0;
  while (end < text.length && !LINE_BREAKS.has(text[end] as string)) end += 1;
  return text.slice(0, end);
}

/**
 * 1-based line and column of `position` as PyYAML's reader counts them: in
 * code points, with NEL, LS and PS as line breaks too, and a BOM taking no column.
 */
function pythonMark(input: string, position: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < position; i += unitWidth(input, i)) {
    const code = input.codePointAt(i)!;
    if (isPythonBreak(code, input.charCodeAt(i + 1))) {
      line += 1;
      column = 1;
    } else if (code !== 0xfeff) {
      column += 1;
    }
  }
  return { line, column };
}

function isPythonBreak(code: number, next: number): boolean {
  return code === 0x0a || code === 0x85 || code === 0x2028 || code === 0x2029 || (code === 0x0d && next !== 0x0a);
}

/** 2 at a surrogate pair, else 1: Python's `len` counts a pair once and a lone surrogate once. */
function unitWidth(text: string, at: number): number {
  const unit = text.charCodeAt(at);
  const next = text.charCodeAt(at + 1);
  return unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
}

export function codePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += unitWidth(text, i)) count += 1;
  return count;
}

/** The first `limit` code points of `text`, never half a surrogate pair. */
export function codePointHead(text: string, limit: number): string {
  let end = 0;
  for (let n = 0; n < limit && end < text.length; n += 1) end += unitWidth(text, end);
  return text.slice(0, end);
}

/** A name as the library's refusal quotes it: whole up to 200 code points, else its head and length. */
export function policyExcerpt(name: string): string {
  const length = codePointLength(name);
  return length <= EXCERPT_CHARS ? name : `${codePointHead(name, EXCERPT_CHARS)}... (${length} characters in all)`;
}

function boundedProblem(problem: string): string {
  return codePointLength(problem) > PROBLEM_CHARS ? `${codePointHead(problem, PROBLEM_CHARS)}...` : problem;
}
