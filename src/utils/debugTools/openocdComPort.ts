import * as vscode from 'vscode';
import { tokenizeArgs, unquoteToken } from '../argsTokenizer';

/**
 * A saved OpenOCD command can contain -c "adapter serial COM18" (#95).
 * west debugserver consumes -c as --cmake-cache before OpenOCD runs.
 * Only drop a probe selector with consent, and only in the resolved launch.
 */
export async function confirmOpenocdComPort(config: vscode.DebugConfiguration): Promise<boolean> {
  const args = config.debugServerArgs;
  if (typeof args !== 'string') {
    return true;
  }
  const tokens = tokenizeArgs(args);
  const separator = tokens.indexOf('--');
  const west = separator < 0 ? tokens : tokens.slice(0, separator);
  const runner = west.findIndex(token => token === '--runner' || token === '-r');
  if (west[0] !== 'debugserver' || runner < 0 || unquoteToken(west[runner + 1] ?? '') !== 'openocd') {
    return true;
  }

  const remove = new Set<number>();
  const selectors: string[] = [];
  for (let i = 1; i + 1 < west.length; i++) {
    if (west[i] === '-c' && /^adapter\s+serial\s+COM\d+$/i.test(unquoteToken(west[i + 1]))) {
      selectors.push(`-c ${west[i + 1]}`);
      remove.add(i);
      remove.add(i + 1);
    }
  }
  if (remove.size === 0) {
    return true;
  }

  const action = 'Remove for This Launch';
  const choice = await vscode.window.showWarningMessage(
    'west debugserver interprets -c as the CMake cache option.',
    {
      modal: true,
      detail: 'A COM port cannot select an OpenOCD probe. Continue only with one probe connected. '
        + `To fix the saved configuration, remove ${selectors.join(', ')} from Additional arguments in Debug Manager and apply again.`,
    },
    action,
  );
  if (choice !== action) {
    return false;
  }
  config.debugServerArgs = tokens.filter((_, i) => !remove.has(i)).join(' ');
  return true;
}
