import path from 'path';
import type { RawEnvVars } from '../execUtils';
import { tokenizeWestArgs } from './westArgUtils';

/**
 * Build configuration settings the workbench hands to CMake, never to an environment.
 *
 * Zephyr reads them in every image of a sysbuild build, and joins the environment's value
 * with the one saved in the build folder: from the environment, they would reach MCUboot and
 * the other images, and a removed file would come back. Saved in the build folder with -C,
 * as west saves its own --extra-conf, --extra-dtc-overlay and --shield, each one goes where
 * Zephyr sends it (the application, or every image), and every later CMake run sees it:
 * ninja's automatic re-run, west debugserver, or a west build typed in the terminal.
 */
export const CMAKE_SETTING_KEYS: readonly string[] = ['EXTRA_CONF_FILE', 'EXTRA_DTC_OVERLAY_FILE', 'EXTRA_ZEPHYR_MODULES', 'SHIELD'];

// Written with an empty value when the list is empty, so a file removed from the setting
// leaves the build folder too. A shield change already rebuilds from scratch.
const CLEARED_WHEN_EMPTY: ReadonlySet<string> = new Set(['EXTRA_CONF_FILE', 'EXTRA_DTC_OVERLAY_FILE', 'EXTRA_ZEPHYR_MODULES']);

// The west build options that set one of the settings themselves.
const WEST_OPTIONS_SETTING: Readonly<Record<string, string>> = {
  '--extra-conf': 'EXTRA_CONF_FILE',
  '--extra-dtc-overlay': 'EXTRA_DTC_OVERLAY_FILE',
  '--shield': 'SHIELD',
};

/** `env` without the settings of CMAKE_SETTING_KEYS. */
export function withoutCmakeSettings<T extends Record<string, unknown>>(env: T): T {
  const rest = { ...env };
  for (const key of CMAKE_SETTING_KEYS) {
    delete rest[key];
  }
  return rest;
}

/**
 * Where the settings file of the build folder `buildDirPath` goes: next to it, not in it,
 * because a pristine build empties the build folder before CMake reads the file.
 */
export function getCmakeSettingsFilePath(buildDirPath: string): string {
  return path.join(path.dirname(buildDirPath), '.zephyr-workbench', `${path.basename(buildDirPath)}.cmake`);
}

/** The settings a user sets in the west arguments, with a west option or a -D flag. */
export function settingsSetInWestArgs(westArgs: string, cmakeArgs: string): Set<string> {
  const set = new Set<string>();
  for (const token of tokenizeWestArgs(westArgs)) {
    const key = WEST_OPTIONS_SETTING[token.split('=')[0]];
    if (key) {
      set.add(key);
    }
  }
  const tokens = tokenizeWestArgs(cmakeArgs);
  tokens.forEach((token, index) => {
    // -DKEY=value, -DKEY:TYPE=value, or -D KEY=value.
    const definition = token === '-D' ? tokens[index + 1] ?? '' : token.startsWith('-D') ? token.slice(2) : '';
    const name = definition.split('=')[0].split(':')[0];
    if (CMAKE_SETTING_KEYS.includes(name)) {
      set.add(name);
    }
  });
  return set;
}

/**
 * The settings of `envVars` as a CMake initial-cache script for `cmake -C`, leaving out
 * the keys in `skip` (the ones the user sets in the west arguments, which win). Values
 * are bracket arguments, which CMake takes as they are, so no character needs escaping;
 * a list is ';'-joined, and paths use '/', which CMake reads on every platform.
 */
export function composeCmakeSettingsScript(envVars: RawEnvVars, skip: ReadonlySet<string> = new Set()): string {
  const lines = [
    '# Written by Zephyr Workbench before each CMake run of this build configuration.',
    '# It holds the build configuration settings; edit them in the workbench, not here.',
  ];
  for (const key of CMAKE_SETTING_KEYS) {
    if (skip.has(key)) {
      continue;
    }
    const raw = envVars?.[key];
    const value = (Array.isArray(raw) ? raw : [raw ?? ''])
      .map(entry => String(entry).trim().replace(/\\/g, '/'))
      .filter(Boolean)
      .join(';');
    if (value || CLEARED_WHEN_EMPTY.has(key)) {
      lines.push(`set(${key} ${bracketArgument(value)} CACHE STRING "" FORCE)`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * `value` as a CMake bracket argument, with an '=' count its text does not close: checked
 * with one more ']' because a value ending in ']' would close the bracket one early.
 */
function bracketArgument(value: string): string {
  let equals = '';
  while (`${value}]`.includes(`]${equals}]`)) {
    equals += '=';
  }
  return `[${equals}[${value}]${equals}]`;
}
