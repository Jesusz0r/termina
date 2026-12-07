import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Atomic JSON write (tmp + rename) so waiters see complete files or none. */
export function atomicWriteJsonSync(dir: string, name: string, body: string): boolean {
  try {
    const target = join(dir, name);
    const temp = `${target}.${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}.tmp`;
    writeFileSync(temp, body, { mode: 0o600 });
    renameSync(temp, target);
    return true;
  } catch {
    return false;
  }
}
