const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { createHubServer, parseModelResponse } = require('../server');

async function listen(server) {
  await server.listen({ port: 0, host: '127.0.0.1' });
  return server.server.address().port;
}

async function listenNode(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

function close(server) {
  return server.close();
}

function closeNode(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function makeHub(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-hub-data-'));
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-hub-codex-'));
  const hub = createHubServer({ dataDir, codexHome, ...options });
  const port = await listen(hub.server);
  t.after(async () => {
    await close(hub.server);
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(codexHome, { recursive: true, force: true });
  });
  return { ...hub, port, baseUrl: `http://127.0.0.1:${port}`, dataDir, codexHome };
}

async function jsonFetch(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const body = await response.json();
  return { response, body };
}

async function fakeUpstream(t) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    seen.push({ method: req.method, url: req.url, headers: req.headers, text });

    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-5.2' }, { id: 'deepseek/v4' }] }));
      return;
    }

    if (req.url === '/v1/responses') {
      const payload = JSON.parse(text);
      res.setHeader('x-request-id', 'req_test_1');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_test_1', model: payload.model, output_text: 'OK', ok: true }));
      return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_1', model: JSON.parse(text).model, ok: true }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  const port = await listenNode(server);
  t.after(() => closeNode(server));
  return { server, port, seen, baseUrl: `http://127.0.0.1:${port}` };
}

function createSessionDatabase(codexHome, rows) {
  const filePath = path.join(codexHome, 'state_5.sqlite');
  const db = new DatabaseSync(filePath);
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, model TEXT, model_provider TEXT)');
  const insert = db.prepare('INSERT INTO threads (id, title, model, model_provider) VALUES (?, ?, ?, ?)');
  for (const row of rows) insert.run(row.id, row.title || '', row.model, row.model_provider);
  db.close();
  return filePath;
}

function readSessionThread(filePath, id) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const row = db.prepare('SELECT model, model_provider FROM threads WHERE id = ?').get(id);
    return { ...row };
  } finally {
    db.close();
  }
}

async function addProvider(hub, overrides = {}) {
  const result = await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Acme Cloud',
      baseUrl: 'https://api.acme.test/v1',
      apiKey: 'sk-test',
      models: ['gpt-5.2'],
      enabled: true,
      ...overrides,
    }),
  });
  assert.equal(result.response.status, 201);
  return result.body;
}

test('provider CRUD persists plaintext data and publishes aggregated models', async (t) => {
  const hub = await makeHub(t);

  const created = await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Acme Cloud',
      baseUrl: 'https://api.acme.test/v1',
      apiKey: 'sk-plaintext',
      models: ['gpt-5.2', 'deepseek/v4'],
      enabled: true,
    }),
  });

  assert.equal(created.response.status, 201);
  assert.equal(created.body.key, 'acme-cloud');
  assert.equal(created.body.apiKey, 'sk-plaintext');

  const state = await jsonFetch(`${hub.baseUrl}/api/state`);
  assert.equal(state.response.status, 200);
  assert.equal(state.body.providers.length, 1);
  assert.deepEqual(state.body.aggregatedModels.map((model) => model.id), [
    'ccs-acme-cloud/gpt-5.2',
    'ccs-acme-cloud/deepseek/v4',
  ]);
  assert.match(state.body.codex.snippet, /base_url = "http:\/\/127\.0\.0\.1:/);

  const disk = JSON.parse(fs.readFileSync(hub.providersPath, 'utf8'));
  assert.equal(disk.providers[0].apiKey, 'sk-plaintext');

  const deleted = await jsonFetch(`${hub.baseUrl}/api/providers/${created.body.id}`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200);
  assert.equal((await jsonFetch(`${hub.baseUrl}/api/state`)).body.providers.length, 0);
});

test('fetch-models discovers an upstream OpenAI-compatible model list', async (t) => {
  const upstream = await fakeUpstream(t);
  const hub = await makeHub(t);

  const result = await jsonFetch(`${hub.baseUrl}/api/fetch-models`, {
    method: 'POST',
    body: JSON.stringify({ baseUrl: `${upstream.baseUrl}/v1`, apiKey: 'sk-test' }),
  });

  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body.models, ['gpt-5.2', 'deepseek/v4']);
  assert.equal(upstream.seen[0].url, '/v1/models');
  assert.equal(upstream.seen[0].headers.authorization, 'Bearer sk-test');
});

