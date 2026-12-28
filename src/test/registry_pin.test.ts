/**
 * The Node coordinator serves from SQLite only, so it refuses a workspace the
 * library has pinned to Postgres. Before, it started there, and the records it
 * kept in state.db were not the ones the Postgres registry holds.
 *
 * Every start here is the compiled coordinator in a child process.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT_REFUSED } from '../coherence_dir.js';
import { registryPinRefusal } from '../registry_pin.js';
import { pidFileOf, startCoordinator, within, type Coordinator } from './coordinator_process_fixture.js';
import { holdPidFileLock, killAndWait } from './pid_lock_fixture.js';
import { pinPathOf, pinToPostgres } from './registry_pin_fixture.js';

function withWorkspace(run: (ws: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const ws = mkdtempSync(join(tmpdir(), 'registry-pin-'));
    try {
      await run(ws);
    } finally {
      rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };
}

/** The exit code and stderr of a start that exits on its own; one that serves instead is killed. */
async function outcomeOf(coordinator: Coordinator): Promise<{ code: number | null; stderr: string }> {
  // 'close', not 'exit': by then the whole of stderr has been read.
  const closed = new Promise<number | null>((resolve) =>
    coordinator.child.once('close', (code) => resolve(code))
  );
  try {
    const code = await within('the start to exit', closed, 10_000);
    return { code, stderr: coordinator.stderr() };
  } finally {
    await killAndWait(coordinator.child);
  }
}

function refusalLine(ws: string): string {
  return (
    `agent-coherence-coordinator: refusing ${pinPathOf(ws)}: it pins this workspace to Postgres, and the ` +
    'Node coordinator serves from SQLite only. Start the Python coordinator instead. To go back to SQLite, ' +
    'see "Switching stores" in the guide of the agent-coherence library.\n'
  );
}

test(
  'a coordinator refuses a workspace pinned to Postgres and leaves its files alone',
  withWorkspace(async (ws) => {
    pinToPostgres(ws);
    // What a coordinator that died without stopping leaves.
    writeFileSync(pidFileOf(ws), '999999\n4242\n');
    const pin = readFileSync(pinPathOf(ws), 'utf8');

    const seen = await outcomeOf(startCoordinator(ws));

    assert.deepEqual(seen, { code: EXIT_REFUSED, stderr: refusalLine(ws) });
    assert.deepEqual(readdirSync(join(ws, '.coherence')).sort(), ['registry-backend.json', 'server.pid']);
    assert.equal(readFileSync(pidFileOf(ws), 'utf8'), '999999\n4242\n');
    assert.equal(readFileSync(pinPathOf(ws), 'utf8'), pin);
  })
);

test(
  "a coordinator refuses whatever is at the pin's name, as the library does",
  withWorkspace(async (base) => {
    // The library refuses a pin it cannot read too, so no content makes a Node start right.
    const plant: Record<string, (path: string) => void> = {
      'an empty file': (path) => writeFileSync(path, ''),
      'a pin of another format': (path) => writeFileSync(path, '{"format": 2}\n'),
      'a directory': (path) => mkdirSync(path),
    };
    const starts = Object.entries(plant).map(async ([what, put], index) => {
      const ws = join(base, String(index));
      mkdirSync(join(ws, '.coherence'), { recursive: true });
      put(pinPathOf(ws));
      const { code, stderr } = await outcomeOf(startCoordinator(ws));
      return [what, { code, refused: stderr === refusalLine(ws) }] as const;
    });
    assert.deepEqual(
      Object.fromEntries(await Promise.all(starts)),
      Object.fromEntries(Object.keys(plant).map((what) => [what, { code: EXIT_REFUSED, refused: true }]))
    );
  })
);

test(
  'on a pinned workspace another coordinator serves, a start gives way to it as on any other',
  withWorkspace(async (ws) => {
    pinToPostgres(ws);
    // No backend line: a Python coordinator, the one that may serve here.
    const holder = await holdPidFileLock(pidFileOf(ws), { publish: 'PID\n4242\n' });
    try {
      const { code, stderr } = await outcomeOf(startCoordinator(ws));
      assert.equal(code, 0, stderr);
      assert.match(stderr, /another coordinator holds .*server\.pid; exiting/);
      assert.doesNotMatch(stderr, /refusing/);
    } finally {
      await killAndWait(holder);
    }
  })
);

test(
  'a pin written while a start waits for the workspace lock is refused too',
  withWorkspace(async (ws) => {
    // The library writes the pin while it holds this lock, so a check made
    // before the lock could pass and then serve beside a new pin.
    mkdirSync(join(ws, '.coherence'), { recursive: true });
    const holder = await holdPidFileLock(pidFileOf(ws));
    try {
      const coordinator = startCoordinator(ws);
      const outcome = outcomeOf(coordinator);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      pinToPostgres(ws);
      await killAndWait(holder);
      assert.deepEqual(await outcome, { code: EXIT_REFUSED, stderr: refusalLine(ws) });
    } finally {
      await killAndWait(holder);
    }
  })
);

test(
  'a workspace whose pin cannot be looked for is not taken as unpinned',
  { skip: process.getuid?.() === 0 ? 'root can look anywhere' : false },
  withWorkspace(async (ws) => {
    const coherenceDir = join(ws, '.coherence');
    mkdirSync(coherenceDir);
    assert.equal(registryPinRefusal(coherenceDir), null);
    chmodSync(coherenceDir, 0o000);
    try {
      assert.throws(() => registryPinRefusal(coherenceDir), { code: 'EACCES' });
    } finally {
      chmodSync(coherenceDir, 0o700);
    }
  })
);
