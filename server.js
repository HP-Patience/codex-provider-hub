const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const Fastify = require('fastify');
const fastifyStatic = require('@fastify/static');

const {
  decodeModelId,
  endpointUrl,
  normalizeBaseUrl,
  createProviderKey,
  buildAggregatedModels,
  buildModelCatalog,
  buildCodexSnippet,
  patchCodexConfig,
  normalizeModelConfig,
} = require('./lib/core');
const { createStore, writeJsonAtomic } = require('./lib/store');
const { findCodexStateDatabase, scanCodexSessions, repairCodexSessions } = require('./lib/codex-sessions');

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_PROXY_BODY_BYTES = 128 * 1024 * 1024;
const DEFAULT_PORT = 8787;
const SERVICE_ID = 'codex-provider-hub';

function parseBodyLimit(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function sendJson(reply, status, body) {
  return reply
    .code(status)
    .type('application/json; charset=utf-8')
    .header('cache-control', 'no-store')
    .send(body);
}

function sendError(reply, status, message, details) {
  return sendJson(reply, status, {
    error: {
      message,
      ...(details ? { details } : {}),
    },
  });
}

function cleanModels(value) {
  const list = Array.isArray(value)
    ? value
    : String(value || '').split(/[\n,]/);
  const seen = new Set();
  const models = [];
  for (const entry of list) {
    const model = normalizeModelConfig(entry);
    if (!model || seen.has(model.name)) continue;
    seen.add(model.name);
    models.push(model);
  }
  return models;
}

function parseModelResponse(payload) {
  const source = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];
  return [...new Set(source
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      return entry?.id || entry?.model || entry?.name || '';
    })
    .map((item) => String(item || '').trim())
    .filter(Boolean))];
}

