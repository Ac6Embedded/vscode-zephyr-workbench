import { strict as assert } from 'assert';
import path from 'path';
import {
  mergeWestWorkspacePaths,
  westWorkspacePathsNotIn,
  withoutWestWorkspacePath,
} from '../../utils/zephyr/knownWestWorkspaces';

const ws = (name: string) => path.resolve('/work', name);

describe('known west workspaces', () => {
  it('adds new paths after the known ones, once each', () => {
    assert.deepEqual(
      mergeWestWorkspacePaths([ws('a'), ws('b')], [ws('b'), ws('c'), ws('c')], 'linux'),
      [ws('a'), ws('b'), ws('c')],
    );
  });

  it('treats the same folder written differently as one', () => {
    assert.deepEqual(mergeWestWorkspacePaths([ws('a')], [`${ws('a')}${path.sep}`, path.join(ws('a'), 'x', '..')], 'linux'), [ws('a')]);
  });

  it('ignores case on Windows only', () => {
    assert.equal(mergeWestWorkspacePaths([ws('Zephyr')], [ws('zephyr')], 'win32').length, 1);
    assert.equal(mergeWestWorkspacePaths([ws('Zephyr')], [ws('zephyr')], 'linux').length, 2);
  });

  it('drops empty and non-text entries from a hand-edited setting', () => {
    assert.deepEqual(mergeWestWorkspacePaths(['', '  ', 42 as unknown as string, ws('a')], [], 'linux'), [ws('a')]);
  });

  it('lists the known paths that are not open in the window', () => {
    assert.deepEqual(westWorkspacePathsNotIn([ws('a'), ws('b'), ws('c')], [ws('b')], 'linux'), [ws('a'), ws('c')]);
    assert.deepEqual(westWorkspacePathsNotIn([ws('a')], [], 'linux'), [ws('a')]);
  });

  it('forgets one path and keeps the others', () => {
    assert.deepEqual(withoutWestWorkspacePath([ws('a'), ws('b')], ws('a'), 'linux'), [ws('b')]);
    assert.deepEqual(withoutWestWorkspacePath([ws('a')], ws('z'), 'linux'), [ws('a')]);
  });
});
