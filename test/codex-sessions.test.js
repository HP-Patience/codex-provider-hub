const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const {
  findCodexStateDatabase,
  scanCodexSessions,
  repairCodexSessions,
} = require('../lib/codex-sessions');

const models = [
  { id: 'ccs-acme/gpt', upstreamModel: 'gpt' },
  { id: 'ccs-acme/deepseek', upstreamModel: 'deepseek' },
  { id: 'ccs-one/shared', upstreamModel: 'shared' },
  { id: 'ccs-two/shared', upstreamModel: 'shared' },
];

function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-hub-sessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createDatabase(dir, name = 'state_5.sqlite', rows = []) {
  const filePath = path.join(dir, name);
  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT,
      model TEXT,
      model_provider TEXT,
      rollout_path TEXT
    )
  `);
  const insert = db.prepare('INSERT INTO threads (id, title, model, model_provider, rollout_path) VALUES (?, ?, ?, ?, ?)');
  for (const row of rows) {
    insert.run(row.id, row.title || '', row.model, row.model_provider, row.rollout_path || null);
  }
  db.close();
  return filePath;
}

function readThread(filePath, id) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    return { ...db.prepare('SELECT id, title, model, model_provider FROM threads WHERE id = ?').get(id) };
  } finally {
    db.close();
  }
}

test('findCodexStateDatabase selects the newest state database and reports missing paths', (t) => {
  const home = tempHome(t);
  createDatabase(home, 'state_4.sqlite');
  const newest = createDatabase(home, 'state_5.sqlite');

  assert.equal(findCodexStateDatabase(home), newest);
  assert.throws(() => findCodexStateDatabase(path.join(home, 'missing')), /数据目录/);
  assert.throws(() => findCodexStateDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-hub-empty-'))), /会话数据库/);
});

test('scan and repair migrate only uniquely matched custom sessions and keep a backup', (t) => {
  const home = tempHome(t);
  const dbPath = createDatabase(home, 'state_5.sqlite', [
    { id: 'already-ok', model: 'ccs-acme/gpt', model_provider: 'providerhub' },
    { id: 'exact', model: 'ccs-acme/deepseek', model_provider: 'custom' },
    { id: 'bare', model: 'gpt', model_provider: 'custom' },
    { id: 'ambiguous', model: 'shared', model_provider: 'custom' },
    { id: 'unknown', model: 'retired-model', model_provider: 'custom' },
    { id: 'official', model: 'gpt', model_provider: 'openai' },
    { id: 'empty', model: null, model_provider: 'custom' },
  ]);

  const scan = scanCodexSessions({ codexHome: home, models });
  assert.equal(scan.dbPath, dbPath);
  assert.equal(scan.totalThreads, 7);
  assert.equal(scan.customThreads, 5);
  assert.equal(scan.alreadyProviderHub, 1);
  assert.equal(scan.repairable, 2);
  assert.equal(scan.repaired, 0);
  assert.equal(scan.skippedAmbiguous, 1);
  assert.equal(scan.skippedUnsupported, 2);
  assert.equal(scan.samples.length, 3);
  assert.equal(readThread(dbPath, 'exact').model_provider, 'custom');

  const result = repairCodexSessions({ codexHome: home, models });
  assert.equal(result.repaired, 2);
  assert.ok(fs.existsSync(result.backupPath));

  assert.deepEqual(readThread(dbPath, 'exact'), {
    id: 'exact',
    title: '',
    model: 'ccs-acme/deepseek',
    model_provider: 'providerhub',
  });
  assert.deepEqual(readThread(dbPath, 'bare'), {
    id: 'bare',
    title: '',
    model: 'ccs-acme/gpt',
    model_provider: 'providerhub',
  });
  assert.equal(readThread(dbPath, 'ambiguous').model_provider, 'custom');
  assert.equal(readThread(dbPath, 'unknown').model_provider, 'custom');
  assert.equal(readThread(dbPath, 'official').model_provider, 'openai');
  assert.equal(readThread(dbPath, 'empty').model_provider, 'custom');

  assert.equal(readThread(result.backupPath, 'exact').model_provider, 'custom');
  assert.equal(readThread(result.backupPath, 'bare').model_provider, 'custom');

  const second = repairCodexSessions({ codexHome: home, models });
  assert.equal(second.repairable, 0);
  assert.equal(second.repaired, 0);
  assert.equal(second.backupPath, '');
});

test('repair updates rollout session metadata even when the database is already providerhub', (t) => {
  const home = tempHome(t);
  const threadId = '01a25644-8c86-7412-9baa-4ecb97d339c1';
  const rolloutDir = path.join(home, 'sessions', '2026', '12', '11');
  fs.mkdirSync(rolloutDir, { recursive: true });
  const rolloutPath = path.join(rolloutDir, `rollout-2026-12-11T14-15-49-${threadId}.jsonl`);
  const records = [
    {
      type: 'session_meta',
      payload: { id: threadId, model_provider: 'custom' },
    },
    {
      type: 'event_msg',
      payload: {
        type: 'thread_settings_applied',
        thread_settings: {
          model: 'gpt',
          model_provider_id: 'custom',
          collaboration_mode: { mode: 'default', settings: { model: 'gpt' } },
        },
      },
    },
    {
      type: 'turn_context',
      payload: { model: 'gpt', collaboration_mode: { settings: { model: 'gpt' } } },
    },
  ];
  fs.writeFileSync(rolloutPath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  createDatabase(home, 'state_5.sqlite', [
    {
      id: threadId,
      model: 'ccs-acme/gpt',
      model_provider: 'providerhub',
      rollout_path: rolloutPath,
    },
  ]);

  const scan = scanCodexSessions({ codexHome: home, models });
  assert.equal(scan.customThreads, 0);
  assert.equal(scan.alreadyProviderHub, 0);
  assert.equal(scan.repairable, 1);
  assert.equal(scan.rolloutFilesNeedingRepair, 1);

  const result = repairCodexSessions({ codexHome: home, models, minIdleMs: 0 });
  assert.equal(result.repaired, 1);
  assert.equal(result.dbRepaired, 0);
  assert.equal(result.rolloutFilesRepaired, 1);
  assert.ok(result.rolloutBackupDir);

  const repaired = fs.readFileSync(rolloutPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(repaired[0].payload.model_provider, 'providerhub');
  assert.equal(repaired[1].payload.thread_settings.model_provider_id, 'providerhub');
  assert.equal(repaired[1].payload.thread_settings.model, 'ccs-acme/gpt');
  assert.equal(repaired[1].payload.thread_settings.collaboration_mode.settings.model, 'ccs-acme/gpt');
  assert.equal(repaired[2].payload.model, 'ccs-acme/gpt');

  const backupFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else backupFiles.push(file);
    }
  };
  walk(result.rolloutBackupDir);
  const backup = JSON.parse(fs.readFileSync(backupFiles[0], 'utf8').split('\n')[0]);
  assert.equal(backup.payload.model_provider, 'custom');
});

test('invalid Codex session databases return a clear error', (t) => {
  const home = tempHome(t);
  const filePath = path.join(home, 'state_5.sqlite');
  const db = new DatabaseSync(filePath);
  db.exec('CREATE TABLE other (id TEXT)');
  db.close();

  assert.throws(
    () => scanCodexSessions({ codexHome: home, models }),
    (error) => error.statusCode === 409 && /threads 表/.test(error.message),
  );
});
