const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const CUSTOM_PROVIDER = 'custom';
const PROVIDERHUB_PROVIDER = 'providerhub';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function sessionError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function normalizeFsPath(value) {
  return String(value || '').replace(/^\\\\\?\\/, '');
}

function findCodexStateDatabase(codexHome) {
  if (!codexHome || !fs.existsSync(codexHome)) {
    throw sessionError('没有找到 Codex 数据目录', 404);
  }

  const candidates = fs.readdirSync(codexHome, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^state(?:_(\d+))?\.sqlite$/i.test(entry.name))
    .map((entry) => {
      const match = entry.name.match(/^state(?:_(\d+))?\.sqlite$/i);
      const filePath = path.join(codexHome, entry.name);
      return {
        filePath,
        version: Number(match?.[1] || 0),
        modifiedMs: fs.statSync(filePath).mtimeMs,
      };
    })
    .sort((left, right) => right.version - left.version || right.modifiedMs - left.modifiedMs);

  if (!candidates.length) {
    throw sessionError('没有找到 Codex 会话数据库（state_*.sqlite）', 404);
  }
  return candidates[0].filePath;
}

function readThreadColumns(db) {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get();
  if (!table) throw sessionError('Codex 会话数据库缺少 threads 表', 409);

  const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map((column) => column.name));
  for (const required of ['id', 'model', 'model_provider']) {
    if (!columns.has(required)) {
      throw sessionError(`Codex 会话数据库缺少 threads.${required} 字段`, 409);
    }
  }
  return columns;
}

function buildModelLookup(models) {
  const exact = new Map();
  const bare = new Map();

  for (const model of Array.isArray(models) ? models : []) {
    const id = String(model?.id || '').trim();
    const upstreamModel = String(model?.upstreamModel || '').trim();
    if (!id || !upstreamModel) continue;
    exact.set(id, model);
    const rows = bare.get(upstreamModel) || [];
    rows.push(model);
    bare.set(upstreamModel, rows);
  }

  return { exact, bare };
}

function resolveModel(model, lookup) {
  const exact = lookup.exact.get(model);
  if (exact) return { row: exact };

  const rows = lookup.bare.get(model) || [];
  if (rows.length === 1) return { row: rows[0] };
  if (rows.length > 1) return { ambiguous: true };
  return null;
}

function resolveMappedModel(model, lookup) {
  const raw = String(model || '').trim();
  if (!raw) return '';
  const resolved = resolveModel(raw, lookup);
  return resolved?.row?.id || '';
}

function walkRolloutFiles(root, files) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const filePath = path.join(root, entry.name);
    if (entry.isDirectory()) walkRolloutFiles(filePath, files);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(filePath);
  }
}

function isPathInside(root, filePath) {
  const relative = path.relative(path.resolve(root), path.resolve(filePath));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function collectRolloutPaths(codexHome, rows) {
  const threadIds = new Set(rows.map((row) => row.id));
  const byThread = new Map(rows.map((row) => [row.id, new Set()]));
  const files = [];

  walkRolloutFiles(path.join(codexHome, 'sessions'), files);
  walkRolloutFiles(path.join(codexHome, 'archived_sessions'), files);

  for (const filePath of files) {
    const ids = new Set((path.basename(filePath).match(UUID_PATTERN) || []).map((id) => id.toLowerCase()));
    for (const id of ids) {
      if (threadIds.has(id)) byThread.get(id).add(normalizeFsPath(filePath));
    }
  }

  for (const row of rows) {
    const rolloutPath = normalizeFsPath(row.rollout_path);
    if (rolloutPath) byThread.get(row.id).add(rolloutPath);
  }

  return byThread;
}

function patchProvider(value) {
  return value === CUSTOM_PROVIDER ? PROVIDERHUB_PROVIDER : value;
}

function patchSettings(settings, lookup) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  let changed = false;

  if (settings.model_provider_id === CUSTOM_PROVIDER) {
    settings.model_provider_id = PROVIDERHUB_PROVIDER;
    changed = true;
  }
  if (settings.model_provider === CUSTOM_PROVIDER) {
    settings.model_provider = PROVIDERHUB_PROVIDER;
    changed = true;
  }

  const mappedModel = resolveMappedModel(settings.model, lookup);
  if (mappedModel && settings.model !== mappedModel) {
    settings.model = mappedModel;
    changed = true;
  }

  if (patchSettings(settings.collaboration_mode?.settings, lookup)) changed = true;
  return changed;
}

function patchRecord(record, lookup) {
  const payload = record?.payload;
  if (!payload || typeof payload !== 'object') return false;
  let changed = false;

  if (record.type === 'session_meta') {
    if (payload.model_provider === CUSTOM_PROVIDER) {
      payload.model_provider = PROVIDERHUB_PROVIDER;
      changed = true;
    }
    if (patchSettings(payload, lookup)) changed = true;
  } else if (record.type === 'event_msg') {
    if (patchSettings(payload.thread_settings, lookup)) changed = true;
  } else if (record.type === 'turn_context') {
    if (patchSettings(payload, lookup)) changed = true;
  }

  return changed;
}

