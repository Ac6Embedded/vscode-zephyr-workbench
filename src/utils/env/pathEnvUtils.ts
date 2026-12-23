import path from 'path';

/**
 * `env` with `folders` first on its PATH. The PATH is always written in full,
 * with this process's as the fallback, because a PATH key in a merged env map
 * replaces the inherited PATH wholesale.
 */
export function prependToPath<T extends NodeJS.ProcessEnv>(env: T, folders: readonly string[]): T {
  if (folders.length === 0) {
    return env;
  }
  return {
    ...env,
    PATH: [...folders, env.PATH ?? process.env.PATH ?? ''].join(path.delimiter),
  };
}
