# agent-coherence (Claude Code plugin)

Website: [agent-coherence.dev/plugin](https://agent-coherence.dev/plugin/?utm_source=github&utm_medium=readme&utm_campaign=agent-coherence-plugin-repo)

[![CI](https://github.com/Cohexa-ai/agent-coherence-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/Cohexa-ai/agent-coherence-plugin/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Cohexa-ai/agent-coherence-plugin)](https://github.com/Cohexa-ai/agent-coherence-plugin/releases)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Library](https://img.shields.io/pypi/v/agent-coherence?label=agent-coherence)](https://pypi.org/project/agent-coherence/)

**Coherence for the prose subset of project rules that can't be expressed as policy.**

CLAUDE.md is your project's prose contract — what to track, what to escalate, what to never touch. Most of those rules can't be expressed as `permissions.deny` or `.claude/settings.json` because they're about *state*, not *tools*: "this spec is now v3, your branch is editing v1", "the planner reorganized the auth section while you weren't looking", "session B just committed a change to the file you're about to write." `agent-coherence` is the runtime layer that makes those state changes visible across parallel Claude Code sessions sharing the same workspace.

## Philosophy

**A shared plan goes stale silently.** Two Claude Code sessions work in the same checkout. Session A reads `plan.md`; session B then commits an edit to it. A keeps working from the version it read, and nothing in git shows that its understanding is stale. With the plugin, A's next read of `plan.md` carries a warning that the file changed since A last read it. What is and is not caught across git worktrees is listed under [Known limitations](#known-limitations).

`agent-coherence` exists because that failure shape is structural — CLAUDE.md tool restrictions don't propagate to subagents, context compaction weakens rule adherence, and multi-session coordination has no platform-level synchronization primitive. Anthropic has confirmed this twice on the record: the official position is that **[hooks are the deterministic-behavior seam](#how-it-works)**, and CLAUDE.md / `.claudeignore` are guidance, not constraints. This plugin lives in that seam.

The design bias: surface stale state to the agent itself via `additionalContext`, let the agent decide. The agent reads the warning alongside the file and almost always re-reads before acting. A 2026-05-18 pre-launch evaluation measured **100% re-read-or-acknowledged rate across N=80 trials**, zero ignored.

## What it does

Watches tracked artifacts (CLAUDE.md, AGENTS.md, `DECISIONS.md` on the Node backend, `docs/specs/`, `docs/plans/`, `docs/brainstorms/`, `plan.md` / `task.md` / `spec.md`) across:

- Agent View sessions that share one checkout ✓
- Multi-terminal (multiple `claude` processes in the same workspace) ✓
- Task-tool subagents (each subagent is a first-class coherence peer via a composite `(session_id, agent_id)` identity — sibling subagents editing the same artifact collide, and a subagent's write is attributed to the subagent, not the parent; see [Subagents and composite identity](#subagents-and-composite-identity)) ✓

Verified against `claude` v2.1.131 (2026-05-17). The `claude agents` subcommand on v2.1.131 is a management UI, not a session spawner — out of coverage scope.

When a session reads an artifact that changed since it last read it (usually because another session committed an edit), the plugin injects a warning into the agent's own context via `additionalContext`. A Read gets the stale-read line. A Bash command that reads the file, or a Grep whose search covers it, gets a similar warning that lists the stale paths. An Edit or Write gets no stale-read line. In warn mode it goes through, with a concurrent-edit warning only while another session is still in the turn in which it edited the same file. In [strict mode](#strict-mode) it is denied. The stale-read line looks like this:

> ⚠ Stale read [warning emitted `2026-05-23T13:42:19.114000+00:00`]: `docs/plans/feature-x.md` was updated by agent `90b1dfd3` at `2026-05-23T13:42:18.402000+00:00`. Current version is v2; you previously saw v1. … Consider re-reading `docs/plans/feature-x.md` before acting on stale assumptions.

On the Python backend with `agent-coherence` 0.14.1 or earlier, the line reads `was updated by session` instead of `was updated by agent`.

When Claude Code **compacts** a session (auto-compaction or manual `/compact`), the model's summary can silently drop what the session held and what peers changed around the boundary. The plugin re-grounds the compacted session: a second `SessionStart` hook fires on `source=compact` and the coordinator emits a bounded payload — the grants the session held at compaction (event-anchored: "At compaction you held EXCLUSIVE on `plan.md` (v7) — re-acquire before writing.") and, for every artifact the session touched, the current coordinated version with a stale flag when a peer advanced it past the session's last-observed version. The payload reaches the model at the next user message (and on `--resume`); a live autonomous tool loop additionally receives it on its next tool admit. Delivery is at-most-once per path — one benign duplicate can occur (the mid-loop delivery followed by the next user turn's render), and the payload's closing line ("a more recent read supersedes this notice") makes a second sighting harmless. Sessions with no coordination state get nothing.

For tool-class rules that *can* be expressed as policy ("use rg, not grep"; "never sudo"; "no python -c"), run `agent-coherence-migrate-rules` or the stricter `agent-coherence-migrate-deny` — they propose `permissions.deny` entries derived from prose in CLAUDE.md. `permissions.deny` is structurally stronger than runtime hook denies: the runtime enforces it before the model can choose which tool to invoke.

**Validation signal:** [anthropics/claude-code#59309](https://github.com/anthropics/claude-code/issues/59309) (filed 2026-05-13) plus three documented duplicates (#40459, #19471, #29423) confirm the failure shape across 6 months. Anthropic's position is "use hooks" — that's exactly what this plugin does.

## Quick example

A typical cycle takes about 30 seconds. Set up the plugin in a workspace, then watch the agent re-read after a peer commit:

```text
# Terminal 1 (session A)
claude
> Read docs/plans/feature-x.md and summarize the steps.

# Terminal 2 (session B, same workspace)
claude
> Edit docs/plans/feature-x.md to add a "v2: dual-write migration" step at the top.
> (B's session commits the edit; coordinator invalidates A's cached view)

# Back to Terminal 1 (session A)
> Re-open docs/plans/feature-x.md and implement its first step.

# A's Read of the plan carries a stale-read warning in its own context:
#   ⚠ Stale read [warning emitted <ts>]: docs/plans/feature-x.md was updated by <B> at <ts>. …
#   Consider re-reading docs/plans/feature-x.md before acting on stale assumptions.
# Agent A works from the new v2 step instead of its earlier summary.
```

The warning fires on A's next read of the plan, whether through the Read tool or through a Bash or Grep command that reaches the file. If A edits the plan without reading it, warn mode lets the edit through with no stale-read line and strict mode denies it. If A works only from what it remembers and never touches the file, nothing fires.

To watch the warning fire live (it's invisible by default — it goes into the agent's context, not your terminal):

```bash
claude --include-hook-events --output-format stream-json "Read docs/plans/feature-x.md"
```

## Commands

The plugin itself ships **three slash commands** (in `commands/`). These are the only surfaces the plugin exposes directly — they appear the moment you `/plugin install`:

| Plugin slash command | What it does | When to use |
|---|---|---|
| `/agent-coherence:status` | Show tracked artifacts, current versions, sessions × MESI state | Daily sanity check; pre-commit verification |
| `/agent-coherence:track <path>` | Add a path to the coordinator's tracked set | When the operator wants stale-read coverage on a new file |
| `/agent-coherence:untrack <path>` | Remove a path from coordination | When the operator wants to silence warnings on intentionally-divergent files |

Everything below is a **library console script** installed by `pip install "agent-coherence>=0.8.0"` (next section) — *not* shipped by the plugin. The three slash commands above shell out to them, and you can also call them directly:

| Library console script | What it does | When to use |
|---|---|---|
| `agent-coherence-coordinator` | Spawn / inspect the lazy-spawned local HTTP coordinator | Manual recovery; `--prepare-for-migration` drains and stops a running Python coordinator (it does not convert the store to the other backend) |
| `agent-coherence-status` | CLI form of `/agent-coherence:status`. With `--detail minimal`, which the slash command passes, or with no `--detail`, it prints the default tier. The exception is the library's own script in `agent-coherence` 0.14.1 or earlier, which defaults to `--detail full`. Against the Node coordinator, or a Python coordinator from `agent-coherence` releases after 0.14.1, the default tier has no session names and no absolute paths. The 0.14.1 Python coordinator includes both; see [PRIVACY.md](PRIVACY.md). `--detail metrics` works on both backends. `--detail full` sends the `Coherence-Local-Operator: true` opt-in header and returns the operator tier; both backends answer 403 to a request without the header, which keeps the tier from being fetched and pasted by accident and is not authentication. On the Python coordinator it adds the operator-tier fields, including, with `agent-coherence` releases after 0.14.1, which paths the crash-recovery sweep reclaimed from each session. On the plugin's built-in Node coordinator it is the default tier plus the four pattern lists the coordinator enforces, each as written (`tracked_patterns`, `user_added_patterns`, `ignored_patterns` and `strict_mode_patterns` in `policy_summary`), and nothing else; plugin 0.6.0 and earlier answer 501 for it. **`--self-test` is Python-only** | Dashboard scraping (`--detail metrics`); seeing which grants the sweep reclaimed (`--detail full`, Python backend); seeing which patterns the coordinator enforces (`--detail full`); post-install validation (`--self-test`, Python backend) |
| `agent-coherence-hook-client` | Subprocess called by the plugin's command-type hooks | Internal — not for direct invocation |
| `agent-coherence-migrate-rules` | Scan CLAUDE.md for prose tool-class rules; propose + optionally `--apply` `permissions.deny` entries | First-pass migration of `"use rg, not grep"`-style rules to enforceable policy |
| `agent-coherence-migrate-deny` *(library v0.8.2+)* | Stricter sibling: STDOUT-only, symlink-contained, never invokes an LLM, never writes settings.json | Security-sensitive workspaces; CI-driven migration where auto-apply is not acceptable |

To bridge the two, the plugin ships PATH-resolver shims at `bin/agent-coherence-{status,track,untrack,migrate-deny}`. The CLI shims prefer the plugin's Node CLI (`dist/cli_*.js` — from the package itself in a built dev checkout, otherwise from the copy provisioned into the plugin data dir at `SessionStart`; marketplace installs ship no prebuilt `dist/`) and fall back to probing for the Python binary (PATH first, then `<cwd>/.venv/bin/`, then `<git-root>/.venv/bin/`) before an actionable error — so the slash commands work whether or not the operator activated the project venv before launching `claude`, including Claude UI / remote-control sessions that inherit a system shell env without venv activation. Two more shims handle dispatch: `bin/ensure-coordinator-dispatch` is the backend-aware `SessionStart` bootstrap (selects the Node or Python coordinator), and `bin/hook-client` is the shim every hook runs (Node client preferred, Python client fallback, `{}` when neither client can run).

## Getting started

After install (next section), the post-install validation step:

```bash
agent-coherence-status --self-test
```

Runs a four-step pre-read → pre-edit → post-edit → stale-pre-read sequence against a live coordinator. Exit 0 on pass; non-zero with an actionable diagnostic on fail.

> **`--self-test` requires the Python backend** (it ships in the `agent-coherence` library). The bundled Node CLI does not implement it and, as of v0.3.1, **rejects the flag with exit 2** rather than silently printing ordinary status — before v0.3.1 it exited 0, which looked like a passing self-test that never ran. On a default (Node) workspace, verify the install instead by opening two sessions per [Quick example](#quick-example), or by running `agent-coherence-status` and confirming the coordinator answers. On a Python workspace, run the library's console script by its install path, for example `.venv/bin/agent-coherence-status --self-test`. Inside Claude Code, the plugin's own `agent-coherence-status` shim runs the Node CLI whenever `node` is on PATH.

First-time experience: on your first Read of a tracked file in a workspace, you'll see no behavior change — the coordinator records the artifact in SQLite and grants your session a SHARED MESI state. After that, warnings appear in three cases:

- your session reads a tracked file that changed since it last read it, usually because a *peer* session committed a change;
- you edit a file that another session is still editing in its current turn;
- your session reads a file it edited in an earlier turn, and the file changed after that edit was committed, for example by a formatter hook that runs after every edit. The coordinator recorded the content the edit committed, so on the next turn the file still reads as changed outside the coordinator. An edit that reached the disk but whose commit never reached the coordinator, because the hook failed or the commit was refused, reads the same way, even though the change is your session's own. In strict mode that read is denied until an `Edit` or `Write` of the file commits it again; see the formatter row in [Known limitations](#known-limitations).

A file your session edited in an earlier turn, with nothing changed since, reads as fresh and can be edited again. At the end of every turn the plugin releases the session's write grant on each file it edited, committed edits included, and the session keeps a read (SHARED) of each one. On the Python backend this needs an `agent-coherence` release after 0.15.0; with 0.15.0 or earlier, the session's first read of such a file in a later turn is reported stale, as the Library compatibility note below describes.

One exception in warn mode: a session can still edit a file another session changed since its last read. If that edit fails or its turn ends, the session keeps a read of the file's current version although it never read that version, so its next Read of the file is fresh and no stale warning is shown. Strict mode denies that edit; the session's next Read of the file is then allowed and returns the current version, and its edits are allowed after that (see [Strict mode](#strict-mode); on the Python backend this needs an `agent-coherence` release after 0.16.0).

Easiest way to test end-to-end: open two terminals in the same repo (sections [Quick example](#quick-example) above).

## Install

### Claude Code

```text
/plugin marketplace add Cohexa-ai/agent-coherence-plugin
/plugin install agent-coherence@agent-coherence
```

The marketplace add resolves to the latest published release. To pin a specific version: `/plugin marketplace add Cohexa-ai/agent-coherence-plugin@v0.3.1`.

**Two backends. As of v0.4.0, a fresh install needs neither step below** — a new workspace defaults to the **Node backend**, which self-provisions on first session (no `pip install`, no manual config). The paths below are for the Python backend or for an explicit choice. A workspace stays on the backend its first session chose, so if it will need a feature only the Python backend serves, such as the effect-outcome record, choose Python before that session (see **The effect-outcome record needs the Python backend** below).

**A. Python backend (richest feature set; the default for workspaces created before this change).** Install the library that provides the coordinator + hook client:

```bash
pip install "agent-coherence>=0.8.0"

# Verify the required console scripts landed on PATH
command -v agent-coherence-coordinator
command -v agent-coherence-hook-client
```

Installing the library does not select the Python backend: on a fresh workspace with a usable Node runtime, the first session still picks Node and writes `node` to `.coherence/coordinator_backend`. To run a workspace on the Python backend, select it before its first session, with `agent-coherence` 0.17.0 or later for the effect-outcome record (see **The effect-outcome record needs the Python backend** below).

**B. Node backend (zero-Python — the default for fresh workspaces).** The plugin's Node coordinator — built from the packaged `src/` into the plugin data dir on first session (marketplace installs ship no prebuilt `dist/`) — runs all six hooks, the track/untrack/status CLIs, and strict mode with **no Python required** (needs **Node 22, 24, or 25** — the majors where `better-sqlite3` ships prebuilts). A fresh workspace selects this automatically. An existing workspace whose `.coherence/state.db` the Python coordinator created cannot move to Node: the Node coordinator fails closed on that store, and no tool converts one. To choose Node explicitly for a workspace that has no store yet:

```bash
mkdir -p .coherence && printf 'node\n' > .coherence/coordinator_backend
```

See [§ Coordinator backends](#architecture) for the selection rules, and [Known limitations](#known-limitations) for what needs the Python backend, the `agent-coherence-migrate-deny` helper among it. Both backends speak the same **hook** wire contract — the decision envelope every hook returns is pinned byte-for-byte against Python by the library's `protocol_corpus` fixtures (against `agent-coherence` releases after 0.14.1; see the Library compatibility note below). A pre-edit that opts in with `"if_unheld": true` is the exception: both backends refuse it with the same `other_holder` answer while another agent holds the file, but Node admits one without a caller principal where Python answers `HTTP 400`, and Node's refusal never carries Python's `handoff` key. Node's `/status` carries `pre_edit_if_unheld: true` at every tier, so a client can tell it from plugin 0.6.0, which takes the file from its holder. A file name that starts with `subject:`, and an untracked key that does, is another exception: the Node coordinator refuses it on pre-edit, post-edit and post-edit-cas with `HTTP 400` (`subject_unsupported`), where the Python coordinator treats it as an ordinary name (see [Strict mode](#strict-mode)). The diagnostic endpoints (`GET /status`, `GET /health`) and preemption-notice prose are **not** converged; see [§ Known limitations](#known-limitations).

**The effect-outcome record needs the Python backend.** The `agent-coherence` library's [effect-outcome record](https://github.com/Cohexa-ai/agent-coherence/blob/main/docs/guide.md#effect-outcome-record) notes that a side effect (a payment, a deploy, a message) is about to run, and later its outcome, so a retry after a timeout or a crash can tell that the effect may already have run. Only the Python coordinator, in `agent-coherence` 0.17.0 or later, serves it; the Node coordinator answers its requests with `404`. A workspace stays on the backend that created its store, so if you need the record, select the Python backend before the workspace's first session, while it has no store yet and no Claude Code session is open in the repository. Run:

```bash
pip install "agent-coherence>=0.17.0"
command -v agent-coherence-coordinator

# Go to the root the plugin reads: the top level, or the main checkout's for a linked worktree
cd "$(git rev-parse --git-common-dir)/.."

# Writes the selection only while the workspace has no store yet (exit 10, "fresh")
agent-coherence-coordinator --check-store; [ $? -eq 10 ] && mkdir -p .coherence && printf 'python\n' > .coherence/coordinator_backend
```

On a workspace whose store the Node coordinator created, `--check-store` answers something other than `fresh`, such as `foreign` (or `live` while that coordinator runs), and nothing is written: the Python coordinator fails closed on that store, which would leave the workspace with no coordinator and every hook failing open, and no tool converts a store between backends. If `python` was already written there, write `node` back from that root (`printf 'node\n' > .coherence/coordinator_backend`); deleting the file is not enough, because a workspace that has a store defaults to the Python backend.

After install, restart any running `claude` sessions in your workspace so the new `SessionStart` hook fires.

> **Library compatibility.** `agent-coherence>=0.8.0` is the first stable PyPI
> release that ships `agent-coherence-coordinator` and `agent-coherence-hook-client`
> (the earlier `0.7.x` line was the LangGraph/CrewAI/AutoGen drop-in only). v0.2
> strict mode requires `agent-coherence>=0.8.2`; warn-mode (the
> default) works against `>=0.8.0`. Compaction-aware re-grounding on the
> Python backend requires `agent-coherence>=0.14.0` — on an older library the
> `SessionStart` hook fails open and the feature is simply absent (every other
> behavior is unchanged). The bundled Node backend ships it natively.
>
> A few Python-backend behaviors need an `agent-coherence` release **after 0.14.1**.
> This plugin works against 0.14.1; with 0.14.1 or earlier, these differ:
>
> - **Caller principal.** The plugin's hook client claims a caller principal for
>   each session (`POST /principal/claim`) and sends it on every hook in the
>   `Coherence-Caller-Principal` header. Once a session holds one, the coordinator
>   refuses a request for that session that carries the wrong principal, and one
>   that carries none on the routes where an unbound caller could do harm (edits,
>   commits and session stop among them). Only a coordinator from a release after
>   0.14.1 issues principals. Against 0.14.1 or earlier the claim is answered 404
>   and each hook goes out without the header, as plugin 0.5.0 sent it: hooks,
>   strict mode and the CLIs behave as before, at the cost of one extra local
>   request per hook. The Node backend issues no principals, and the client does
>   not ask it for one. See [Configuration](#configuration) for the files it
>   writes and [Known limitations](#known-limitations) for what it does not cover.
> - **Wording.** The stale-read line and strict-mode deny text match the Node
>   backend's only after 0.14.1. 0.14.1 and earlier word them differently, for
>   example naming the writer by session rather than by agent id.
> - **`/agent-coherence:status`.** After 0.14.1 its default tier carries no
>   session names and no absolute paths. With 0.14.1 or earlier it still lists
>   each session as `claude-session-<session id>` and shows the absolute
>   workspace root.
> - **Untracking a strict path.** After 0.14.1 the coordinator refuses it and
>   `agent-coherence-untrack` exits 3. 0.14.1 and earlier untrack it, and the
>   path leaves strict mode.
>
> Several Python-backend behaviors need an `agent-coherence` release **after 0.15.0**:
>
> - **Keeping a read after a release.** At the end of a turn, when a subagent
>   stops, and after a failed `Edit` or `Write`, the coordinator releases the
>   write grants that session or subagent holds. On the Node backend, and with
>   a release after 0.15.0, the session keeps a read (SHARED) of each released
>   file, so on its next turn it reads and edits the file as before. In warn
>   mode a session can still edit a file another session changed since its
>   last read; if that edit fails or its turn ends, the session keeps a read
>   of the current version, so its next Read is fresh and no stale warning is
>   shown. Strict mode denies that edit. With 0.15.0 or earlier the release
>   takes the file from the session: its next read of the file is reported
>   stale, as if its grant had been revoked (with 0.14.1 or earlier, the
>   warning names your own session as the writer), and in strict mode that
>   read and an `Edit` of the file are denied until the session recovers as
>   described in [Strict mode](#strict-mode).
> - **Acquire-or-fail.** A pre-edit that sends `"if_unheld": true` is refused
>   with `other_holder` while another agent holds the file. 0.15.0 ignores the
>   field.
> - **A file changed outside the coordinator.** The strict deny names no writer
>   and tells the agent not to restore or overwrite the file, warn mode adds a
>   notice, and an `Edit` or `Write` is checked against the disk first. With
>   0.15.0 the deny names the last committer, warn mode only sets
>   `hash_differs`, and an `Edit` or `Write` is not checked.
> - **Spellings of one file.** Every spelling the disk folds together reaches
>   one record. 0.15.0 matches paths exactly as sent.
> - **Ended volume attempts.** A volume reports an ended attempt and the
>   coordinator forgets its records. With 0.15.0 every attempt stays listed in
>   `/status`.
> - **A coordinator that has exited.** Where the hooks run the library's client
>   instead of the plugin's Node client, that client sends nothing to an exited
>   coordinator only after 0.15.0.
>
> Upgrading the library later needs no plugin change. Plugin 0.5.0 also keeps
> working against a later library, but its hook client never claims a
> principal, so its sessions get no principal protection; use plugin 0.6.0 or
> later with it. Release page:
> [Cohexa-ai/agent-coherence](https://github.com/Cohexa-ai/agent-coherence/releases).

### Other targets (Cursor, Codex, Copilot, etc.)

**Not supported yet.** The plugin's hook surface is Claude-Code-specific (`PreToolUse` / `PostToolUse` / `SessionStart` / `Stop` / `SubagentStop` hook taxonomy from `hooks.json`). Multi-target support is tracked for v0.3 behind a converter-layer plan modeled on [EveryInc/compound-engineering-plugin](https://github.com/EveryInc/compound-engineering-plugin)'s `@every-env/compound-plugin` shape but adapted to the hook-coordinator architecture.

### Scope

- macOS / Linux / WSL2 — native Windows deferred (`fcntl` constraint, see [Known limitations](#known-limitations) below).
- Single workspace, single-user, single-host workstation — not for shared developer machines, CI runners with multiple developers, or cross-host coordination. Cross-machine and cross-vendor coordination is out of scope for this plugin.

## Strict mode

By default, the plugin is **warn-only** — when a peer session has invalidated a tracked artifact, the agent receives a warning via `additionalContext` and decides whether to re-read. v0.1.1's measured 100% re-read-or-acknowledged rate (N=80) means warn mode is sufficient for most workspaces.

For operators who want a hard guardrail (typically: CI / multi-developer setups where the cost of a silent stale-edit is high), v0.2 ships **strict mode**: per-artifact opt-in via `.coherence/strict_mode.yaml` that flips `permissionDecision: "deny"` on stale-read attempts.

```yaml
# .coherence/strict_mode.yaml — same shape as tracked.yaml + ignored.yaml
- CLAUDE.md
- docs/plans/feature-x.md
- "docs/specs/**/*.md"
```

What happens when a strict + tracked artifact is read stale:

- The PreToolUse hook returns `{"hookSpecificOutput": {"permissionDecision": "deny", "permissionDecisionReason": "Stale read denied: ..."}}`.
- The model receives the deny + a static reason text. The reason is byte-identical across retries: in pre-release testing, varying it made Opus worse, because it read the variation as a prompt-injection pattern.
- When a deny stays in place, the model exits its bounded retry loop (typically 2-5 attempts in testing) and surfaces the deny to the operator.
- A Read clears the deny of a stale copy ([Cohexa-ai/agent-coherence#514](https://github.com/Cohexa-ai/agent-coherence/issues/514)). The session's first stale Read or Edit of the file is denied, and the deny text says that reading the file again with the Read tool returns the current version. The session's next Read of the file is allowed when the bytes it reads are the version the coordinator recorded: it returns that version, and the session's Reads and Edits of the file are allowed again until the file next goes stale. A commit that lands between the deny and that Read costs no second deny; the Read returns the newer version. An `Edit` or `Write` sent before that Read is still denied, so a write built from the old copy does not land. This holds whatever made the copy stale: a peer's commit, a peer's edit that took the file and was never committed, a reclaimed grant, or a subagent's commit seen by its parent session. A Bash command that reads the file (for example `cat docs/plans/feature-x.md`), or a Grep whose search covers it, is still denied once and allowed when run again, and after it the session's Reads of the file are allowed. A Bash or Grep read that re-grants the file also uses up the record of the deny, so when the session's copy next goes stale, its first Read or Edit of the file is denied again. On the Python backend this needs an `agent-coherence` release after 0.16.0: with 0.16.0 or earlier every retried Read is denied, and the way back is that Bash read, run twice.
- A Read whose bytes are not the recorded version stays denied, and so does a Read of a file that is gone. When another session is writing the file and has not committed yet, the deny says so and asks the agent to wait for that commit, then read again. Otherwise the change was made outside the coordinator, and the deny says that, as in the next item. A session that never read the file and reads bytes that differ from the record is denied the same way, on every Read.
- Only the Claude Code hooks get that recovery. A `CoherentVolume`, the MCP server, the substrate adapter, an effect fence's verification read and a raw HTTP pre-read that sends `want_owner_generation` keep the deny until they recover their own way, such as `reacquire()` or a new agent id: the coordinator treats a pre-read that carries `want_owner_generation`, `verify_only` or `name_kind` as not coming from the hooks. A volume from `agent-coherence` 0.16.0 or earlier marks none of its reads; see [Known limitations](#known-limitations).
- Limits of the recovery: the coordinator keeps the record of a session's deny in memory, so after a coordinator restart the session is denied once more before its Read is allowed. A Read and a Write sent in one message, or a Read of part of the file, can still let a whole-file write from the old copy through; see [Known limitations](#known-limitations).
- The hooks can also deny an `Edit` or `Write` of a strict file another agent holds, as an opt-in that is off by default; see **Refusing an edit of a file another agent holds** below.
- A file changed outside the coordinator, by a script, an editor or a shell write no hook saw, is denied with its own reason when a session that holds the file reads it: no session committed the change, so the deny names no writer and tells the agent not to restore or overwrite the file and to tell its user. In warn mode the read is allowed with a notice saying the same. Before an `Edit` or `Write`, the coordinator hashes the file itself, and when it no longer holds the recorded content the edit is allowed with the same notice. The read stays denied until the change is committed through the coordinator: an `Edit` or `Write` of the file is still allowed, and its commit records the new content. A Bash or Grep read does not clear it.
- An `Edit` or `Write` of a strict file the session has not read since a peer's commit is denied the same way. That includes a session whose Bash or Grep read of the file was just denied: the deny lets the retry run, but until a retried Bash command or a `Read` reads the current version, the session cannot write the file (a retried Grep does not count, because it lists files rather than showing them). With `agent-coherence` 0.14.1 or earlier on the Python backend, the denied Bash or Grep command alone is enough for the session to write the file.

**A strict path stays strict while the coordinator runs.** An `ignored.yaml` entry never takes it out of strict mode, `/agent-coherence:untrack` refuses an entry that covers it (`agent-coherence-untrack` exits 3 and writes nothing), and a track or untrack never drops a strict pattern the running coordinator holds. To stop enforcing a path, remove its entry from `.coherence/strict_mode.yaml` and restart the coordinator: stop it with `kill "$(head -n 1 .coherence/server.pid)"` from the workspace root, once (it shuts down cleanly, and on the Node backend leaves `server.pid` naming its pid with no port, a pid another process may later reuse), then start or resume a session, or run `/clear` in one: every session start, a compaction's included, starts a new coordinator that reads the files again. No tool-use hook starts one, so until then the hooks find no coordinator and do nothing ([#265](https://github.com/Cohexa-ai/agent-coherence-plugin/issues/265)). The Python coordinator also stops by itself after 15 idle minutes; the Node coordinator does not. Do not delete `server.pid` while the coordinator runs: a second coordinator can then start beside it, and a Python coordinator keeps running with the old policy (a Node coordinator stops within a few seconds). At start-up the Node coordinator names any `ignored.yaml` entry that strict overrides in its log, `coordinator.log` in the plugin's data directory. On the Python backend this needs `agent-coherence` 0.15.0 or later.

**Strict mode is operator opt-in, pattern by pattern.** It applies only to tracked paths, and a broad pattern reaches all of them: a strict `**`, or a strict `*` (which, in a pattern without `**`, matches across `/`, as the `tracked.yaml` row below explains), puts every tracked artifact in strict mode. Neither coordinator warns about a broad entry, so keep `strict_mode.yaml` entries as narrow as the files you mean to guard.

For tool-class restrictions (`grep` → `rg`, no `python -c`, no `sudo`), the structurally stronger primitive is `permissions.deny` at the configuration layer. `agent-coherence-migrate-deny` (library v0.8.2+) is the security-hardened helper: STDOUT-only (never writes settings.json), symlink-contained (canonical-path containment check refuses files outside the workspace root), never invokes an LLM. Operator reviews the output and pastes into `.claude/settings.local.json`.

```bash
agent-coherence-migrate-deny --workspace . | jq
```

**Strict mode works on both coordinator backends.** The Node coordinator now enforces strict-mode denies at byte-parity with Python (guarded by the `protocol_corpus` strict-mode fixtures; against `agent-coherence` releases after 0.14.1, see the Library compatibility note above), so a Node-backend workspace honors `.coherence/strict_mode.yaml` the same way. Select the backend per §[Coordinator backends](#architecture) below.

**Refusing an edit of a file another agent holds (opt-in, off by default).** By default an `Edit` or `Write` of a file another agent holds goes through and takes the file from its holder. To have the hooks deny such an edit of a strict file instead, run this from the workspace root:

```bash
echo refuse > .coherence/hook_on_held
```

Remove the file, or write `displace` to it, to turn it off; the next edit reads the setting, with nothing to restart. Any other value leaves it off. Both hook clients read the setting: the plugin's Node hook client in plugin releases after 0.7.1, and the `agent-coherence` library's client from 0.16.1, which the hooks run where the Node client is not installed. They read the same values, and for a file both count as strict they turn the same coordinator answer into the same decision and deny text; the limits below say where they differ. With the setting on, an edit of a strict file first reads the coordinator's `/status`, one more local request, then asks the coordinator for the file only if no other agent holds it, on either coordinator backend:

- another agent holds the file: the edit is denied, and the deny names the holder's short agent id and says the file comes free when that agent lets go of it, or at the latest once it has held the file for 30 minutes;
- the session that started a subagent holds the file the subagent edits: the subagent is told to finish without the change and report it back to that session;
- a coordinator is known but cannot confirm that no other agent holds the file (its `server.pid` names a port, but it has died, does not answer within 5 seconds, or answers with an error or something the client cannot read): the edit is denied, and the agent is told to try once more, then stop and tell its user;
- no coordinator is running (no `.coherence/server.pid`, or one with no port line, which is what a clean stop leaves): the edit goes ahead as with the setting off.

Every other hook, and an edit of a file that is not strict, sends and prints what it did before. A shell command that writes the file is not checked ([Cohexa-ai/agent-coherence#516](https://github.com/Cohexa-ai/agent-coherence/issues/516)).

Measured with real Claude Code sessions running the Node hook client (Claude Code 2.1.323; Sonnet 5.5 and Opus 5.5, 4 sessions each; the coordinator killed before the session or after its first read): in all 8 sessions no edit landed by any route, the agent retried once, stopped, and told its user the edit was blocked, and every deny text reached the model byte for byte.

Limits:

- **After a plugin upgrade.** The first session start after it rebuilds the Node hook client the plugin installed, on either backend; on the Python backend that runs after the Python coordinator has started, and a rebuild that fails says so on stderr and leaves the hooks on the client they had ([#289](https://github.com/Cohexa-ai/agent-coherence-plugin/issues/289)). A coordinator that does not say it refuses held files, such as a Node coordinator started by plugin 0.6.0 or earlier, which keeps serving across an upgrade, or a Python coordinator from `agent-coherence` 0.15.0 or earlier, gets ordinary edits, with a stderr line Claude Code does not show. After upgrading, stop a running Node coordinator with `kill "$(head -n 1 .coherence/server.pid)"` from the workspace root, then start a new session, before relying on the setting.
- **Names under `subject:`.** The Node coordinator reserves names that start with `subject:` and refuses them on its edit routes with `HTTP 400` (`subject_unsupported`). A workspace file such as `subject:x/plan.md` (on a disk that folds case, `Subject:x/plan.md` too) is therefore not coordinated on the Node backend: its edits go through unchecked, and a `tracked.yaml` or `strict_mode.yaml` entry for it has no effect. `docs/subject:x` is an ordinary file. The Node hook client never counts such a file as strict, so on a Python-backend workspace its edits are not checked for a holder either.
- **`DECISIONS.md`.** The plugin's policy tracks it by default and the library's does not (see [Known limitations](#known-limitations)), so with a strict entry that covers it, the Node hook client opts in for it on either backend. The Python coordinator admits such an edit as untracked, so there the setting changes only what happens when the coordinator cannot answer: the edit is denied where the library's client lets it through.
- **`**/` entries on an older Python coordinator.** The Python coordinator in `agent-coherence` 0.16.1 and earlier reads every `**` as any run of characters, so with a `strict_mode.yaml` entry such as `**/plan.md` it treats names that only end in `plan.md`, such as `implementation_plan.md`, as strict, and the Node hook client does not (see `tracked.yaml` under [Configuration](#configuration)). An edit of such a file is sent as an ordinary edit, which that coordinator answers by taking the file from the agent that holds it, and when the coordinator cannot answer, the edit goes ahead instead of being denied. To keep the refusal for such a file, name it without `**` in both `tracked.yaml` and `strict_mode.yaml` (a strict entry covers only tracked files), or upgrade `agent-coherence` to a release after 0.16.1.
- **Timing.** One 5-second deadline bounds the whole check, from the `/status` read to the coordinator's answer, a caller-principal claim included. The library's client gives each request its own 6 seconds.
- **A policy it cannot read.** If the installed Node hook client cannot load the plugin's policy code, for example because a package the session start installs is missing, or cannot read `.coherence/strict_mode.yaml`, for example because it is not valid YAML or is past one of the [policy file bounds](#configuration), the refusal is off without a message, and edits go ahead as with the setting off. A session start no longer removes the packages under a running hook: it installs and builds into a directory of its own and publishes it only once whole, and an install that fails leaves the hooks on the build they had ([#295](https://github.com/Cohexa-ai/agent-coherence-plugin/issues/295)). The library's client does the same with a policy file it cannot read.
- **An edit you reject.** The check takes the file for the session before Claude Code asks whether to allow the edit. If you reject the edit or interrupt the turn, no hook releases the file, so the session keeps it until it next completes a turn normally, or at the latest once it has held it for 30 minutes, and meanwhile other sessions' and subagents' edits of the file are denied naming it.
- **A session bound under another claim nonce.** On a workspace the Python coordinator serves, a session the coordinator bound under a claim nonce other than the one in `.coherence/caller-principal-<id>.nonce` has its edit hooks refused. With the setting off they print `{}` and the edit goes ahead; with it on, every edit of a strict file is denied for the rest of the session. A new session claims afresh.

## Subagents and composite identity

A Claude Code subagent (spawned via the Task tool) runs under its **parent's** `session_id`, so without extra handling every subagent and the parent would collapse into one coordinator identity — sibling subagents editing the same artifact would never see each other, and a subagent's write would be mis-attributed to the parent. The coordinator folds the subagent's hook-payload `agent_id` into a **composite `(session_id, agent_id)` identity** so each subagent is a first-class coherence peer:

- **Sibling collision** — two subagents of the same parent editing the same tracked artifact now collide (previously a silent lost update).
- **Attribution** — a subagent's commit is credited to the subagent in a peer's stale-read warning. Only the Python backend's `/status` shows the subagent as `claude-session-<sid>:subagent-<aid>`, keeping the parent linkage visible: at the operator tier (`?detail=full` with the `Coherence-Local-Operator: true` header), and with `agent-coherence` 0.13.0 through 0.14.1 at the default tier too (earlier releases have no subagent identity). The Node backend's `/status` reports every session's `agent_name` as `null` at every tier, the operator tier included.
- **Scoped release** — the `SubagentStop` hook releases *only* that subagent's write grants, never the parent's. That means every EXCLUSIVE or MODIFIED grant it holds, including on files it edited and committed. The subagent keeps a read (SHARED) of each released file, so its next read of such a file is fresh while nothing has changed the file since. In warn mode a subagent can still edit a file another session changed since its last read; if that edit fails or the subagent stops, the subagent keeps a read of the current version, so its next read is fresh and no stale warning is shown. Strict mode denies that edit. On the Python backend this needs an `agent-coherence` release after 0.15.0; with 0.15.0 or earlier, that read is reported stale. A stop payload with an absent `agent_id` is a normal parent stop; a present-but-malformed one is refused (no-op), never a parent-scoped release.

This is **additive and fail-open**: if a hook payload carries no `agent_id`, the identity resolves to the parent exactly as before — nothing regresses for main-thread or single-session work. It is enforced identically on both coordinator backends.

**Verified against Claude Code v2.1.211** (2026-07-17 live capture): a subagent's `PreToolUse` payload carries `agent_id` (snake_case) — e.g. `"agent_id": "abd7e2b3442d77958"`, which satisfies the coordinator's `^[A-Za-z0-9_-]{1,64}$` validator — plus `agent_type`; main-thread tool calls omit `agent_id`; and `SubagentStop` fires carrying the same `agent_id`, so the scoped release targets exactly that subagent's grants.

## Configuration

The coordinator creates `.coherence/` at your repo root automatically. Inside it:

| File | Purpose | Auto-gitignored |
|---|---|---|
| `state.db` | SQLite-WAL artifact state. Per-artifact MESI state, versions, SHA-256 content hashes. **Never** raw file content. | ✓ |
| `hook.secret` | Bearer token for hook auth, mode `0600`. 32 random bytes hex-encoded. | ✓ |
| `server.pid` | Coordinator process discovery: `<pid>\n<port>\n`, plus `backend=node` from the Node coordinator. The running coordinator holds a lock on it, and a stopping one removes only the port line. Never delete it while a coordinator may run. | ✓ |
| `tracked.yaml` | Your opt-in patterns. A pattern with `**` is a path glob: a `**/` that starts a path segment, with more pattern after it, spans zero or more whole directories, so `**/plan.md` is a file named `plan.md` at any depth and never `myplan.md`; any other `**` matches any run of characters, `/` included; `*` and `?` stay within one directory, and `[` is an ordinary character. A pattern without `**` matches as Python's `fnmatch` does: `*` and `?` also match `/`, so `docs/*.md` reaches `docs/a/b.md`, and `[...]` is a character class. Both coordinator backends read patterns this way, the Python one in `agent-coherence` releases after 0.16.1; earlier releases read every `**` as any run of characters, so their `**/plan.md` also matches `myplan.md`. Commit if you want the tracked set to apply across team checkouts. | Operator's choice |
| `ignored.yaml` | Your opt-out patterns. Same. An entry never takes a strict path out of strict mode. | Operator's choice |
| `strict_mode.yaml` *(library v0.8.2+)* | Per-artifact strict-mode opt-in. Same shape. Same intersection semantics with `tracked_paths`. | Operator's choice |
| `audit.log` *(library v0.8.2+)* | Append-only JSONL of strict-mode denial events. Mode `0600`. Denials only — no command bodies, no user content. | ✓ |
| `caller-principal-<id>.nonce`, `caller-principal-<id>.principal` | Written by the plugin's Node hook client on a workspace the Python coordinator serves: one claim nonce per session and, with `agent-coherence` releases after 0.14.1, the caller principal the coordinator bound to that session. Mode `0600`. Not removed automatically. | ✓ |

`.coherence` must be a real directory, and nothing directly inside it may be a symlink, a FIFO, a socket or a device. A directory mounted at `.coherence` is a real directory, so to keep the state on another disk, mount one there rather than linking `.coherence` or any file in it. On either backend a session start refuses a workspace that breaks this rule before it reads or writes anything under `.coherence`, and so does the Node coordinator; see [Troubleshooting](#troubleshooting) for the message and the fix.

`/agent-coherence:track` and `/agent-coherence:untrack` add one double-quoted entry per line to `tracked.yaml` or `ignored.yaml`. In some cases they write nothing and print `HTTP 400:` with the file name and how to rewrite it: the file does not load as a plain list, or a new line would change what it loads as (a `[ ... ]` list, an indented list, a `...` end marker). On the Python backend this needs `agent-coherence` releases after 0.14.1. Version 0.14.1 and earlier write entries unquoted, so tracking or untracking a pattern that starts with `*`, such as `*.log`, leaves the whole file loading as no entries. Plugin releases 0.3.0 to 0.5.0 did the same on the Node backend; see [Known limitations](#known-limitations) to check a file they wrote.

The Node coordinator and the Node hook client read a policy file only up to 64 KiB (65536 bytes), and before they load it they refuse, as not valid YAML, a file whose lists or mappings nest more than 64 levels deep, where an alias (`*name`) names a list or mapping, whose text is longer than 65536 characters with each alias of a string written out, or that declares a tag handle with a `%TAG` directive. A policy file is a flat list, so one the plugin writes never comes near these bounds. A file past one of them loads as no entries at start-up, with a warning in the coordinator's log that gives the line and column, and `/status` counts it as one rejected pattern (`policy_summary.rejected_pattern_count`). Track and untrack refuse such a file with `HTTP 400`, and refuse an entry that would take the file past a bound, checking the size first; nothing is written. The Python coordinator applies the same bounds in `agent-coherence` releases after 0.17.1; a few unusual shapes that js-yaml and its parser read differently can get different answers.

**Note on `allowedHttpHookUrls`**: hooks are *command-type* (the `agent-coherence-hook-client` subprocess makes the HTTP call internally), not Claude Code's HTTP-type hooks. The `allowedHttpHookUrls` Claude Code policy does NOT apply to this plugin — no allowlist changes are required to install.

## How it works

A lazy-spawned local HTTP coordinator at the parent repo root (`<repo>/.coherence/`) wraps a SQLite-WAL state store implementing the MESI cache-coherence protocol. Plugin hooks are **command-type** (not HTTP-type — Claude Code v2.1.131's hooks.json schema validator rejects URLs containing env-var templates at load time); each hook invokes the `bin/hook-client` shim (Node client preferred, Python `agent-coherence-hook-client` fallback) which reads `.coherence/server.pid` for the port + `.coherence/hook.secret` for the bearer token, checks that the coordinator `server.pid` names still holds its lock on that file (for a Node coordinator, `backend=node`: that its pid still runs, unless the lock shows it held), then POSTs the hook payload to the coordinator. A coordinator that has exited is sent nothing, except in the cases [SECURITY.md](SECURITY.md) lists. Where the plugin's Node client is not installed (no `node` on PATH, or no Node-backend session has built it on this machine yet), the hooks and commands run the `agent-coherence` library's clients, which make the same check in `agent-coherence` releases after 0.15.0. On a workspace the Python coordinator serves, the Node hook client also claims a caller principal for the session once, and sends it with every hook. PreToolUse fires for every `Read`, `Edit`, `Write`, `Bash`, `Grep`; PostToolUse commits writes and triggers peer invalidations; At end of turn, Stop releases every EXCLUSIVE or MODIFIED grant the session holds, including the grant on a file it edited and committed during the turn, and the session keeps a read (SHARED) of each of those files, so its next turn can read and edit them again (on the Python backend, with an `agent-coherence` release after 0.15.0); read grants it already held are left alone; SubagentStop does the same for a stopped subagent's own grants (see [subagent identity](#subagents-and-composite-identity)). In warn mode a session can still edit a file another session changed since its last read; if that edit fails or its turn ends, the session keeps a read of the current version, so its next Read is fresh and no stale warning is shown. Strict mode denies that edit. All HTTP traffic is `127.0.0.1`-bound. The Python coordinator idle-shuts after 15 minutes; the Node coordinator runs until it is stopped, or until its `.coherence/server.pid` is removed or replaced. Only the SessionStart hook starts a coordinator (at startup, resume, `/clear` and compaction), never a tool-use hook ([#265](https://github.com/Cohexa-ai/agent-coherence-plugin/issues/265)); SQLite state rehydrates when it does.

**One file, many spellings.** A macOS disk opens `PLAN.MD` and `plan.md`, or a composed and a decomposed `é`, as one file. At start the Node coordinator learns how the workspace disk folds names, by creating and removing a few probe files inside `.coherence`, and treats every spelling the disk folds together, plus `./` and `//` variants, as that one file: the same holder, the same refusal and the same strict-mode rule, and a `tracked.yaml`, `ignored.yaml` or `strict_mode.yaml` pattern matches every spelling. On a disk that folds nothing, such as a typical Linux disk, names that differ only by case or accent form stay separate files. `/status` shows what the coordinator found as `fold_profile` (`caseless`, `nfd`, `none` or `cannot_tell`, which folds nothing), beside `fold_table_unicode`. A name a client marks as a key (`"name_kind": "key"`), not a workspace file, is matched exactly. The Node hook client follows links, so a file reached through a link is coordinated under the path of the file it names, and a link that points outside the workspace is not coordinated. This applies on either backend wherever the hooks run the Node hook client. The Python coordinator does the same in `agent-coherence` releases after 0.15.0, and `CoherentVolume` and the MCP server used with this coordinator should come from such a release too: older ones compare paths exactly as they spelled them. See [Known limitations](#known-limitations) for what this does not cover.

**A `CoherentVolume` on the Node coordinator.** A `CoherentVolume` from the `agent-coherence` library with `managed` globs, and the library's MCP server built on one, attach to the Node coordinator under either `on_error` and with no option to set, `agent-coherence` 0.15.0 included; a refuse-mode volume (`on_held="refuse"`, in library releases after 0.15.0) attaches too. At attach a volume reads the operator tier of `/status` to check that the coordinator enforces each of its globs. It never starts the Node coordinator and adds nothing to a running coordinator's policy files, so start a Claude Code session in the workspace first, and list the volume's globs in `.coherence/tracked.yaml` and `.coherence/strict_mode.yaml`. Use a library release after 0.15.0: 0.15.0 keeps sending the workspace secret to a coordinator that has exited, and in degrade mode its multi-file `atomic_publish` fails here on every attempt with a message that says to retry. [Known limitations](#known-limitations) lists what differs from the Python coordinator: no snapshot sessions or handoffs, no effect-outcome record, no basis check or commit-landing refusal, `gate()` always holds, no caller principals, no sweep, and a Claude Code session's edit takes a file a volume holds.

## Architecture

Two processes:

- **Claude Code** (the host) — invokes the plugin's command-type hooks at every tool-use boundary.
- **Coordinator** (lazy-spawned subprocess at `<repo>/.coherence/`) — HTTP server bound to `127.0.0.1:<random>`, backed by SQLite-WAL. Implements a MESI cache-coherence subset over a small JSON wire contract.

Two coordinator backends:

- **Python** — canonical, richest feature set. Ships in the `agent-coherence` library on PyPI.
- **Node** — self-sufficient (needs **no Python**): all six hooks, the track/untrack/status CLIs, and strict mode. The six hooks' decision envelopes are at wire-parity with Python (`agent-coherence` releases after 0.14.1) and pinned by the `protocol_corpus` fixtures; the `status` CLI reads `GET /status`, whose envelope is **not** converged between the backends: the `protocol_corpus` fixtures pin the Node default tier's keys and some fields on both backends, such as the session rows and the fold profile, not the whole body. A pre-edit that opts in with `"if_unheld": true` is refused with `other_holder` while another agent holds the file, as on the Python coordinator in `agent-coherence` releases after 0.15.0; Node decides the check and the grant in one SQLite transaction, needs no caller principal for it, and for such a request reclaims a grant held 30 minutes or more (see [Known limitations](#known-limitations)). Ships as `src/` in this plugin and is built into the plugin data dir at first-session provisioning (a built dev checkout's `dist/` is used as-is).

**Selecting the backend.** The default is **`node` for a fresh workspace** and **`python` for an established one** — resolved at `SessionStart` as: `COHERENCE_COORDINATOR_BACKEND` env → `<repo>/.coherence/coordinator_backend` file → guarded default. The default is guarded three ways, and all apply **only** when you haven't chosen explicitly:

- **Established workspaces keep `python`.** If `<repo>/.coherence/state.db` already exists, the store is likely Python-owned, and the Node coordinator deliberately fails closed on a foreign ledger — so defaulting it to Node would leave you with no coordinator. Existing workspaces are left exactly as they were, and stay on the backend that created their store: no tool converts a store between backends (`agent-coherence-coordinator --prepare-for-migration` drains and stops a running Python coordinator, nothing more).
- **A workspace pinned to Postgres gets `python`.** Once the `agent-coherence` library has served a workspace from Postgres, `<repo>/.coherence/registry-backend.json` pins it there. The Node coordinator serves from SQLite only.
- **No `node`/`npm` on PATH → `python`.** The Node bootstrap needs both to self-provision.

To choose explicitly (honored verbatim, guards bypassed), set the env var `COHERENCE_COORDINATOR_BACKEND=node|python`, or write the single word to `<repo>/.coherence/coordinator_backend`:

```bash
mkdir -p .coherence && printf 'node\n' > .coherence/coordinator_backend
```

On a workspace that already has a `state.db`, choose the backend that created it: the other one fails closed on that store, which leaves the workspace with no coordinator and every hook failing open.

On a workspace pinned to Postgres, `node` is refused even when you chose it, whether or not there is a `state.db`: the session start says so and starts no coordinator. A coordinator that already serves the workspace keeps serving it. See [Troubleshooting](#troubleshooting).

The env var takes precedence; an unknown value falls back to `python`. (This file — not a Claude Code plugin setting — is the selection mechanism; the Node zero-Python guarantee is scoped to the platforms with a prebuilt `better-sqlite3` for the pinned Node ABI range. That range is **Node 22, 24, or 25** (`engines.node` = `^22.0.0 || ^24.0.0 || ^25.0.0`): `better-sqlite3` 12.10.0 dropped its Node 20 prebuilts — Node 20 reached end-of-life 2026-04-30 — and never ships them for odd pre-25 majors, so on any other major the bootstrap **refuses up front** rather than fall back to node-gyp, which would need Python and a C++ toolchain. On those majors the plugin runs on the Python backend — a fresh workspace falls back to it automatically, with a stderr note saying why.)

Both backends speak the same hook wire contract, with the exceptions named under [Install](#install); the [`tests/protocol_corpus/`](https://github.com/Cohexa-ai/agent-coherence/tree/main/tests/protocol_corpus) suite in the library repo catches drift. Some library features are served only by the Python coordinator, and the Node coordinator answers their requests with `404`: snapshot sessions, handoffs, the basis check, the [HTTP effect fence](https://github.com/Cohexa-ai/agent-coherence/blob/main/docs/guide.md#effect-fence-over-http) (`POST /hooks/effect-fence`) and the effect-outcome record among them (see [Known limitations](#known-limitations)). Neither backend reads the other's `state.db`, so a workspace stays on the backend that created its store. The library's [guide](https://github.com/Cohexa-ai/agent-coherence/blob/main/docs/guide.md) describes the design.

## Local development

```bash
git clone https://github.com/Cohexa-ai/agent-coherence-plugin
cd agent-coherence-plugin
npm ci
npm run build
npm test
```

To test your local checkout against your normal Claude Code session, add a shell alias:

```bash
alias cce='claude --plugin-dir ~/Code/agent-coherence-plugin'
```

Run `cce` instead of `claude` to load the local plugin alongside your production install. Your normal plugin install stays untouched.

For development against a pushed branch (review, cross-machine testing), point `--plugin-dir` at the worktree path:

```bash
git worktree add ~/Code/agent-coherence-plugin-pr feat/some-branch
claude --plugin-dir ~/Code/agent-coherence-plugin-pr
```

For protocol-corpus tests against both Python and Node backends:

```bash
cd ~/Code/agent-coherence       # the library checkout
npm run build --prefix ~/Code/agent-coherence-plugin
pytest -m protocol_corpus
```

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Agents still hit stale-spec collisions silently | `pip install agent-coherence` step missed, or `agent-coherence-hook-client` not on PATH | Confirm `which agent-coherence-coordinator agent-coherence-hook-client` both resolve. If `pip install` succeeded but binaries aren't found, check that your shell's PATH includes the install prefix's `bin/` (e.g. `~/.local/bin` for user installs). |
| Plugin load failure / silent no-op | Coordinator backend not installed | Run `claude --include-hook-events --output-format stream-json "echo test"` and look for `plugin_errors` in the init event. If `hook-load-failed` appears, the plugin's hooks.json references commands not on PATH. |
| Session start says `agent-coherence started no coordinator for this session: .coherence/<name> is a symlink` | `.coherence`, or an entry directly inside it, is a symlink, which a repository can commit and a setup step can make. The session start refused it before reading or writing anything there, so it started no coordinator for that session | Replace the link with a copy of the file it names, or mount a directory at `.coherence`, then start a new session. Move `state.db` together with its `-wal` and `-shm`: a copy of `state.db` alone loses its history. When the message names `.coherence` itself, replace the link with a real directory and copy in the files you want to keep. Do this with no coordinator running for the workspace: one that an earlier release started through a link keeps running after an update, and a new session can join it, so end it first with `SIGTERM`: from the workspace root, check that `ps -p "$(head -n 1 .coherence/server.pid)" -o command=` names `dist/coordinator.js` or `ccs.cli.coherence_coordinator`, then run `kill "$(head -n 1 .coherence/server.pid)"`. The message ends `is not a directory` when `.coherence` is a file (move it aside), and `is a FIFO, socket or device` for such an entry (remove it). In the name, characters other than ASCII letters, digits, `.`, `_`, `/` and `-` show as `?`. |
| Session start says `the Node backend is selected, but .coherence/registry-backend.json pins this workspace to Postgres` | The `agent-coherence` library has served this workspace from Postgres, and `node` is selected: in `<repo>/.coherence/coordinator_backend`, which an earlier session on the Node backend may have written, or in `COHERENCE_COORDINATOR_BACKEND` | To stay on Postgres, write `python` to `<repo>/.coherence/coordinator_backend` (the main checkout's, for a linked worktree), unset `COHERENCE_COORDINATOR_BACKEND` if it says `node`, and start a new session with the library's Postgres settings (`CCS_REGISTRY_URL` and `CCS_REGISTRY_SCHEMA`) set. To go back to SQLite, follow [Switching stores](https://github.com/Cohexa-ai/agent-coherence/blob/main/docs/guide.md#switching-stores) in the library's guide, then select the backend that created `.coherence/state.db`, if there is one: the other backend refuses it. That is `node` for one an earlier plugin's session start created on the pinned workspace; `agent-coherence-coordinator --check-store` answers `foreign` for such a store. |
| Session start says `.coherence/registry-backend.json pins this workspace to Postgres` and `agent-coherence-coordinator is not on PATH` | Only the Python backend serves a workspace pinned to Postgres, and the session's PATH has no `agent-coherence` library, for example because the library is in a virtual environment that was not active when you started Claude Code | Start Claude Code where `command -v agent-coherence-coordinator` finds the library, with `CCS_REGISTRY_URL` and `CCS_REGISTRY_SCHEMA` set. To install the library, run `pip install "agent-coherence[coherent-row]"`: the extra brings the Postgres driver, which the plain package leaves out. |
| Session start says it is not in a git repository and started no coordinator | The hooks and commands look for the coordinator at the repository root, so outside a git repository they use none, and the session start starts none on either backend | Start the session inside a git repository. |
| A session in a git worktree gets a stale warning, or in strict mode a deny, on a Bash or Grep read of a file that did not change in that worktree | The hooks look for the coordinator at the root of the repository, the main one for a linked worktree. A Bash command's file arguments and a Grep's relative search directory are matched as typed against that root, so `cat plan.md` run in the worktree is checked against the main checkout's `plan.md`. A Grep with no path searches every record from that root, other worktrees' files included. A Read, Edit or Write of the worktree's own file never reaches the main checkout's record | The warning names the file it is about: a path under `.claude/worktrees/<name>/` is that worktree's file, any other path the main checkout's (see [Known limitations](#known-limitations)). Run sessions that must see each other's changes in one checkout. |
| Frequent acquire/release events in `agent-coherence-status` | Per-turn Stop-hook release of every write grant the session holds: EXCLUSIVE, or MODIFIED after a committed edit. After the turn the session shows SHARED on each file it released (on the Python backend, with an `agent-coherence` release after 0.15.0). Normal end-of-turn behavior. | No action. On the Python backend, the `intra_task_acquire_release_total` counter in `--detail metrics` counts committed edits. The Node coordinator's metrics tier carries no counters yet. |
| `state.db` corrupted | Power loss during WAL checkpoint, or SQLite version mismatch | Back up `.coherence/state.db` first — as of the durable-retention schema (issue #55) it holds retained version content, and in a mixed Python/Node workspace the sibling coordinator's live coordination state. Only if the file is genuinely unreadable, remove it to let the next spawn start fresh (this loses retained content); never remove it to "reset" a healthy store. |
| Coordinator process won't die | A coordinator stuck while stopping, or a stale `server.pid` after a crash | A stale `server.pid` needs nothing: the next coordinator locks and rewrites it. To stop a stuck coordinator, check that `ps -p "$(head -n 1 .coherence/server.pid)" -o command=` names it (`dist/coordinator.js` on the Node backend), then `kill -9` that pid. Never delete `server.pid` while a coordinator may run: the lock that keeps a workspace to one coordinator is on that file, so a Python coordinator, or a Node coordinator from plugin 0.6.0 or earlier, keeps running unseen and a second one starts beside it. |
| A command exits 2 with `no coordinator running for this workspace (… which no longer holds the workspace lock); start one` or a message ending `; nothing was sent` | The coordinator `.coherence/server.pid` names has exited or was replaced, so the command sent nothing, not even the workspace secret | Start or resume a Claude Code session in the workspace, then run the command again. Hooks answer nothing until then, except that an edit of a strict file is denied while `.coherence/hook_on_held` is set to `refuse`. [SECURITY.md](SECURITY.md) lists the cases the check cannot see. |
| `hook.secret` compromised | Same-user attack or accidental leak | Stop all sessions, `rm .coherence/hook.secret` (the next spawn re-mints it), restart Claude Code. Remove only the secret — `rm -rf .coherence/` also destroys `state.db`'s retained content + live coordination state. v0.2.x will support hot rotation without restart. |
| *(v0.2 strict mode)* agent keeps retrying after strict deny | Expected. The model typically stops retrying after 2-5 attempts. | No action — the deny IS the signal. The operator sees the deny in the transcript and can decide how to proceed. |
| *(v0.2 strict mode)* `agent-coherence-migrate-deny` exits with "NOT a descendant" | Symlink-containment check refused: the CLAUDE.md / AGENTS.md canonical path escapes the workspace root | Verify with `realpath CLAUDE.md`. If the symlink is intentional and points inside the workspace, the canonical-path check still rejects — the helper is intentionally strict. Use `agent-coherence-migrate-rules` for the looser flow. |
| Bash permission prompt fires every time a plugin slash command runs (e.g., `/agent-coherence:status`) | Claude Code does not currently allow plugins to ship a default `permissions.allow` for their own bundled binaries — only `agent` and `subagentStatusLine` keys are supported in plugin-root `settings.json` per the [plugins-reference](https://code.claude.com/docs/en/plugins-reference). Tracked upstream. | Add the allowlist to your workspace `.claude/settings.local.json` once per workspace — see § Allowlisting the plugin's bundled binaries below. |

### Allowlisting the plugin's bundled binaries

The plugin's slash commands and SessionStart hook invoke five console-script binaries: four shipped as `bin/` shims (`agent-coherence-status`, `agent-coherence-track`, `agent-coherence-untrack`, `agent-coherence-migrate-deny`) plus the library's `agent-coherence-coordinator`. Claude Code's per-command permission gate fires on each one unless they're in your workspace's `permissions.allow`. To suppress the prompts, append this block to your `.claude/settings.local.json` (workspace-local, per-user, gitignored by default):

```json
{
  "permissions": {
    "allow": [
      "Bash(agent-coherence-status:*)",
      "Bash(agent-coherence-track:*)",
      "Bash(agent-coherence-untrack:*)",
      "Bash(agent-coherence-coordinator:*)",
      "Bash(agent-coherence-migrate-deny:*)"
    ]
  }
}
```

If your `.claude/settings.local.json` already exists, merge the `permissions.allow` array with whatever's already there. Re-running a plugin slash command after this edit should execute without a prompt.

If your team wants the same allowlist committed for everyone, put the block in `.claude/settings.json` (workspace-shared, version-controlled) instead. Same shape, different file.

The plugin-shipped path requires a Claude Code platform change — tracked in [anthropics/claude-code#62616](https://github.com/anthropics/claude-code/issues/62616) (filed 2026-05-26).

## Known limitations

| Issue | Impact | When it matters |
|---|---|---|
| Native Windows not supported | `fcntl` lock primitive is POSIX-only | Use WSL2 on Windows. v0.2.x ships an `os.O_EXCL` fallback. |
| `DECISIONS.md` is a default tracked file on the Node coordinator only | The Python coordinator's defaults do not include it, so on a workspace it serves `DECISIONS.md` is untracked: a stale read gets no warning, a `strict_mode.yaml` entry for it is not enforced, and an untrack of it is never refused. `/status` reports 9 default patterns on Node and 8 on Python | On a Python-backend workspace that relies on it, add `- "DECISIONS.md"` to `.coherence/tracked.yaml`. Tracked in [#228](https://github.com/Cohexa-ai/agent-coherence-plugin/issues/228). |
| `agent-coherence-migrate-deny` needs Python | The `permissions.deny` suggestion helper is not part of the zero-Python Node surface — and since fresh workspaces now default to Node, a default install cannot run this helper | Install `agent-coherence` (Python) to run the migrate-deny helper, or hand-write the `permissions.deny` rules. All runtime hooks + strict mode work without Python on the Node backend. |
| Hot `hook.secret` rotation not supported | v0.2 ships stop-rotate-restart procedure | If the secret is compromised, follow the troubleshooting row above. v0.2.x will add hot rotation. |
| Bypass class: interpreters not in detector list | `ruby -e`, `node -e`, `perl -pe < file` can read tracked-strict artifacts | Operator-supplied `permissions.deny` rule per language. The `bash_path_detector` is intentionally curated; obfuscated bypass is documented as out-of-scope. |
| Bypass class: shell-redirect reads | `tee /dev/null < tracked.md` reads the file but isn't a `cat tracked.md` invocation | **NOT closed by `permissions.deny`** (no platform syntax for shell-redirect file arguments). Terminal limitation. |
| Bypass class: diff-as-reader | `diff /dev/null tracked.md` reads the file content | Adding `diff`/`cmp` to `bash_path_detector` list is on the v0.2.x backlog. |
| HTTP-type hooks not viable on v2.1.131 | hooks.json URL templating fails strict-URL schema validation at load time | v0.2 ships command-type hooks via `agent-coherence-hook-client` — works on v2.1.131. If a future Claude Code version supports URL templating, an HTTP-type variant can be added as a perf optimization. |
| `claude agents` subcommand not in coverage scope | The v2.1.131 subcommand is a management UI, not a session spawner; no PreToolUse hooks to capture | Use Agent View sessions that share one checkout, multi-terminal, or Task-tool subagents (all in scope). |
| Sessions are warned about each other's changes only within one checkout | The hooks look for the coordinator at the root of the repository, the main one for a linked git worktree, and record each file under its path from that root. A worktree inside the repository's directory, such as one under `.claude/worktrees/`, keeps separate records: its `plan.md` is recorded as `.claude/worktrees/<name>/plan.md`, so a Read, Edit or Write in one worktree is not warned about another worktree's edits. A Grep with no path searches every record from the repository root, other worktrees' files included, so it can warn about, or in strict mode be denied over, another worktree's file. A worktree outside the repository's directory gets no coordination: the hooks skip a Read, Edit or Write of its files. Inside a nested worktree only `plan.md`, `task.md` and `spec.md` match the default tracked patterns; the other defaults match from the repository root only. In any worktree, a relative path in a Bash command or a Grep is matched as typed against the repository root (see the Bash and Grep row below), so it reaches the main checkout's file | Run sessions that must see each other's changes in one checkout. |
| Single-user, single-host workstation only | Trust boundary is the OS user; `hook.secret` mode 0600 is the load-bearing fence | Not suitable for shared developer machines, CI runners with multiple developers, or cross-host coordination. |
| The caller principal does not separate local processes | Its files sit in `.coherence/`, which any process running as your OS user can read | It lets the Python coordinator refuse a client that never claimed the session or presents the wrong principal; it does not tell two processes of the same user apart. Same trust boundary as `hook.secret`. |
| On the Python backend with `agent-coherence` 0.16.0 or earlier, a Read never clears a strict deny | That coordinator leaves a denied session's grant revoked, so every retried Read is denied, while a retried Bash read is allowed (see [Strict mode](#strict-mode)). Its deny text still tells the agent to re-read with the Read tool | Use an `agent-coherence` release after 0.16.0. Until then, when an agent stops on a strict deny, tell it to read the file with a Bash command such as `cat` and run that command again. Tracked in [Cohexa-ai/agent-coherence#242](https://github.com/Cohexa-ai/agent-coherence/issues/242). |
| A Read and a Write sent in one message, or a Read of part of a file, can let a write from an old copy through in strict mode | After a stale deny, the session's next Read of the recorded bytes is allowed and counts as reading the current version. A Write the agent sent in the same message as that Read, or built after reading only part of the file, can carry content from its old copy, and it is allowed | Have agents read a strict file whole, in a message of its own, before they write it. Tracked in [Cohexa-ai/agent-coherence#624](https://github.com/Cohexa-ai/agent-coherence/issues/624). |
| A coordinator restart costs one more strict deny | The record that a session was denied a stale file lives in the coordinator's memory, so after a restart that session's next Read of the file is denied once more | None needed: the Read after that deny is allowed. |
| A `CoherentVolume` from `agent-coherence` 0.16.0 or earlier keeps a strict deny only until it reads twice | Such a volume's plain reads carry none of the fields that mark a read as not coming from the Claude Code hooks, so the coordinator lets its second read of a file whose copy went stale through, and a later `write()` of a buffer built before a peer's commit is allowed | Use a volume from an `agent-coherence` release after 0.16.0. Tracked in [Cohexa-ai/agent-coherence#629](https://github.com/Cohexa-ai/agent-coherence/issues/629). |
| A policy file an earlier release broke loads as no entries | Plugin releases 0.3.0 to 0.5.0, and `agent-coherence` 0.14.1 and earlier, wrote a pattern that starts with `*` unquoted (`- *.md`). That line is not valid YAML, so at start-up the whole file loads as no entries. A strict path whose tracked glob was lost that way is no longer enforced, and no session is warned. `/status` counts the file as one rejected entry (`policy_summary.rejected_pattern_count`) on the Node coordinator and on `agent-coherence` 0.15.0 and later | After upgrading, open `.coherence/tracked.yaml` and `ignored.yaml` and quote any entry that starts with `*` (`- "*.md"`). Track and untrack now refuse such a file with `HTTP 400` and say how to rewrite it. |
| Compaction re-grounding: one residual duplicate | A mid-loop deferred delivery is later followed by the platform re-rendering the compaction attachment at the next user turn; the two sightings can differ if state moved between them | The staler rendering is the later one — the payload's closing line ("a more recent read supersedes this notice") and event-anchored wording make the duplicate benign. |
| Compaction re-grounding: first compaction after upgrade can't flag staleness | The last-observed comparand starts NULL for rows recorded before the upgrade, and never-observed rows are deliberately never flagged | Staleness detection becomes accurate as sessions read/commit after the upgrade. Not a bug — the alternative (flagging never-observed rows) would false-alarm on every untouched artifact. |
| Compaction re-grounding: fail-open loss on a cold coordinator | If the coordinator is down or still starting at the compact boundary, the SessionStart hook emits `{}` and that compaction's re-grounding is lost on both paths | Rare mid-session (the coordinator is warm). The hooks fail open: a coordinator that cannot answer blocks nothing, except an edit of a strict file while `.coherence/hook_on_held` is set to `refuse` (see [Strict mode](#strict-mode)). |
| The Node coordinator skips the pre-edit disk check while another session holds an uncommitted write claim | The Node coordinator records no heartbeats, so it cannot tell a session whose write is still landing from one that abandoned its claim (it crashed, or its edit was refused at the permission prompt); the Python coordinator in `agent-coherence` releases after 0.15.0 checks once that session has been silent for 5 seconds | The next session to edit the file misses the out-of-band notice once: its own claim revokes the abandoned one, so later edits are checked. The notice is advisory: nothing is denied either way. |
| A hook that rewrites a file after Claude Code writes it, such as a formatter, can make the session's own change look out of band | The coordinator records the hash the post-edit hook read; a later rewrite leaves the file on disk different from that record, and no commit explains it | After 5 seconds, a strict-mode Read of the file by that session is denied until an `Edit` or `Write` commits it again, and a warn-mode Read carries the notice. The Node coordinator and the Python coordinator in `agent-coherence` releases after 0.15.0 behave this way. With 0.15.0 a warn-mode Read carries `hash_differs` but no notice. |
| An ordinary pre-edit still takes a file from an agent that opted in | Acquire-or-fail (`"if_unheld": true` on a pre-edit) is decided only for the request that sends it. A pre-edit without it takes the file from any holder as before, including one whose own pre-edit opted in. The plugin's own hooks send every pre-edit without it, except an edit of a strict file while `.coherence/hook_on_held` is set to `refuse` (see [Strict mode](#strict-mode)) | The refusal protects a file only while every agent editing it opts in. The Python coordinator in `agent-coherence` releases after 0.15.0 behaves this way too. A Claude Code session's edit takes a file a refuse-mode `CoherentVolume` holds unless that setting is on and the file is strict, so on a workspace whose other writers are Claude Code sessions, refuse mode otherwise protects a volume's files only from other refuse-mode volumes. |
| Acquire-or-fail does not check an untracked path | An opted-in pre-edit on a path the coordinator does not track, or on a held path untracked afterwards, is admitted with `{"ok": true}` unchecked. A strict path stays tracked even when `ignored.yaml` lists it, so it is still checked | Opt in on tracked paths, such as strict-mode paths. The Python coordinator in `agent-coherence` releases after 0.15.0 behaves this way too, for a request that carries its caller principal. |
| On Node, an opted-in pre-edit needs no caller principal | The Node coordinator issues no principals, so it cannot tell who sent a session id. A request that sends the holder's own session id, and its subagent id if it has one, is admitted as the holder's own repeat. The Python coordinator in `agent-coherence` releases after 0.15.0 answers `HTTP 400` to an opted-in request without a principal. A refuse-mode `CoherentVolume` gets no principal from the Node coordinator either, and sends its opted-in writes without one | The refusal holds between clients that each send their own session id, not against a local process that sends another agent's. Same trust boundary as `hook.secret`. |
| Node's `other_holder` refusal has no counter and no `handoff` key | The Python coordinator in `agent-coherence` releases after 0.15.0 counts each refusal in `/status` (`pre_edit_other_holder_denials_total`) and, on a path with a targeted-grant handoff record, ends the refusal with a `handoff` key. The Node coordinator has no handoff, and its metrics tier carries no counters | On a Node-backend workspace, count refusals from the answers, not from `/status`, and treat the `handoff` key as optional. |
| Node's opted-in check holds within one workspace's store | The holder check and the grant are one SQLite transaction on `.coherence/state.db`, and one coordinator serves a workspace ([#217](https://github.com/Cohexa-ai/agent-coherence-plugin/issues/217)), so no other grant lands between the check and the grant | Agents that use a different store, such as on another host, are not checked against each other; see the single-host row above. |
| On Node, an opted-in pre-edit reclaims a grant held 30 minutes or more, even from an agent still working | The Node coordinator has no background sweep, so the opted-in request applies the ceiling the Python coordinator's sweep applies (there 1800 s by default). When another agent has held the file EXCLUSIVE or MODIFIED for 30 minutes or more, counted from its first grant in a continuous hold, the request reclaims the file instead of being refused: the holder's grant is revoked, the holder is told at its next admitted tool call or its re-grounding after compaction, and `coordinator.log` records the reclaim. A grant with no recorded start time is never reclaimed. The 30 minutes are fixed on Node | It bounds how long a crashed or interrupted session keeps a file from opted-in callers. It bounds one holder's continuous hold, not a refused caller's total wait: a subagent refused on a file its parent holds, whose Stop comes only after the subagent's run, is refused again if another opted-in caller, such as a sibling subagent, reclaims the file first and so starts a new 30-minute hold. An agent that holds one file for 30 minutes or more while an opted-in caller asks for it loses the grant mid-work. A refuse-mode `CoherentVolume` that exits without `close()` keeps other refuse-mode volumes off its files until an opted-in request reclaims each one, once it has held it 30 minutes. |
| A turn ended by a user interrupt or an API error releases nothing | Claude Code runs the Stop hook, which releases a session's write grants, only when a turn completes normally. A turn you interrupt, or one that ends on an API error, sends nothing, so the session keeps its EXCLUSIVE and MODIFIED grants into later turns | On Node, an opted-in pre-edit on those files is refused until that session completes a turn normally, or until 30 minutes from its first grant, when the request reclaims the file. An ordinary pre-edit takes them as before. |
| A reclaimed holder's write can land after the reclaim | The coordinator decides at the hooks; it cannot stop an Edit or Write it already admitted. A holder whose grant is reclaimed while its edit is still running can write the file after the new holder was admitted. When that holder held EXCLUSIVE, the new holder's admit skips the out-of-band disk check, as it does while any write may be in flight, and the reclaimed holder's commit is then refused, so its bytes are on disk but not recorded | Only a grant held 30 minutes or more is reclaimed. The two edits can overwrite each other; an agent told its grant was reclaimed should read the file again before editing it. |
| An opted-in request its client abandoned under a busy store can still take a free file | While another process holds `.coherence/state.db`'s write lock, each SQLite write a request makes waits up to 1.5 s for it, and the wait blocks the Node coordinator, which sets no deadline on a request. A request whose client has stopped waiting, such as the plugin's own opted-in edit once its 5-second deadline has passed, is still decided: on a file no other agent holds, that client's agent is granted it without knowing | Other opted-in callers are refused on that file until the agent's grants are released at the end of its turn, an ordinary pre-edit takes the file, or an opted-in request reclaims it 30 minutes after the grant. |
| A `CoherentVolume` attaches only to a Node coordinator that is already running and lists its globs | A volume with `managed` globs never starts the Node coordinator and adds nothing to a running coordinator's policy files. At attach it checks that the coordinator enforces each of its globs: listed, spelled as the volume declares it, in `strict_mode.yaml` and `tracked.yaml` and not in `ignored.yaml`; otherwise it fails closed. A volume built while no coordinator runs writes its globs and starts the Python coordinator, which refuses a store the Node coordinator created | Start a Claude Code session in the workspace first; its session start starts the Node coordinator. To add a glob while the coordinator runs, add it to `.coherence/strict_mode.yaml`, then run `/agent-coherence:track <glob>`, which adds it to `tracked.yaml` and reloads the policy. Do not stop the coordinator to fix a refused attach: the next volume would start the Python coordinator, which refuses the store. |
| On Node, a `CoherentVolume` has no snapshot sessions or handoffs | The Node coordinator answers the snapshot-session routes (`/session/begin`, `/session/commit_all`) and the `/handoff/*` routes with 404, so a multi-file `atomic_publish` and the handoff methods do not run there, and a retry gets the same answer. A single-file `atomic_publish` takes the compare-and-swap path and lands. With `agent-coherence` 0.15.0 in degrade mode, a multi-file `atomic_publish` raises `CommitUnconfirmed`, saying the transport failed and to retry, on every attempt | Land each file with its own `write_cas_at`; a set of files that must land all or nothing needs a workspace the Python coordinator serves. Releases after 0.15.0 raise an error that names the route. |
| On Node, a `CoherentVolume`'s `gate()` always holds | The Node coordinator reports no ownership generation, so `gate()` can never confirm that the volume still holds its grant, and holds every time | For an effect that is itself a write, use `write_cas_at`. |
| On Node, there is no effect-outcome record | The Node coordinator does not serve the library's [effect-outcome record](https://github.com/Cohexa-ai/agent-coherence/blob/main/docs/guide.md#effect-outcome-record) and answers its requests with `404`. A `CoherentVolume`'s `effect_begin`, `effect_settle` and `get_effect_record` raise `EffectRecordUnsupported`, the library's MCP server's effect tools answer `effect_record_unsupported`, and `agent-coherence-effect-settle` and `agent-coherence-effect-record` exit `4` while the Node coordinator runs. Nothing is recorded, and a retry gets the same answer | To record whether a side effect already ran, use a workspace the Python coordinator serves, with `agent-coherence` 0.17.0 or later, selected before the workspace's first session (see [Install](#install)). No tool converts a store the Node coordinator created; a separate clone of the repository is a new workspace, while a linked worktree shares the main checkout's workspace. |
| On Node, there is no basis check | The Node coordinator does not serve `/basis/check` or `/basis/commit`, and its pre-read never reports a registration. So a `CoherentVolume`'s `read_for_basis` raises `BasisCheckAbsent`, and `check_basis` and `commit_if_basis` raise it on the route's `404`: nothing ran, and a retry gets the same answer | To act only while every input a review or approval read is still unchanged, use a workspace the Python coordinator serves (see [Install](#install)). |
| On Node, there is no commit-landing refusal | The Node coordinator ignores the `on_commit_landing` key a `CoherentVolume`'s `write()` sends and advertises no `pre_edit_commit_landing`. A plain `write()` made while another session's compare-and-swap commit of the file is still reaching disk is admitted, and the commit's bytes overwrite it when they land | Use one write path per file, plain `write()` or compare-and-swap, never both (see [Mixing plain and compare-and-swap writers](https://github.com/Cohexa-ai/agent-coherence/blob/main/docs/guide.md#mixing-plain-and-compare-and-swap-writers)). |
| Cross-backend parity is the hook envelope, not every surface | `protocol_corpus` pins the seven POST hook surfaces on both backends — the decision envelope (`permissionDecision`, `permissionDecisionReason`, `status`) and the SessionStart re-grounding prose. Three surfaces sit outside it: `GET /status` is pinned on both backends only field by field, such as the session rows and the fold profile, and its envelope differs by design; `GET /health` has **no** cross-backend fixture (it is Node-only); preemption-notice prose shares no byte-identical line between the two renderers, although both send a notice to the same sessions (only those that lost an EXCLUSIVE or MODIFIED grant). A reclaim notice is worded differently on each backend too. One hook answer also differs: after a reclaim, the reclaimed holder's next commit of the file is refused on Node with `commit_not_allowed`, as any commit without a grant, and its reclaim notice stays queued for its next admit, while the Python coordinator's answer carries `reclaimed: true` | Read `/status` as backend-specific — parse it defensively and do not port a consumer between backends without re-checking. Notice prose is model-facing context, not a machine contract, so the wording divergence is cosmetic there. A client that commits must read both reclaim answers as a refused commit. Background in [#138](https://github.com/Cohexa-ai/agent-coherence-plugin/issues/138). |
| A mount inside the workspace that folds names differently from the workspace's disk | The coordinator classifies only the disk that holds the workspace and its `.coherence`. Under a folding mount inside a workspace whose disk folds nothing, spellings of one file stay separate records, so they do not meet each other's grants. Under a mount that folds nothing inside a folding workspace, two files that differ only by case or accent form share one record: spurious conflicts, never a lost write | Keep the workspace on one disk, or use one spelling per file under such a mount. |
| Folding set per directory is not detected | Linux ext4's per-directory case folding (the casefold attribute, `chattr +F`) is not modeled, so spellings of one file in such a directory can get separate records | Use one spelling per file in such a directory. |
| HFS+, exFAT and FAT disks fold nothing | Their answers to the start-time probe match no profile the coordinator knows, so `/status` shows `fold_profile: cannot_tell` and each spelling keeps a record of its own, as on plugin 0.6.0 | Use one spelling per file on such a disk. |
| Characters newer than Unicode 17 are not folded | The fold table is pinned to Unicode 17.0.0 (`fold_table_unicode` on `/status`), so a character added after that version is left as sent, as on plugin 0.6.0, even where the disk folds it | Only names with such characters are affected. |
| A `?` or a `[...]` class in a pattern stands for one character | Where one character folds to several, a pattern can miss a spelling: a strict `stra?e.md` does not match a request spelled `STRASSE.MD` unless the file on disk is spelled `straße.md` | Add the spelled-out form (`strasse.md`) as its own entry. |
| A `[...]` class that names more than 64 characters, or holds a range written high to low, is not folded | Such a class (`[z-a]`, or one wider than 64 characters) meets the folded name as written, so a pattern can miss a spelling in another case. A narrower class, a negated one included, is folded with the name: on a disk that folds case, a strict `docs/[A-Z]*.md` holds `docs/plan.md`, and so does `docs/[!a-z]*.md` | Name both cases in the class, or split it into narrower patterns. |
| A hard link gives one file a second identity | The coordinator folds spellings of one name, not different names: two hard-linked names are two records, each with its own grants | Avoid hard links to tracked files. |
| Bash and Grep paths are matched as typed | A Bash command's file arguments, and a Grep's search directory given relative to the workspace, are folded by spelling but not resolved: a link among them is not followed, and a Bash argument written as an absolute path does not reach the record of the workspace file it names | A Read, Edit or Write through a link reaches the file the link names; a Bash or Grep path through it reaches the link's own path. |
| A key record an older build created can be taken for a file | Records carry their kind only from plugin 0.7.0 on. A record an older build created for a name that is not a file, such as a row or object key the `agent-coherence` library sends, is treated as a file when it is spelled like an existing workspace file | Only stores that older builds shared between hook sessions and the library's key-based sessions are affected. |
| A coordinator without its single-writer lock folds nothing | On Linux without `perl` or `flock(1)`, or on a file system that refuses the lock, the Node coordinator runs unlocked ([#217](https://github.com/Cohexa-ai/agent-coherence-plugin/issues/217)); it then folds and merges nothing, names are tidied and matched exactly, and `/status` shows `fold_profile: cannot_tell` | Install `perl` or `flock(1)` (util-linux or BusyBox). |

### Resolved in v0.2–v0.3

- **Strict mode** (`permissionDecision: "deny"`). Per-artifact opt-in via `.coherence/strict_mode.yaml`. Multi-tool surface (Read / Edit / Write / Bash / Grep) prevents the model from routing around denied Read via `bash cat plan.md`.
- **`TERMINAL_DENIAL_CLASSES` structural invariant** — code paths emitting `permissionDecision: "allow"` route through a single `emit_allow` helper that refuses to convert strict-mode denials. Parameterized integration test + AST-based meta-test guard against future regression.
- **`agent-coherence-migrate-deny` CLI** — STDOUT-only, symlink-contained sibling to v0.1.1's `agent-coherence-migrate-rules`.
- **Strict-mode telemetry** — `strict_mode_denials_total`, `strict_mode_routed_around_via_bash_total`, `audit_log_mode_drift_total` counters in `/status?detail=metrics`. Minimal denial-only `.coherence/audit.log` JSONL surface.
- **Cross-implementation protocol corpus** — Python ↔ Node coordinator wire-shape parity tests in the library repo, run as a dedicated CI job.

## FAQ

### Do I need to opt every file into strict mode?

No. Strict mode is per-artifact opt-in via `.coherence/strict_mode.yaml`. Most operators leave it empty — warn mode (the default for every tracked artifact) measured 100% re-read-or-acknowledged in the N=80 pre-launch evaluation. Strict mode is for the small set of artifacts where the cost of a silent stale-edit is unacceptable.

### Does it phone home?

No. The plugin makes **zero outbound HTTP requests**. The coordinator binds only to `127.0.0.1` and never connects to any external service. `agent-coherence-status` is the only telemetry surface and it is operator-pulled, never plugin-pushed. See [PRIVACY.md](PRIVACY.md) for the full statement.

### Why isn't it on npm?

The plugin's `package.json` is `"private": true` by design. Distribution is via the Claude Code marketplace catalog, not npm. Marketplace install is one-click; npm publication would just be a redundant distribution channel. Revisit if v0.3 multi-target work needs npm as a distribution surface for the converter-layer.

### Can I use it with Cursor / Codex / Copilot?

Not in v0.2. The plugin's hook surface is Claude-Code-specific. Multi-target support is tracked for v0.3 behind a converter-layer plan. The closest reference shape is [EveryInc/compound-engineering-plugin](https://github.com/EveryInc/compound-engineering-plugin), which ships skills + agents (not hooks) and uses a Bun-based converter.

### How do I upgrade from v0.1.1?

Two steps:

1. **Rotate the `hook.secret`.** v0.1.1 secrets were generated under the warn-mode threat model; v0.2's strict-mode hard guardrails warrant a fresh secret. Procedure: stop any running `claude` sessions in your workspace → `rm <repo>/.coherence/hook.secret` → restart any `claude` session, which lazy-spawns the coordinator and generates a fresh secret.
2. **Bump the plugin install.** `/plugin install agent-coherence@agent-coherence` re-resolves the latest published tag from the marketplace catalog.

Strict mode is opt-in — your existing workspaces stay warn-only until you add patterns to `.coherence/strict_mode.yaml`.

### Where do I see all the operator commands?

See the [Commands](#commands) table above. Slash commands shell out to the corresponding console scripts the library installs.

### How do I report a security issue?

See [SECURITY.md](SECURITY.md). Preferred channel is GitHub's "Report a vulnerability" feature on the [security tab](https://github.com/Cohexa-ai/agent-coherence-plugin/security); fallback is `security@agent-coherence.dev`. 72h response-time SLA.

### Where is release history?

[GitHub Releases](https://github.com/Cohexa-ai/agent-coherence-plugin/releases) is the canonical surface. [CHANGELOG.md](CHANGELOG.md) at the repo root mirrors it in Keep-a-Changelog format.

## About Contributions

PRs are welcome. The posture is **maintainer-curated**, not auto-merge:

- Bug reports + reproductions: 72h triage SLA. Use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.md).
- Feature requests: no SLA. Use the [feature request template](.github/ISSUE_TEMPLATE/feature_request.md) or open a [GitHub Discussion](https://github.com/Cohexa-ai/agent-coherence-plugin/discussions) to talk it through first.
- Install-troubleshooting questions: use the [install-troubleshooting template](.github/ISSUE_TEMPLATE/install_troubleshooting.md) — it asks for the diagnostic info that lets the maintainer repro in <5 min.
- PRs: reviewed via `gh pr view` + Claude-assisted review (mirror of the workflow this repo uses on its own changes). Expect 1-3 review cycles before merge; never auto-merged. Include tests for new behavior, update tests for changed behavior.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the pre-PR checklist + branching convention. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) (Contributor Covenant 2.1) applies to all participants in Issues / Discussions / PRs.

## Release

Releases follow [SemVer 2.0](https://semver.org/spec/v2.0.0.html); the canonical version-tag history is in [CHANGELOG.md](CHANGELOG.md). See [GitHub Releases](https://github.com/Cohexa-ai/agent-coherence-plugin/releases) for tagged artifacts.

## License

Apache-2.0. See [LICENSE](LICENSE).

Third-party data: `src/fold_data/fold_table.json` is derived from the Unicode Character Database and is distributed under the Unicode License v3, whose notice the file carries in its `license` field and [src/fold_data/LICENSE-UNICODE](src/fold_data/LICENSE-UNICODE) repeats.

## Links

- Underlying library: [Cohexa-ai/agent-coherence](https://github.com/Cohexa-ai/agent-coherence)
- Discovery / book a call: [agent-coherence.dev/plugin](https://agent-coherence.dev/plugin)
- Issue tracker: [github.com/Cohexa-ai/agent-coherence-plugin/issues](https://github.com/Cohexa-ai/agent-coherence-plugin/issues)
- Discussions: [github.com/Cohexa-ai/agent-coherence-plugin/discussions](https://github.com/Cohexa-ai/agent-coherence-plugin/discussions)
- Security: [SECURITY.md](SECURITY.md)
- Privacy: [PRIVACY.md](PRIVACY.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
- Code of Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