function transformRolloutText(text, lookup) {
  const lines = text.split('\n');
  let changes = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const carriageReturn = line.endsWith('\r') ? '\r' : '';
    const json = carriageReturn ? line.slice(0, -1) : line;
    if (!json.trim()) continue;

    let record;
    try {
      record = JSON.parse(json);
    } catch {
      continue;
    }
    if (!patchRecord(record, lookup)) continue;
    lines[index] = `${JSON.stringify(record)}${carriageReturn}`;
    changes += 1;
  }

  return { text: lines.join('\n'), changes };
}

function analyzeRolloutFile(filePath, lookup) {
  if (!filePath || !fs.existsSync(filePath)) return { changes: 0 };
  const text = fs.readFileSync(filePath, 'utf8');
  return { changes: transformRolloutText(text, lookup).changes };
}

function collectRepairPlan(db, models, codexHome) {
  const columns = readThreadColumns(db);
  const titleExpression = columns.has('title') ? 'title' : 'NULL AS title';
  const rolloutExpression = columns.has('rollout_path') ? 'rollout_path' : 'NULL AS rollout_path';
  const rows = db.prepare(`SELECT id, ${rolloutExpression}, model, model_provider, ${titleExpression} FROM threads`).all();
  const lookup = buildModelLookup(models);
  const rolloutPaths = collectRolloutPaths(codexHome, rows);
  const rolloutAnalysis = new Map();
  const repairs = [];
  const ambiguous = [];
  const unsupported = [];
  let customThreads = 0;
  let alreadyProviderHub = 0;

  const analyze = (filePath) => {
    if (!rolloutAnalysis.has(filePath)) rolloutAnalysis.set(filePath, analyzeRolloutFile(filePath, lookup));
    return rolloutAnalysis.get(filePath);
  };

  for (const row of rows) {
    if (row.model_provider !== CUSTOM_PROVIDER && row.model_provider !== PROVIDERHUB_PROVIDER) continue;
    if (row.model_provider === CUSTOM_PROVIDER) customThreads += 1;

    const model = String(row.model || '').trim();
    const resolved = model ? resolveModel(model, lookup) : null;
    if (!resolved) {
      if (row.model_provider === CUSTOM_PROVIDER) {
        unsupported.push({ id: row.id, model: model || '(空模型)' });
      }
      continue;
    }
    if (resolved.ambiguous) {
      if (row.model_provider === CUSTOM_PROVIDER) ambiguous.push({ id: row.id, model });
      continue;
    }

    const targetModel = resolved.row.id;
    const dbNeedsRepair = row.model_provider === CUSTOM_PROVIDER || String(row.model || '') !== targetModel;
    const changedRolloutFiles = [...(rolloutPaths.get(row.id) || [])]
      .filter((filePath) => analyze(filePath).changes > 0);

    if (!dbNeedsRepair && !changedRolloutFiles.length) {
      alreadyProviderHub += 1;
      continue;
    }

    repairs.push({
      id: row.id,
      title: row.title || '',
      previousModel: String(row.model || ''),
      model: targetModel,
      dbNeedsRepair,
      rolloutFiles: changedRolloutFiles,
    });
  }

  const rolloutFiles = [...new Set(repairs.flatMap((repair) => repair.rolloutFiles))];
  return {
    totalThreads: rows.length,
    customThreads,
    alreadyProviderHub,
    repairs,
    rolloutFiles,
    ambiguous,
    unsupported,
  };
}