test('responses gateway strips the provider prefix and forwards auth', async (t) => {
  const upstream = await fakeUpstream(t);
  const hub = await makeHub(t);
  await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Acme Cloud',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-upstream',
      models: ['gpt-5.2'],
      enabled: true,
    }),
  });

  const proxied = await jsonFetch(`${hub.baseUrl}/v1/responses`, {
    method: 'POST',
    body: JSON.stringify({ model: 'ccs-acme-cloud/gpt-5.2', input: 'hello' }),
  });

  assert.equal(proxied.response.status, 200);
  assert.equal(proxied.body.model, 'gpt-5.2');
  const forwarded = upstream.seen.find((entry) => entry.url === '/v1/responses');
  assert.equal(forwarded.headers.authorization, 'Bearer sk-upstream');
  assert.deepEqual(JSON.parse(forwarded.text), { model: 'gpt-5.2', input: 'hello' });
});

test('proxy routes accept larger bodies without relaxing management routes', async (t) => {
  const upstream = await fakeUpstream(t);
  const hub = await makeHub(t, { bodyLimit: 1024, proxyBodyLimit: 8192 });
  await addProvider(hub, { baseUrl: `${upstream.baseUrl}/v1` });

  const oversizedAdmin = await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Oversized',
      baseUrl: 'https://api.acme.test/v1',
      models: ['gpt-5.2'],
      padding: 'x'.repeat(2048),
    }),
  });
  assert.equal(oversizedAdmin.response.status, 413);

  const proxied = await jsonFetch(`${hub.baseUrl}/v1/responses`, {
    method: 'POST',
    body: JSON.stringify({
      model: 'ccs-acme-cloud/gpt-5.2',
      input: 'x'.repeat(2048),
    }),
  });
  assert.equal(proxied.response.status, 200);
  assert.equal(proxied.body.model, 'gpt-5.2');
});

