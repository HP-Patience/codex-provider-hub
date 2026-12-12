const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const {
  findFreePort,
  isPortAvailable,
  isSameProjectIdentity,
  normalizeProjectPath,
  root,
} = require('../scripts/dev');

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('project identity requires the same service, root, and listening PID', () => {
  const identity = {
    service: 'codex-provider-hub',
    projectRoot: root,
    pid: process.pid,
  };
  assert.equal(isSameProjectIdentity(identity, process.pid), true);
  assert.equal(isSameProjectIdentity({ ...identity, service: 'other' }, process.pid), false);
  assert.equal(isSameProjectIdentity({ ...identity, projectRoot: `${root}-other` }, process.pid), false);
  assert.equal(isSameProjectIdentity(identity, process.pid + 1), false);
  assert.equal(normalizeProjectPath(root), normalizeProjectPath(`${root}${require('node:path').sep}.`));
});

test('free port discovery skips a listening port and returns an available one', async (t) => {
  const server = net.createServer();
  const occupiedPort = await listen(server);
  t.after(() => close(server));

  assert.equal(await isPortAvailable(occupiedPort), false);
  const freePort = await findFreePort(occupiedPort);
  assert.ok(freePort > occupiedPort);
  assert.equal(await isPortAvailable(freePort), true);
});
