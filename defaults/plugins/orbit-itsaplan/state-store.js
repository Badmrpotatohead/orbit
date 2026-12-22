'use strict';
const fs = require('node:fs/promises');
const { join } = require('node:path');

// Non-secret metadata only. The bundle contains no data/ files, so refresh
// leaves this directory alone. Serialize atomic writes; never use sync IO.
function createStore(dir = join(__dirname, 'data')) {
  const path = join(dir, 'state.json');
  let writing = Promise.resolve();
  return {
    async load() {
      try { return JSON.parse(await fs.readFile(path, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return {}; throw new Error('itsaplan local data could not be read.'); }
    },
    save(state) {
      const json = JSON.stringify(state);
      writing = writing.catch(() => {}).then(async () => {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path + '.tmp', json, { mode: 0o600 });
        await fs.rename(path + '.tmp', path);
      });
      return writing;
    },
  };
}
module.exports = { createStore };