test('unknown aggregated model is rejected without calling upstream', async (t) => {
  const upstream = await fakeUpstream(t);
  const hub = await makeHub(t);

  const response = await fetch(`${hub.baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'ccs-missing/gpt-5.2', input: 'hello' }),
  });

  assert.equal(response.status, 400);
  assert.equal(upstream.seen.length, 0);
});

test('apply patches Codex config, writes catalog, and creates a backup', async (t) => {
  const hub = await makeHub(t);
  const configPath = path.join(hub.codexHome, 'config.toml');
  fs.writeFileSync(configPath, 'model = "old"\n\n[model_providers.custom]\nname = "old"\nbase_url = "https://old.test/v1"\n');
  await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Acme Cloud',
      baseUrl: 'https://api.acme.test/v1',
      apiKey: 'sk-test',
      models: ['gpt-5.2'],
      enabled: true,
    }),
  });

  const result = await jsonFetch(`${hub.baseUrl}/api/codex/apply`, { method: 'POST', body: '{}' });
  assert.equal(result.response.status, 200);
  assert.ok(fs.existsSync(result.body.backupPath));

  const text = fs.readFileSync(configPath, 'utf8');
  assert.match(text, /model_provider = "providerhub"/);
  assert.match(text, /model = "ccs-acme-cloud\/gpt-5.2"/);
  assert.match(text, /\[model_providers\.providerhub\]/);
  assert.match(text, /\[model_providers\.custom\]/);

  const catalog = JSON.parse(fs.readFileSync(hub.catalogPath, 'utf8'));
  assert.equal(catalog.models[0].slug, 'ccs-acme-cloud/gpt-5.2');
});

test('apply repairs old sessions before writing Codex config', async (t) => {
  const hub = await makeHub(t);
  await addProvider(hub);
  const configPath = path.join(hub.codexHome, 'config.toml');
  fs.writeFileSync(configPath, 'model = "old"\n');
  const dbPath = createSessionDatabase(hub.codexHome, [
    { id: 'old', model: 'ccs-acme-cloud/gpt-5.2', model_provider: 'custom' },
  ]);

  const result = await jsonFetch(`${hub.baseUrl}/api/codex/apply`, { method: 'POST', body: '{}' });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.sessionRepair.repaired, 1);
  assert.equal(result.body.sessionRepair.dbRepaired, 1);
  assert.equal(readSessionThread(dbPath, 'old').model_provider, 'providerhub');
  assert.match(fs.readFileSync(configPath, 'utf8'), /model = "ccs-acme-cloud\/gpt-5.2"/);
});

test('session repair API migrates matched custom sessions and creates a backup', async (t) => {
  const hub = await makeHub(t);
  await addProvider(hub);
  const dbPath = createSessionDatabase(hub.codexHome, [
    { id: 'exact', model: 'ccs-acme-cloud/gpt-5.2', model_provider: 'custom' },
    { id: 'bare', model: 'gpt-5.2', model_provider: 'custom' },
    { id: 'unknown', model: 'retired', model_provider: 'custom' },
    { id: 'official', model: 'gpt-5.2', model_provider: 'openai' },
  ]);

  const state = await jsonFetch(`${hub.baseUrl}/api/state`);
  assert.equal(state.body.codex.sessions.databasePath, dbPath);

  const scan = await jsonFetch(`${hub.baseUrl}/api/codex/sessions/scan`, { method: 'POST', body: '{}' });
  assert.equal(scan.response.status, 200);
  assert.equal(scan.body.customThreads, 3);
  assert.equal(scan.body.repairable, 2);
  assert.equal(scan.body.repaired, 0);
  assert.equal(scan.body.skippedUnsupported, 1);

  const repair = await jsonFetch(`${hub.baseUrl}/api/codex/sessions/repair`, { method: 'POST', body: '{}' });
  assert.equal(repair.response.status, 200);
  assert.equal(repair.body.repaired, 2);
  assert.ok(fs.existsSync(repair.body.backupPath));
  assert.deepEqual(readSessionThread(dbPath, 'exact'), {
    model: 'ccs-acme-cloud/gpt-5.2',
    model_provider: 'providerhub',
  });
  assert.deepEqual(readSessionThread(dbPath, 'bare'), {
    model: 'ccs-acme-cloud/gpt-5.2',
    model_provider: 'providerhub',
  });
  assert.equal(readSessionThread(dbPath, 'unknown').model_provider, 'custom');
  assert.equal(readSessionThread(dbPath, 'official').model_provider, 'openai');
});

test('session repair API reports a missing Codex database', async (t) => {
  const hub = await makeHub(t);
  const result = await jsonFetch(`${hub.baseUrl}/api/codex/sessions/repair`, { method: 'POST', body: '{}' });
  assert.equal(result.response.status, 404);
  assert.match(result.body.error.message, /会话数据库/);
});

test('provider CRUD persists structured model settings', async (t) => {
  const hub = await makeHub(t);
  const created = await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Acme Cloud',
      baseUrl: 'https://api.acme.test/v1',
      apiKey: 'sk-test',
      models: [
        {
          name: 'gpt-5.2',
          displayName: 'GPT-5.2 Pro',
          contextWindow: 400000,
          reasoningLevels: ['medium', 'high', 'xhigh'],
          defaultReasoningLevel: 'high',
        },
      ],
      enabled: true,
    }),
  });

  assert.equal(created.response.status, 201);
  const state = await jsonFetch(`${hub.baseUrl}/api/state`);
  assert.equal(state.body.aggregatedModels[0].contextWindow, 400000);
  assert.deepEqual(state.body.aggregatedModels[0].reasoningLevels, ['medium', 'high', 'xhigh']);
  assert.equal(state.body.aggregatedModels[0].defaultReasoningLevel, 'high');
});

test('settings select the Codex default model and regenerate the catalog order', async (t) => {
  const hub = await makeHub(t);
  const first = await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Acme Cloud',
      baseUrl: 'https://api.acme.test/v1',
      models: ['gpt-5.2'],
      enabled: true,
    }),
  });
  await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Local Lab',
      baseUrl: 'http://127.0.0.1:11434',
      models: [{ name: 'qwen3-coder', contextWindow: 128000, reasoningLevels: ['low', 'medium'], defaultReasoningLevel: 'medium' }],
      enabled: true,
    }),
  });

  const result = await jsonFetch(`${hub.baseUrl}/api/settings`, {
    method: 'PUT',
    body: JSON.stringify({ defaultModel: 'ccs-local-lab/qwen3-coder' }),
  });
  assert.equal(result.response.status, 200);

  const state = await jsonFetch(`${hub.baseUrl}/api/state`);
  assert.equal(state.body.settings.defaultModel, 'ccs-local-lab/qwen3-coder');
  assert.equal(state.body.aggregatedModels[0].id, 'ccs-local-lab/qwen3-coder');
  assert.match(state.body.codex.snippet, /model = "ccs-local-lab\/qwen3-coder"/);
  assert.match(state.body.codex.snippet, /model_reasoning_effort = "medium"/);

  const catalog = JSON.parse(fs.readFileSync(hub.catalogPath, 'utf8'));
  assert.equal(catalog.models[0].slug, 'ccs-local-lab/qwen3-coder');
  assert.equal(catalog.models[0].context_window, 128000);
  assert.equal(catalog.models[0].default_reasoning_level, 'medium');
});

test('model test endpoint calls the selected model with its reasoning level', async (t) => {
  const upstream = await fakeUpstream(t);
  const hub = await makeHub(t);
  const created = await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Acme Cloud',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-test-model',
      models: [{
        name: 'gpt-5.2',
        contextWindow: 400000,
        reasoningLevels: ['medium', 'high', 'xhigh'],
        defaultReasoningLevel: 'medium',
      }],
      enabled: true,
    }),
  });

  const result = await jsonFetch(`${hub.baseUrl}/api/test-model`, {
    method: 'POST',
    body: JSON.stringify({ providerId: created.body.id, model: 'gpt-5.2' }),
  });

  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.protocol, 'responses');
  assert.equal(result.body.text, 'OK');
  assert.ok(result.body.latencyMs >= 0);

  const forwarded = upstream.seen.find((entry) => entry.url === '/v1/responses');
  assert.equal(forwarded.headers.authorization, 'Bearer sk-test-model');
  const body = JSON.parse(forwarded.text);
  assert.equal(body.model, 'gpt-5.2');
  assert.equal(body.reasoning.effort, 'medium');
  assert.equal(body.stream, false);
});

test('responses gateway forwards streaming SSE responses', async (t) => {
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'x-upstream': 'streamed',
    });
    res.write('data: first\n\n');
    setTimeout(() => res.end('data: [DONE]\n\n'), 10);
  });
  const upstreamPort = await listenNode(upstream);
  t.after(() => closeNode(upstream));

  const hub = await makeHub(t);
  await jsonFetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Stream Cloud',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: 'sk-stream',
      models: ['gpt-5.2'],
      enabled: true,
    }),
  });

  const response = await fetch(`${hub.baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'ccs-stream-cloud/gpt-5.2', input: 'stream', stream: true }),
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.equal(response.headers.get('x-upstream'), 'streamed');
  assert.equal(await response.text(), 'data: first\n\ndata: [DONE]\n\n');
});