async function fetchModels(baseUrl, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const headers = { accept: 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const response = await fetch(endpointUrl(baseUrl, 'models'), {
      headers,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`上游返回 HTTP ${response.status}: ${text.slice(0, 500)}`);
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error('上游 /models 返回的不是 JSON');
    }
    return parseModelResponse(payload);
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('连接超时（20 秒）');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function extractModelTestText(payload) {
  if (typeof payload?.output_text === 'string' && payload.output_text.trim()) {
    return payload.output_text.trim();
  }
  if (Array.isArray(payload?.output)) {
    const text = payload.output
      .flatMap((item) => Array.isArray(item?.content) ? item.content : [])
      .map((part) => part?.text || part?.output_text || '')
      .filter(Boolean)
      .join('\n')
      .trim();
    if (text) return text;
  }
  const choice = payload?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content.map((part) => part?.text || '').filter(Boolean).join('\n').trim();
  }
  return '';
}

async function testModel({ baseUrl, apiKey, modelConfig }) {
  const model = normalizeModelConfig(modelConfig);
  if (!model) throw new Error('模型配置无效');
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const body = {
    model: model.name,
    instructions: 'You are a connectivity test. Follow the user request exactly and answer briefly.',
    input: 'Reply with exactly: OK',
    max_output_tokens: 32,
    store: false,
    stream: false,
    reasoning: { effort: model.defaultReasoningLevel },
  };

  try {
    const response = await fetch(endpointUrl(baseUrl, 'responses'), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    const latencyMs = Date.now() - started;
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    const requestId = response.headers.get('x-request-id') || payload?.id || '';
    if (!response.ok) {
      return {
        ok: false,
        protocol: 'responses',
        status: response.status,
        latencyMs,
        model: model.name,
        requestId,
        error: payload?.error?.message || text.slice(0, 500) || `HTTP ${response.status}`,
      };
    }
    const responseText = extractModelTestText(payload);
    return {
      ok: true,
      protocol: 'responses',
      status: response.status,
      latencyMs,
      model: model.name,
      requestId,
      text: (responseText || '(请求成功，但未返回文本)').slice(0, 500),
      reasoningLevel: model.defaultReasoningLevel,
    };
  } catch (error) {
    return {
      ok: false,
      protocol: 'responses',
      status: 0,
      latencyMs: Date.now() - started,
      model: model.name,
      error: error.name === 'AbortError' ? '测试超时（60 秒）' : error.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function defaultCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function createHubServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(__dirname, 'data'));
  const codexHome = path.resolve(options.codexHome || defaultCodexHome());
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'dist'));
  const providersPath = path.join(dataDir, 'providers.json');
  const catalogPath = path.join(dataDir, 'model-catalog.json');
  const configPath = path.join(codexHome, 'config.toml');
  const store = createStore(providersPath);
  const bodyLimit = parseBodyLimit(
    options.bodyLimit ?? process.env.MAX_BODY_BYTES,
    MAX_BODY_BYTES,
  );
  const proxyBodyLimit = parseBodyLimit(
    options.proxyBodyLimit ?? process.env.PROXY_BODY_LIMIT_BYTES,
    Math.max(bodyLimit, DEFAULT_PROXY_BODY_BYTES),
  );

  function readState() {
    const data = store.read();
    const providers = Array.isArray(data.providers) ? data.providers : [];
    const storedSettings = data.settings && typeof data.settings === 'object' ? data.settings : {};
    const aggregatedModels = buildAggregatedModels(providers, storedSettings.defaultModel);
    const defaultModel = aggregatedModels[0]?.id || '';
    return {
      data,
      providers,
      settings: { ...storedSettings, defaultModel },
      aggregatedModels,
    };
  }

  function writeCatalog(providers, defaultModel) {
    writeJsonAtomic(catalogPath, buildModelCatalog(providers, defaultModel));
  }

  function saveData(providers, settings) {
    const data = {
      schemaVersion: 1,
      settings: { defaultModel: settings.defaultModel || '' },
      providers,
    };
    store.write(data);
    writeCatalog(providers, data.settings.defaultModel);
    return data;
  }

  function defaultModelFor(providers, preferred) {
    const rows = buildAggregatedModels(providers, preferred);
    return rows[0]?.id || '';
  }

  function gatewayUrl() {
    const explicit = process.env.PUBLIC_BASE_URL;
    if (explicit) return explicit.replace(/\/+$/, '').endsWith('/v1')
      ? explicit.replace(/\/+$/, '')
      : `${explicit.replace(/\/+$/, '')}/v1`;
    const address = app.server.address();
    const port = address && typeof address === 'object' ? address.port : DEFAULT_PORT;
    return `http://127.0.0.1:${port}/v1`;
  }

  function codexSessionDatabasePath() {
    try {
      return findCodexStateDatabase(codexHome);
    } catch {
      return '';
    }
  }

  function statePayload() {
    const { providers, settings, aggregatedModels } = readState();
    const firstModel = aggregatedModels[0]?.id || '';
    return {
      providers: clone(providers),
      settings,
      aggregatedModels,
      gateway: {
        url: gatewayUrl(),
        modelsUrl: `${gatewayUrl()}/models`,
      },
      codex: {
        configPath,
        catalogPath,
        firstModel,
        modelCount: aggregatedModels.length,
        sessions: {
          databasePath: codexSessionDatabasePath(),
        },
        snippet: buildCodexSnippet({
          gatewayUrl: gatewayUrl(),
          catalogPath,
          firstModel,
          defaultReasoningLevel: aggregatedModels[0]?.defaultReasoningLevel,
        }),
      },
    };
  }

  function normalizeProviderInput(input, existing = {}) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('供应商名称不能为空');
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const models = cleanModels(input.models);
    return {
      ...existing,
      name,
      baseUrl,
      apiKey: String(input.apiKey ?? existing.apiKey ?? ''),
      models,
      enabled: input.enabled === undefined ? existing.enabled !== false : Boolean(input.enabled),
    };
  }

  function createProvider(input) {
    const { providers, settings } = readState();
    const used = new Set(providers.map((provider) => provider.key));
    const key = createProviderKey(input.name, used);
    const now = new Date().toISOString();
    const provider = normalizeProviderInput(input, {
      id: key,
      key,
      createdAt: now,
    });
    provider.updatedAt = now;
    const next = [...providers, provider];
    saveData(next, {
      ...settings,
      defaultModel: defaultModelFor(next, settings.defaultModel),
    });
    return provider;
  }

  function updateProvider(id, input) {
    const { providers, settings } = readState();
    const index = providers.findIndex((provider) => provider.id === id);
    if (index < 0) return null;
    const current = providers[index];
    const updated = normalizeProviderInput(input, current);
    updated.id = current.id;
    updated.key = current.key;
    updated.createdAt = current.createdAt;
    updated.updatedAt = new Date().toISOString();
    const next = providers.slice();
    next[index] = updated;
    saveData(next, {
      ...settings,
      defaultModel: defaultModelFor(next, settings.defaultModel),
    });
    return updated;
  }

  function deleteProvider(id) {
    const { providers, settings } = readState();
    const next = providers.filter((provider) => provider.id !== id);
    if (next.length === providers.length) return false;
    saveData(next, {
      ...settings,
      defaultModel: defaultModelFor(next, settings.defaultModel),
    });
    return true;
  }

  function updateSettings(input) {
    const { providers, settings } = readState();
    const requested = String(input.defaultModel || '').trim();
    const rows = buildAggregatedModels(providers, requested);
    if (requested && !rows.some((row) => row.id === requested)) return null;
    const defaultModel = requested || rows[0]?.id || '';
    saveData(providers, { ...settings, defaultModel });
    return { defaultModel };
  }

  function applyCodexConfig() {
    const { providers, aggregatedModels } = readState();
    if (!aggregatedModels.length) throw new Error('至少添加一个供应商和模型后才能应用配置');

    let sessionRepair = null;
    try {
      sessionRepair = repairCodexSessions({ codexHome, models: aggregatedModels });
    } catch (error) {
      if (error.statusCode !== 404) throw error;
      sessionRepair = { skipped: true, reason: error.message, repaired: 0, repairable: 0 };
    }

    writeCatalog(providers);
    const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    let backupPath = '';
    if (fs.existsSync(configPath)) {
      backupPath = `${configPath}.providerhub-backup-${timestamp()}`;
      fs.copyFileSync(configPath, backupPath);
    }
    const output = patchCodexConfig(existing, {
      gatewayUrl: gatewayUrl(),
      catalogPath,
      firstModel: aggregatedModels[0].id,
      defaultReasoningLevel: aggregatedModels[0].defaultReasoningLevel,
    });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const temporary = `${configPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(temporary, output, 'utf8');
    fs.renameSync(temporary, configPath);
    return { configPath, backupPath, sessionRepair, snippet: buildCodexSnippet({
      gatewayUrl: gatewayUrl(),
      catalogPath,
      firstModel: aggregatedModels[0].id,
      defaultReasoningLevel: aggregatedModels[0].defaultReasoningLevel,
    }) };
  }

  function routeTarget(body) {
    const decoded = decodeModelId(body?.model);
    if (!decoded) return null;
    const { providers } = readState();
    const provider = providers.find((entry) =>
      entry.enabled !== false &&
      entry.key === decoded.providerKey &&
      Array.isArray(entry.models) &&
      entry.models.some((model) => normalizeModelConfig(model)?.name === decoded.model));
    return provider ? { provider, upstreamModel: decoded.model } : false;
  }

  function copyProxyRequestHeaders(request) {
    const headers = {};
    for (const [key, value] of Object.entries(request.headers)) {
      if (['host', 'authorization', 'content-length', 'transfer-encoding', 'accept-encoding', 'connection'].includes(key)) continue;
      if (value !== undefined) headers[key] = value;
    }
    return headers;
  }

  function copyProxyResponseHeaders(upstream, reply) {
    for (const [key, value] of upstream.headers) {
      if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) continue;
      reply.header(key, value);
    }
  }

  async function proxyOpenAi(request, reply, endpoint) {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const target = routeTarget(body);
    if (target === null) {
      return sendError(reply, 400, '模型 ID 必须使用 ccs-供应商/模型 的形式', {
        model: body.model || null,
      });
    }
    if (target === false) {
      return sendError(reply, 400, '找不到该聚合模型，请检查供应商是否启用、模型是否仍在列表中', {
        model: body.model || null,
      });
    }

    const upstreamBody = { ...body, model: target.upstreamModel };
    const headers = copyProxyRequestHeaders(request);
    headers['content-type'] = 'application/json';
    if (target.provider.apiKey) headers.authorization = `Bearer ${target.provider.apiKey}`;

    let upstream;
    try {
      upstream = await fetch(endpointUrl(target.provider.baseUrl, endpoint), {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
      });
    } catch (error) {
      return sendError(reply, 502, `上游连接失败: ${error.message}`);
    }

    reply.code(upstream.status);
    copyProxyResponseHeaders(upstream, reply);
    if (!upstream.body) return reply.send();

    return reply.send(Readable.fromWeb(upstream.body));
  }

  const app = Fastify({
    bodyLimit,
    logger: options.logger || false,
  });

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const text = body.trim();
    if (!text) return done(null, {});
    try {
      return done(null, JSON.parse(text));
    } catch {
      const error = new Error('请求体不是有效 JSON');
      error.statusCode = 400;
      error.code = 'FST_ERR_CTP_INVALID_JSON_BODY';
      return done(error);
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (reply.sent) return;
    if (error.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
      return sendError(reply, 400, '请求体不是有效 JSON');
    }
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return sendError(reply, 413, '请求体过大');
    }
    const status = Number.isInteger(error.statusCode) && error.statusCode >= 400
      ? error.statusCode
      : 500;
    request.log.error({ err: error }, 'request failed');
    return sendError(reply, status, error.message || '服务器内部错误');
  });

  app.setNotFoundHandler((request, reply) => {
    const pathname = new URL(request.raw.url || '/', 'http://localhost').pathname;
    if (pathname.startsWith('/api/') || pathname.startsWith('/v1/')) {
      return sendError(reply, 404, '接口不存在');
    }
    return sendError(reply, 404, '页面文件不存在');
  });

  app.get('/health', async (request, reply) => sendJson(reply, 200, {
    ok: true,
    service: SERVICE_ID,
    projectRoot: __dirname,
    pid: process.pid,
    gateway: gatewayUrl(),
  }));

  app.get('/api/state', async (request, reply) => sendJson(reply, 200, statePayload()));

  app.put('/api/settings', async (request, reply) => {
    const settings = updateSettings(request.body || {});
    if (!settings) return sendError(reply, 400, '默认模型不存在或未启用');
    return sendJson(reply, 200, settings);
  });

  app.post('/api/providers', async (request, reply) => {
    const provider = createProvider(request.body || {});
    return sendJson(reply, 201, provider);
  });

  app.put('/api/providers/:id', async (request, reply) => {
    const provider = updateProvider(request.params.id, request.body || {});
    if (!provider) return sendError(reply, 404, '供应商不存在');
    return sendJson(reply, 200, provider);
  });

  app.delete('/api/providers/:id', async (request, reply) => {
    const deleted = deleteProvider(request.params.id);
    if (!deleted) return sendError(reply, 404, '供应商不存在');
    return sendJson(reply, 200, { ok: true });
  });

  app.post('/api/fetch-models', async (request, reply) => {
    const body = request.body || {};
    const models = await fetchModels(body.baseUrl, String(body.apiKey || ''));
    return sendJson(reply, 200, { models, count: models.length });
  });

  app.post('/api/test-model', async (request, reply) => {
    const body = request.body || {};
    const { providers } = readState();
    let provider = null;
    let modelConfig = null;

    if (body.providerId) {
      provider = providers.find((entry) => entry.id === body.providerId);
      modelConfig = provider?.models
        ?.map(normalizeModelConfig)
        .find((model) => model?.name === body.model);
    } else {
      provider = {
        baseUrl: body.baseUrl,
        apiKey: body.apiKey,
      };
      modelConfig = normalizeModelConfig(body.modelConfig || { name: body.model });
    }

    if (!provider || !modelConfig) {
      return sendError(reply, 400, '找不到要测试的模型');
    }
    const result = await testModel({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      modelConfig,
    });
    return sendJson(reply, 200, result);
  });

  app.post('/api/codex/apply', async (request, reply) => {
    const result = applyCodexConfig();
    return sendJson(reply, 200, { ok: true, ...result });
  });

  app.post('/api/codex/sessions/scan', async (request, reply) => {
    const { aggregatedModels } = readState();
    return sendJson(reply, 200, scanCodexSessions({ codexHome, models: aggregatedModels }));
  });

  app.post('/api/codex/sessions/repair', async (request, reply) => {
    const { aggregatedModels } = readState();
    return sendJson(reply, 200, repairCodexSessions({ codexHome, models: aggregatedModels }));
  });

  app.get('/v1/models', async (request, reply) => {
    const { aggregatedModels } = readState();
    return sendJson(reply, 200, {
      object: 'list',
      data: aggregatedModels.map((model) => ({
        id: model.id,
        object: 'model',
        created: 0,
        owned_by: model.providerName,
        context_window: model.contextWindow,
        reasoning_levels: model.reasoningLevels,
        default_reasoning_level: model.defaultReasoningLevel,
      })),
    });
  });

  app.get('/v1/models/*', async (request, reply) => {
    let id;
    try {
      const pathname = new URL(request.raw.url || '/', 'http://localhost').pathname;
      id = decodeURIComponent(pathname.slice('/v1/models/'.length));
    } catch {
      return sendError(reply, 400, '模型 ID 无效');
    }
    const row = readState().aggregatedModels.find((model) => model.id === id);
    if (!row) return sendError(reply, 404, '模型不存在');
    return sendJson(reply, 200, { id: row.id, object: 'model', created: 0, owned_by: row.providerName });
  });

  app.post(
    '/v1/responses',
    { bodyLimit: proxyBodyLimit },
    async (request, reply) => proxyOpenAi(request, reply, 'responses'),
  );
  app.post(
    '/v1/responses/compact',
    { bodyLimit: proxyBodyLimit },
    async (request, reply) => proxyOpenAi(request, reply, 'responses/compact'),
  );
  app.post(
    '/v1/chat/completions',
    { bodyLimit: proxyBodyLimit },
    async (request, reply) => proxyOpenAi(request, reply, 'chat/completions'),
  );

  if (fs.existsSync(publicDir)) {
    app.register(fastifyStatic, {
      root: publicDir,
      prefix: '/',
      wildcard: false,
      index: ['index.html'],
      setHeaders: (reply) => {
        reply.header('cache-control', 'no-cache');
      },
    });
  } else {
    app.get('/', async (request, reply) => sendError(reply, 404, '页面文件不存在'));
  }

  const initialState = readState();
  writeCatalog(initialState.providers, initialState.settings.defaultModel);

  return {
    server: app,
    app,
    store,
    providersPath,
    catalogPath,
    configPath,
  };
}

async function start() {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const hub = createHubServer({ logger: process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : false });

  try {
    await hub.server.listen({ port, host });
    console.log(`Provider Hub 已启动: http://${host}:${port}`);
    console.log(`Codex Base URL: http://127.0.0.1:${port}/v1`);
    console.log(`配置文件: ${hub.configPath}`);
  } catch (error) {
    console.error(`Provider Hub 启动失败: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void start();
}

module.exports = {
  createHubServer,
  fetchModels,
  parseModelResponse,
};
