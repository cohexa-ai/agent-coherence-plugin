/**
 * Unit 1 — registry.commitCas conflict semantics (zero-Python plan).
 *
 * The WIN / version_mismatch / other_holder / corruption outcomes are the
 * Python-parity contract (sqlite_registry.commit_cas + service D4
 * preconditions). Structurally-unreachable-on-Node reasons
 * (caller_in_transient_state, stale_read_generation) are documented in
 * registry.ts — no test can produce them here by construction.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoherenceError } from "../coherence_error.js";
import { ArtifactRegistry, type CasConflictReason } from "../registry.js";
import { MESIState } from "../states.js";

function makeRegistry(): { registry: ArtifactRegistry; cleanup: () => void } {
  const tmp = mkdtempSync(join(tmpdir(), "cas-test-"));
  const registry = new ArtifactRegistry(join(tmp, "state.db"));
  return {
    registry,
    cleanup: () => {
      registry.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

const AGENT_A = "a".repeat(32);
const AGENT_B = "b".repeat(32);
const HASH_1 = "1".repeat(64);
const HASH_2 = "2".repeat(64);

test("commitCas WIN: matching version, no peer holder → version+1, committer SHARED", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    const out = registry.commitCas(id, AGENT_A, 1, HASH_2, 100);
    assert.equal(out.kind, "win");
    if (out.kind !== "win") return;
    assert.equal(out.artifact.version, 2);
    assert.equal(out.artifact.content_hash, HASH_2);
    assert.equal(out.artifact.last_writer_id, AGENT_A);
    assert.deepEqual(out.invalidatedPeers, []);
    // OCC committer ends SHARED (never MODIFIED — it holds no grant).
    assert.equal(registry.getAgentState(id, AGENT_A), MESIState.SHARED);
  } finally {
    cleanup();
  }
});

test("commitCas WIN invalidates SHARED peers and queues them no notice", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    registry.grantShared(id, AGENT_B, 50);
    const out = registry.commitCas(id, AGENT_A, 1, HASH_2, 100);
    assert.equal(out.kind, "win");
    if (out.kind !== "win") return;
    assert.deepEqual(out.invalidatedPeers, [AGENT_B]);
    assert.equal(registry.getAgentState(id, AGENT_B), MESIState.INVALID);
    // A reader held no write grant to lose, so it gets no revoked-grant
    // notice; its next read is warned stale instead (#163, as in Python).
    assert.deepEqual(registry.popPendingNoticesForAgent(AGENT_B), []);
  } finally {
    cleanup();
  }
});

test("a conflict's reasons are these four words", () => {
  // The type decides the keys: a word it lacks, or one missing here, does not compile.
  const reasons: Record<CasConflictReason, true> = {
    version_mismatch: true,
    other_holder: true,
    epoch_stale: true,
    epoch_required: true,
  };
  assert.deepEqual(Object.keys(reasons), ["version_mismatch", "other_holder", "epoch_stale", "epoch_required"]);
});

test("commitCas version_mismatch: expected < current → conflict, NO mutation", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    // A wins at v1→v2; B (read at v1) loses.
    assert.equal(registry.commitCas(id, AGENT_A, 1, HASH_2, 100).kind, "win");
    const out = registry.commitCas(id, AGENT_B, 1, HASH_1, 101);
    assert.deepEqual(out, { kind: "conflict", reason: "version_mismatch", currentVersion: 2 });
    // No mutation: version + last_writer unchanged, B not transitioned.
    const artifact = registry.getArtifactById(id)!;
    assert.equal(artifact.version, 2);
    assert.equal(artifact.last_writer_id, AGENT_A);
    assert.equal(registry.getAgentState(id, AGENT_B), null);
  } finally {
    cleanup();
  }
});

test("commitCas other_holder: version matches but a peer holds EXCLUSIVE → conflict, NO mutation", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    registry.acquireExclusive(id, AGENT_B, 60);
    const out = registry.commitCas(id, AGENT_A, 1, HASH_2, 100);
    assert.deepEqual(out, { kind: "conflict", reason: "other_holder", currentVersion: 1 });
    assert.equal(registry.getArtifactById(id)!.version, 1);
    assert.equal(registry.getAgentState(id, AGENT_B), MESIState.EXCLUSIVE);
  } finally {
    cleanup();
  }
});

test("commitCas corruption: expected > current → corruption outcome, NO mutation", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    const out = registry.commitCas(id, AGENT_A, 7, HASH_2, 100);
    assert.deepEqual(out, { kind: "corruption", currentVersion: 1 });
    assert.equal(registry.getArtifactById(id)!.version, 1);
  } finally {
    cleanup();
  }
});

test("commitCas rejects an EXCLUSIVE caller (D4: use commit()) — throws, NO mutation", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    registry.acquireExclusive(id, AGENT_A, 60);
    // A CoherenceError, so the hook answers its raw reason, not the failure envelope (#214).
    assert.throws(
      () => registry.commitCas(id, AGENT_A, 1, HASH_2, 100),
      (err: unknown) =>
        err instanceof CoherenceError && /commit_cas_not_allowed.*occ_is_shared_or_invalid_only/.test(err.message),
    );
    assert.equal(registry.getArtifactById(id)!.version, 1);
    assert.equal(registry.getAgentState(id, AGENT_A), MESIState.EXCLUSIVE);
  } finally {
    cleanup();
  }
});

test("commit by a holder a peer preempted throws a CoherenceError, NO mutation (#214)", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    registry.acquireExclusive(id, AGENT_A, 60);
    registry.acquireExclusive(id, AGENT_B, 61);
    assert.throws(
      () => registry.commit(id, AGENT_A, HASH_2, 100, null),
      (err: unknown) => err instanceof CoherenceError && /^commit_not_allowed: agent=/.test(err.message),
    );
    assert.equal(registry.getArtifactById(id)!.version, 1);
  } finally {
    cleanup();
  }
});

test("commitCas admits an INVALID caller (parity: Python D4 allows S and I)", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    // B acquires E (A → would-be INVALID victim), then B releases without commit.
    registry.grantShared(id, AGENT_A, 40);
    registry.acquireExclusive(id, AGENT_B, 60);
    registry.releaseToReader(id, AGENT_B, 70);
    // A is INVALID, version unchanged, no M/E holder → Python admits: WIN.
    assert.equal(registry.getAgentState(id, AGENT_A), MESIState.INVALID);
    const out = registry.commitCas(id, AGENT_A, 1, HASH_2, 100);
    assert.equal(out.kind, "win");
    assert.equal(registry.getAgentState(id, AGENT_A), MESIState.SHARED);
  } finally {
    cleanup();
  }
});

test("commitCas missing artifact → throws, and not as a refusal", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    // Python raises KeyError here, which answers the failure envelope (#214).
    assert.throws(
      () => registry.commitCas("f".repeat(32), AGENT_A, 1, HASH_2, 100),
      (err: unknown) => err instanceof Error && !(err instanceof CoherenceError) && /not registered/.test(err.message),
    );
  } finally {
    cleanup();
  }
});

test("commitCas serialized: two OCC writers on one version — exactly one wins", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    const id = registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    const first = registry.commitCas(id, AGENT_A, 1, HASH_2, 100);
    const second = registry.commitCas(id, AGENT_B, 1, HASH_1, 100);
    assert.equal(first.kind, "win");
    assert.deepEqual(second, { kind: "conflict", reason: "version_mismatch", currentVersion: 2 });
  } finally {
    cleanup();
  }
});

function namesUnderPrefix(registry: ArtifactRegistry, prefix: string): string[] {
  return registry.artifactsUnderPrefix(prefix).map((artifact) => artifact.name);
}

test("artifactsUnderPrefix: directory-boundary match, empty/'.'/'./'=all, LIKE metachars literal (Python parity)", () => {
  const { registry, cleanup } = makeRegistry();
  try {
    registry.resolveOrRegisterArtifact("docs/plans/a.md", HASH_1);
    registry.resolveOrRegisterArtifact("docs/specs/b.md", HASH_1);
    registry.resolveOrRegisterArtifact("plan.md", HASH_1);
    registry.resolveOrRegisterArtifact("docs-internal/c.md", HASH_1); // sibling stem
    registry.resolveOrRegisterArtifact("a_b/x.md", HASH_1); // literal underscore
    registry.resolveOrRegisterArtifact("aXb/y.md", HASH_1); // would match if _ were a wildcard

    // P1: a prefix must match only true directory children, NOT a sibling
    // dir sharing the stem ("docs" must not bleed into "docs-internal/").
    // With or without a trailing slash.
    assert.deepEqual(namesUnderPrefix(registry, "docs"), ["docs/plans/a.md", "docs/specs/b.md"]);
    assert.deepEqual(namesUnderPrefix(registry, "docs/"), ["docs/plans/a.md", "docs/specs/b.md"]);
    // "" / "." / "./" → all artifacts (Grep over workspace root) — the bug was
    // "." returning [] and silently skipping the whole pre-grep stale check.
    assert.equal(namesUnderPrefix(registry, "").length, 6);
    assert.equal(namesUnderPrefix(registry, ".").length, 6);
    assert.equal(namesUnderPrefix(registry, "./").length, 6);
    assert.deepEqual(namesUnderPrefix(registry, "nomatch/"), []);
    // `_` is a literal, not a LIKE wildcard: "a_b/" matches only "a_b/…".
    assert.deepEqual(namesUnderPrefix(registry, "a_b"), ["a_b/x.md"]);
    // A search_root that IS a tracked file matches itself (the UNION exact arm).
    assert.deepEqual(namesUnderPrefix(registry, "plan.md"), ["plan.md"]);
  } finally {
    cleanup();
  }
});
