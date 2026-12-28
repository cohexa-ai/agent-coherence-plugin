/**
 * A workspace pinned to Postgres: what the `agent-coherence` library leaves
 * at `.coherence/registry-backend.json` once a workspace has served from there.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Written by the library's own pin writer (`backend_pin.write_pin`), and copied here byte for byte. */
const LIBRARY_PIN = join(
  dirname(fileURLToPath(import.meta.url)),
  ...['..', '..', 'src', 'test', 'fixtures', 'registry_backend', 'registry-backend.json']
);

export function pinPathOf(ws: string): string {
  return join(ws, '.coherence', 'registry-backend.json');
}

/** Pin `ws` as the library does; creates its `.coherence` when missing. */
export function pinToPostgres(ws: string): void {
  mkdirSync(join(ws, '.coherence'), { recursive: true, mode: 0o700 });
  copyFileSync(LIBRARY_PIN, pinPathOf(ws));
}
