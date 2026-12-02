import fs from 'fs';
import path from 'path';

/**
 * Comparison key for SDK paths: realpath (symlinks), normalized, case-folded on
 * the case-insensitive platforms (win32 and default macOS). Shared by the
 * registered-vs-global merge, the tree's '[global]' badge and the listSDKs
 * registration, so they all agree on what the same SDK is.
 *
 * Dependency-free on purpose, so the SDK registration code can use it without
 * importing utils.ts (which imports it back through installUtils).
 */
export function normalizeSdkPathKey(p: string): string {
  let resolved = p;
  try {
    resolved = fs.realpathSync(p);
  } catch {
    // Keep the original path when realpath fails (dangling entries).
  }
  const normalized = path.normalize(resolved);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized;
}
