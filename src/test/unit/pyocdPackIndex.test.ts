// The CMSIS-Pack index of pyOCD (Ac6Embedded/vscode-zephyr-workbench#264):
// `pyocd pack update` exits 0 when the index cannot be downloaded, and then
// leaves index.json as it was. So the index is read before and after the
// update, and an update that did not write it again is reported as failed,
// also when an index downloaded before is still there.

import { strict as assert } from 'assert';
import { getPyOCDPackIndexUpdateError, parsePyOCDPackIndexState } from '../../utils/execUtils';

const FAILED = 'The CMSIS-Pack index could not be downloaded. Check your network or proxy, then try again.';

describe('pyOCD pack index', () => {
  describe('parsePyOCDPackIndexState', () => {
    it('reads the date and the number of devices', () => {
      assert.deepEqual(parsePyOCDPackIndexState('ZW_PACK_INDEX 1796820097539426540 13417\n'),
        { modified: '1796820097539426540', devices: 13417 });
    });

    it('reads a missing index', () => {
      assert.deepEqual(parsePyOCDPackIndexState('ZW_PACK_INDEX - 0\r\n'), { modified: undefined, devices: 0 });
    });

    it('gives nothing for other output', () => {
      assert.equal(parsePyOCDPackIndexState(''), undefined);
      assert.equal(parsePyOCDPackIndexState('Traceback (most recent call last):\nModuleNotFoundError'), undefined);
    });
  });

  describe('getPyOCDPackIndexUpdateError', () => {
    const old = { modified: '100', devices: 12817 };

    it('accepts an index written again with devices', () => {
      assert.equal(getPyOCDPackIndexUpdateError(old, { modified: '200', devices: 13417 }), undefined);
      assert.equal(getPyOCDPackIndexUpdateError({ devices: 0 }, { modified: '200', devices: 13417 }), undefined, 'first download');
      assert.equal(getPyOCDPackIndexUpdateError(undefined, { modified: '200', devices: 13417 }), undefined, 'not read before');
    });

    it('reports an update that left the index downloaded before as it was', () => {
      assert.equal(getPyOCDPackIndexUpdateError(old, { ...old }), `${FAILED} The index downloaded before is kept.`);
    });

    it('reports a first download that wrote no index', () => {
      assert.equal(getPyOCDPackIndexUpdateError({ devices: 0 }, { devices: 0 }), FAILED);
      assert.equal(getPyOCDPackIndexUpdateError(undefined, { devices: 0 }), FAILED);
    });

    it('reports an index written again without any device', () => {
      assert.equal(getPyOCDPackIndexUpdateError(old, { modified: '200', devices: 0 }), FAILED);
    });

    it('reports nothing when the index cannot be read after the update', () => {
      assert.equal(getPyOCDPackIndexUpdateError(old, undefined), undefined);
    });
  });
});