function skippedSamples(plan) {
  const samples = [
    ...plan.ambiguous.map((item) => ({ model: item.model, reason: 'ambiguous' })),
    ...plan.unsupported.map((item) => ({ model: item.model, reason: 'unsupported' })),
  ];
  const seen = new Set();
  return samples.filter((item) => {
    const key = `${item.reason}:${item.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8);
}

function planResult(plan, extra = {}) {
  return {
    totalThreads: plan.totalThreads,
    customThreads: plan.customThreads,
    alreadyProviderHub: plan.alreadyProviderHub,
    repairable: plan.repairs.length,
    repaired: extra.repaired || 0,
    dbRepaired: extra.dbRepaired || 0,
    rolloutFilesNeedingRepair: plan.rolloutFiles.length,
    rolloutFilesRepaired: extra.rolloutFilesRepaired || 0,
    rolloutFilesFailed: extra.rolloutFilesFailed || 0,
    rolloutFilesActive: extra.rolloutFilesActive || 0,
    rolloutFileErrors: extra.rolloutFileErrors || [],
    skippedAmbiguous: plan.ambiguous.length,
    skippedUnsupported: plan.unsupported.length,
    backupPath: extra.backupPath || '',
    rolloutBackupDir: extra.rolloutBackupDir || '',
    samples: skippedSamples(plan),
  };
}

function scanCodexSessions({ codexHome, models }) {
  const dbPath = findCodexStateDatabase(codexHome);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const result = planResult(collectRepairPlan(db, models, codexHome));
    return { dbPath, ...result };
  } finally {
    db.close();
  }
}

function rolloutBackupPath(backupRoot, codexHome, filePath) {
  const relative = path.relative(codexHome, filePath);
  const safeRelative = relative.startsWith('..') || path.isAbsolute(relative)
    ? path.basename(filePath)
    : relative;
  return path.join(backupRoot, `${safeRelative}.bak`);
}

function patchRolloutFile(filePath, codexHome, backupRoot, lookup, minIdleMs) {
  const statBefore = fs.statSync(filePath);
  if (Date.now() - statBefore.mtimeMs < minIdleMs) {
    return { changes: 0, active: true };
  }

  const text = fs.readFileSync(filePath, 'utf8');
  const statAfterRead = fs.statSync(filePath);
  if (statAfterRead.size !== statBefore.size || statAfterRead.mtimeMs !== statBefore.mtimeMs) {
    return { changes: 0, active: true };
  }

  const transformed = transformRolloutText(text, lookup);
  if (!transformed.changes) return { changes: 0 };

  const backupPath = rolloutBackupPath(backupRoot, codexHome, filePath);
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.copyFileSync(filePath, backupPath);

  const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, transformed.text, 'utf8');
  const statBeforeRename = fs.statSync(filePath);
  if (statBeforeRename.size !== statBefore.size || statBeforeRename.mtimeMs !== statBefore.mtimeMs) {
    fs.rmSync(temporary, { force: true });
    return { changes: 0, active: true };
  }
  try {
    fs.renameSync(temporary, filePath);
  } catch (error) {
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
    fs.rmSync(temporary, { force: true });
    const statBeforeWrite = fs.statSync(filePath);
    if (statBeforeWrite.size !== statBefore.size || statBeforeWrite.mtimeMs !== statBefore.mtimeMs) {
      return { changes: 0, active: true };
    }
    fs.writeFileSync(filePath, transformed.text, 'utf8');
  }
  return { changes: transformed.changes, backupPath };
}

function repairCodexSessions({ codexHome, models, minIdleMs = 1500 }) {
  const dbPath = findCodexStateDatabase(codexHome);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const plan = collectRepairPlan(db, models, codexHome);
    if (!plan.repairs.length) return { dbPath, ...planResult(plan) };

    const dbRepairs = plan.repairs.filter((repair) => repair.dbNeedsRepair);
    let dbRepaired = 0;
    let backupPath = '';
    if (dbRepairs.length) {
      backupPath = `${dbPath}.providerhub-backup-${timestamp()}.sqlite`;
      db.exec(`VACUUM INTO ${sqlString(backupPath)}`);

      const update = db.prepare(`
        UPDATE threads
        SET model = ?, model_provider = ?
        WHERE id = ? AND model_provider = ? AND model = ?
      `);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const repair of dbRepairs) {
          const result = update.run(
            repair.model,
            PROVIDERHUB_PROVIDER,
            repair.id,
            CUSTOM_PROVIDER,
            repair.previousModel,
          );
          dbRepaired += Number(result.changes || 0);
        }
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Preserve the original database error.
        }
        throw error;
      }
    }

    const lookup = buildModelLookup(models);
    const rolloutBackupDir = plan.rolloutFiles.length
      ? path.join(codexHome, 'providerhub-rollout-backups', timestamp())
      : '';
    const fileResults = new Map();
    let rolloutFilesRepaired = 0;
    let rolloutFilesFailed = 0;
    let rolloutFilesActive = 0;
    const rolloutFileErrors = [];

    for (const filePath of plan.rolloutFiles) {
      try {
        const result = patchRolloutFile(filePath, codexHome, rolloutBackupDir, lookup, minIdleMs);
        fileResults.set(filePath, result);
        if (result.active) rolloutFilesActive += 1;
        else if (result.changes > 0) rolloutFilesRepaired += 1;
        else rolloutFilesFailed += 1;
      } catch (error) {
        fileResults.set(filePath, { changes: 0, failed: true });
        rolloutFilesFailed += 1;
        rolloutFileErrors.push({ filePath, message: error.message });
      }
    }

    const repaired = plan.repairs.filter((repair) => {
      if (repair.dbNeedsRepair) return false;
      return repair.rolloutFiles.every((filePath) => (fileResults.get(filePath)?.changes || 0) > 0);
    }).length + dbRepairs.filter((repair) => {
      if (!repair.rolloutFiles.length) return true;
      return repair.rolloutFiles.every((filePath) => (fileResults.get(filePath)?.changes || 0) > 0);
    }).length;

    return {
      dbPath,
      ...planResult(plan, {
        repaired,
        dbRepaired,
        rolloutFilesRepaired,
        rolloutFilesFailed,
        rolloutFilesActive,
        rolloutFileErrors,
        backupPath,
        rolloutBackupDir,
      }),
    };
  } finally {
    db.close();
  }
}

module.exports = {
  findCodexStateDatabase,
  scanCodexSessions,
  repairCodexSessions,
};
