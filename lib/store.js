const fs = require('node:fs');
const path = require('node:path');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, filePath);
}

function createStore(filePath) {
  const initial = { schemaVersion: 1, providers: [] };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!fs.existsSync(filePath)) writeJsonAtomic(filePath, initial);

  return {
    filePath,
    read() {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!parsed || !Array.isArray(parsed.providers)) {
        throw new Error('providers.json 格式无效');
      }
      return parsed;
    },
    write(value) {
      writeJsonAtomic(filePath, value);
      return clone(value);
    },
  };
}

module.exports = { createStore, writeJsonAtomic };