test('parseModelResponse accepts common upstream model payload shapes', () => {
  assert.deepEqual(parseModelResponse(['gpt-5.2', 'gpt-5.2', { id: 'deepseek/v4' }]), [
    'gpt-5.2',
    'deepseek/v4',
  ]);
  assert.deepEqual(parseModelResponse({ models: [{ name: 'qwen3-coder' }] }), ['qwen3-coder']);
  assert.deepEqual(parseModelResponse({ data: [{ model: 'claude-test' }] }), ['claude-test']);
  assert.deepEqual(parseModelResponse({ unexpected: true }), []);
});

test('provider update preserves identity and reports missing resources', async (t) => {
  const hub = await makeHub(t);
  const created = await addProvider(hub);

  const updated = await jsonFetch(`${hub.baseUrl}/api/providers/${created.id}`, {
    method: 'PUT',
    body: JSON.stringify({
      name: 'Acme Updated',
      baseUrl: 'https://new.acme.test/v1',
      models: [{ name: 'gpt-5.3', contextWindow: 300000 }],
      enabled: false,
    }),
  });

  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.id, created.id);
  assert.equal(updated.body.key, created.key);
  assert.equal(updated.body.name, 'Acme Updated');
  assert.equal(updated.body.apiKey, 'sk-test');
  assert.equal(updated.body.enabled, false);
  assert.equal(updated.body.models[0].name, 'gpt-5.3');

  const state = await jsonFetch(`${hub.baseUrl}/api/state`);
  assert.equal(state.body.providers[0].name, 'Acme Updated');
  assert.equal(state.body.aggregatedModels.length, 0);

  const missingUpdate = await jsonFetch(`${hub.baseUrl}/api/providers/missing`, {
    method: 'PUT',
    body: JSON.stringify({ name: 'Missing' }),
  });
  const missingDelete = await jsonFetch(`${hub.baseUrl}/api/providers/missing`, { method: 'DELETE' });
  assert.equal(missingUpdate.response.status, 404);
  assert.equal(missingDelete.response.status, 404);
});

