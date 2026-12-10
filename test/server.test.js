const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHubServer } = require('../server');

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
