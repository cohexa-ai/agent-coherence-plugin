/**
 * A workspace the `agent-coherence` library has served from Postgres is pinned
 * there by `.coherence/registry-backend.json`. The Node coordinator serves from
 * SQLite only: started on such a workspace, it would keep records in state.db
 * that the Postgres registry never sees, so it refuses to start.
 *
 * Only whether anything is at the pin's name counts, not what it holds. The
 * library refuses a pin it cannot read, too, so no content makes a Node start
 * right.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { escapeNonprintable } from './cli_output.js';

const PIN_FILE_NAME = 'registry-backend.json';

/**
 * The line a start prints when `coherenceDir` holds a pin, or null when it
 * holds none. Throws when it cannot tell, so a start that cannot look does not
 * serve. The library writes the pin while it holds the workspace lock: ask
 * while holding it, or the answer may be out of date.
 */
export function registryPinRefusal(coherenceDir: string): string | null {
  const path = join(coherenceDir, PIN_FILE_NAME);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return null;
  return escapeNonprintable(
    `refusing ${path}: it pins this workspace to Postgres, and the Node coordinator serves from SQLite ` +
      'only. Start the Python coordinator instead. To go back to SQLite, see "Switching stores" in the ' +
      'guide of the agent-coherence library.'
  );
}