test('OpenAI model list and detail endpoints expose aggregated metadata', async (t) => {
  const hub = await makeHub(t);
  await addProvider(hub, {
    models: [{
      name: 'gpt-5.2',
      contextWindow: 400000,
      reasoningLevels: ['medium', 'high'],
      defaultReasoningLevel: 'high',
    }],
  });

  const list = await jsonFetch(`${hub.baseUrl}/v1/models`);
  assert.equal(list.response.status, 200);
  assert.equal(list.body.object, 'list');
  assert.equal(list.body.data.length, 1);
  assert.equal(list.body.data[0].id, 'ccs-acme-cloud/gpt-5.2');
  assert.equal(list.body.data[0].context_window, 400000);
  assert.deepEqual(list.body.data[0].reasoning_levels, ['medium', 'high']);
  assert.equal(list.body.data[0].default_reasoning_level, 'high');

  const detail = await jsonFetch(`${hub.baseUrl}/v1/models/${list.body.data[0].id}`);
  assert.equal(detail.response.status, 200);
  assert.equal(detail.body.id, 'ccs-acme-cloud/gpt-5.2');
  assert.equal(detail.body.owned_by, 'Acme Cloud');

  const missing = await jsonFetch(`${hub.baseUrl}/v1/models/ccs-missing/model`);
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error.message, '模型不存在');
});

test('invalid JSON and unknown routes return the documented API errors', async (t) => {
  const hub = await makeHub(t);
  const malformed = await fetch(`${hub.baseUrl}/api/providers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"name":',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.message, '请求体不是有效 JSON');

  const apiMissing = await jsonFetch(`${hub.baseUrl}/api/not-found`);
  assert.equal(apiMissing.response.status, 404);
  assert.equal(apiMissing.body.error.message, '接口不存在');

  const pageMissing = await jsonFetch(`${hub.baseUrl}/not-found`);
  assert.equal(pageMissing.response.status, 404);
  assert.equal(pageMissing.body.error.message, '页面文件不存在');
});

test('fetch-models reports upstream status and non-JSON failures', async (t) => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/bad/v1/models') {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('upstream down');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('not json');
  });
  const port = await listenNode(upstream);
  t.after(() => closeNode(upstream));

  const hub = await makeHub(t);
  const badStatus = await jsonFetch(`${hub.baseUrl}/api/fetch-models`, {
    method: 'POST',
    body: JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/bad/v1`, apiKey: '' }),
  });
  assert.equal(badStatus.response.status, 500);
  assert.equal(badStatus.body.error.message, '上游返回 HTTP 503: upstream down');

  const badJson = await jsonFetch(`${hub.baseUrl}/api/fetch-models`, {
    method: 'POST',
    body: JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/text/v1`, apiKey: '' }),
  });
  assert.equal(badJson.response.status, 500);
  assert.equal(badJson.body.error.message, '上游 /models 返回的不是 JSON');
});

test('model test endpoint reports upstream and connection failures', async (t) => {
  const upstream = http.createServer((req, res) => {
    res.setHeader('x-request-id', 'req_bad_auth');
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid key' } }));
  });
  const upstreamPort = await listenNode(upstream);
  t.after(() => closeNode(upstream));

  const hub = await makeHub(t);
  const rejected = await jsonFetch(`${hub.baseUrl}/api/test-model`, {
    method: 'POST',
    body: JSON.stringify({
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: 'sk-bad',
      modelConfig: { name: 'gpt-5.2', defaultReasoningLevel: 'medium' },
    }),
  });
  assert.equal(rejected.response.status, 200);
  assert.equal(rejected.body.ok, false);
  assert.equal(rejected.body.status, 401);
  assert.equal(rejected.body.requestId, 'req_bad_auth');
  assert.equal(rejected.body.error, 'invalid key');

  const closed = http.createServer();
  const closedPort = await listenNode(closed);
  await closeNode(closed);
  const unreachable = await jsonFetch(`${hub.baseUrl}/api/test-model`, {
    method: 'POST',
    body: JSON.stringify({
      baseUrl: `http://127.0.0.1:${closedPort}/v1`,
      apiKey: 'sk-test',
      modelConfig: { name: 'gpt-5.2' },
    }),
  });
  assert.equal(unreachable.response.status, 200);
  assert.equal(unreachable.body.ok, false);
  assert.equal(unreachable.body.status, 0);
  assert.ok(unreachable.body.error);
});

test('compact and chat routes proxy with provider auth and report connection errors', async (t) => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    seen.push({ url: req.url, headers: req.headers, payload });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, model: payload.model }));
  });
  const upstreamPort = await listenNode(upstream);
  t.after(() => closeNode(upstream));

  const hub = await makeHub(t);
  await addProvider(hub, {
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    apiKey: 'sk-provider',
  });

  for (const endpoint of ['compact', 'chat']) {
    const path = endpoint === 'compact' ? '/v1/responses/compact' : '/v1/chat/completions';
    const response = await jsonFetch(`${hub.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-client' },
      body: JSON.stringify({ model: 'ccs-acme-cloud/gpt-5.2', input: endpoint }),
    });
    assert.equal(response.response.status, 200);
    assert.equal(response.body.url, path);
  }

  assert.equal(seen[0].headers.authorization, 'Bearer sk-provider');
  assert.equal(seen[1].headers.authorization, 'Bearer sk-provider');
  assert.equal(seen[0].payload.model, 'gpt-5.2');
  assert.equal(seen[1].payload.model, 'gpt-5.2');

  const closed = http.createServer();
  const closedPort = await listenNode(closed);
  await closeNode(closed);
  await addProvider(hub, {
    name: 'Dead Cloud',
    baseUrl: `http://127.0.0.1:${closedPort}/v1`,
    models: ['dead-model'],
  });

  const failed = await jsonFetch(`${hub.baseUrl}/v1/responses`, {
    method: 'POST',
    body: JSON.stringify({ model: 'ccs-dead-cloud/dead-model', input: 'hello' }),
  });
  assert.equal(failed.response.status, 502);
  assert.match(failed.body.error.message, /上游连接失败/);
});

test('static assets are served with no-cache and missing pages stay JSON', async (t) => {
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-hub-public-'));
  fs.mkdirSync(path.join(publicDir, 'assets'));
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>Provider Hub Test</title>');
  fs.writeFileSync(path.join(publicDir, 'assets', 'app.js'), 'console.log("ok");');
  t.after(() => fs.rmSync(publicDir, { recursive: true, force: true }));

  const hub = await makeHub(t, { publicDir });
  const page = await fetch(`${hub.baseUrl}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.match(await page.text(), /Provider Hub Test/);

  const asset = await fetch(`${hub.baseUrl}/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /javascript/);
  assert.equal(asset.headers.get('cache-control'), 'no-cache');
  assert.match(await asset.text(), /console\.log/);

  const missing = await jsonFetch(`${hub.baseUrl}/missing.txt`);
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error.message, '页面文件不存在');
});

test('missing production build returns a clear page error and rejects invalid settings', async (t) => {
  const publicDir = path.join(os.tmpdir(), `provider-hub-missing-public-${process.pid}-${Date.now()}`);
  const hub = await makeHub(t, { publicDir });
  const page = await jsonFetch(`${hub.baseUrl}/`);
  assert.equal(page.response.status, 404);
  assert.equal(page.body.error.message, '页面文件不存在');

  await addProvider(hub);
  const invalidDefault = await jsonFetch(`${hub.baseUrl}/api/settings`, {
    method: 'PUT',
    body: JSON.stringify({ defaultModel: 'ccs-missing/model' }),
  });
  assert.equal(invalidDefault.response.status, 400);
  assert.equal(invalidDefault.body.error.message, '默认模型不存在或未启用');
});

test('health reports the gateway and malformed aggregated IDs are rejected', async (t) => {
  const hub = await makeHub(t);
  const health = await jsonFetch(`${hub.baseUrl}/health`);
  assert.equal(health.response.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.service, 'codex-provider-hub');
  assert.equal(path.resolve(health.body.projectRoot), path.resolve(__dirname, '..'));
  assert.equal(health.body.pid, process.pid);
  assert.equal(health.body.gateway, `${hub.baseUrl}/v1`);

  const invalid = await jsonFetch(`${hub.baseUrl}/v1/responses`, {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-5.2', input: 'hello' }),
  });
  assert.equal(invalid.response.status, 400);
  assert.match(invalid.body.error.message, /ccs-供应商\/模型/);

  const missingModelTest = await jsonFetch(`${hub.baseUrl}/api/test-model`, {
    method: 'POST',
    body: JSON.stringify({ providerId: 'missing', model: 'missing' }),
  });
  assert.equal(missingModelTest.response.status, 400);
  assert.equal(missingModelTest.body.error.message, '找不到要测试的模型');
});

test('model tests extract alternate text formats and tolerate non-JSON errors', async (t) => {
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (payload.model === 'output-array') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ output: [{ content: [{ text: 'A' }, { output_text: 'B' }] }] }));
      return;
    }
    if (payload.model === 'choices-array') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: [{ text: 'C' }, { text: 'D' }] } }] }));
      return;
    }
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('bad gateway');
  });
  const port = await listenNode(upstream);
  t.after(() => closeNode(upstream));

  const hub = await makeHub(t);
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const outputArray = await jsonFetch(`${hub.baseUrl}/api/test-model`, {
    method: 'POST',
    body: JSON.stringify({ baseUrl, modelConfig: { name: 'output-array' } }),
  });
  assert.equal(outputArray.body.ok, true);
  assert.equal(outputArray.body.text, 'A\nB');

  const choicesArray = await jsonFetch(`${hub.baseUrl}/api/test-model`, {
    method: 'POST',
    body: JSON.stringify({ baseUrl, modelConfig: { name: 'choices-array' } }),
  });
  assert.equal(choicesArray.body.ok, true);
  assert.equal(choicesArray.body.text, 'C\nD');

  const nonJsonFailure = await jsonFetch(`${hub.baseUrl}/api/test-model`, {
    method: 'POST',
    body: JSON.stringify({ baseUrl, modelConfig: { name: 'bad-json' } }),
  });
  assert.equal(nonJsonFailure.body.ok, false);
  assert.equal(nonJsonFailure.body.status, 502);
  assert.equal(nonJsonFailure.body.error, 'bad gateway');
});

test('PUBLIC_BASE_URL controls the published gateway URL', async (t) => {
  const original = process.env.PUBLIC_BASE_URL;
  t.after(() => {
    if (original === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = original;
  });

  const hub = await makeHub(t);
  process.env.PUBLIC_BASE_URL = 'https://gateway.example/custom/v1';
  let state = await jsonFetch(`${hub.baseUrl}/api/state`);
  assert.equal(state.body.gateway.url, 'https://gateway.example/custom/v1');

  process.env.PUBLIC_BASE_URL = 'https://gateway.example/custom';
  state = await jsonFetch(`${hub.baseUrl}/api/state`);
  assert.equal(state.body.gateway.url, 'https://gateway.example/custom/v1');
});
