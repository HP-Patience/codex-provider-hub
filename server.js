const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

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

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_PORT = 8787;

function sendJson(res, status, body) {
  if (res.headersSent) return;
  const payload = `${JSON.stringify(body, null, 2)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendError(res, status, message, details) {
  sendJson(res, status, {
    error: {
      message,
      ...(details ? { details } : {}),
    },
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('请求体不是有效 JSON');
  }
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
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'public'));
  const providersPath = path.join(dataDir, 'providers.json');
  const catalogPath = path.join(dataDir, 'model-catalog.json');
  const configPath = path.join(codexHome, 'config.toml');
  const store = createStore(providersPath);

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
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : DEFAULT_PORT;
    return `http://127.0.0.1:${port}/v1`;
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
    return { configPath, backupPath, snippet: buildCodexSnippet({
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

  function copyProxyRequestHeaders(req) {
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (['host', 'authorization', 'content-length', 'accept-encoding', 'connection'].includes(key)) continue;
      if (value !== undefined) headers[key] = value;
    }
    return headers;
  }

  function copyProxyResponseHeaders(upstream, res) {
    for (const [key, value] of upstream.headers) {
      if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) continue;
      res.setHeader(key, value);
    }
  }

  async function proxyOpenAi(req, res, endpoint) {
    const body = await readJson(req);
    const target = routeTarget(body);
    if (target === null) {
      sendError(res, 400, '模型 ID 必须使用 ccs-供应商/模型 的形式', {
        model: body?.model || null,
      });
      return;
    }
    if (target === false) {
      sendError(res, 400, '找不到该聚合模型，请检查供应商是否启用、模型是否仍在列表中', {
        model: body?.model || null,
      });
      return;
    }

    const upstreamBody = { ...body, model: target.upstreamModel };
    const headers = copyProxyRequestHeaders(req);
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
      sendError(res, 502, `上游连接失败: ${error.message}`);
      return;
    }

    res.statusCode = upstream.status;
    copyProxyResponseHeaders(upstream, res);
    if (!upstream.body) {
      res.end();
      return;
    }
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', (error) => {
      if (!res.headersSent) sendError(res, 502, error.message);
      else res.destroy(error);
    });
    stream.pipe(res);
  }

  function serveStatic(req, res, pathname) {
    let relative;
    try {
      relative = decodeURIComponent(pathname);
    } catch {
      sendError(res, 400, '路径无效');
      return;
    }
    if (relative === '/') relative = '/index.html';
    const candidate = path.resolve(publicDir, `.${relative}`);
    if (candidate !== publicDir && !candidate.startsWith(`${publicDir}${path.sep}`)) {
      sendError(res, 403, '禁止访问');
      return;
    }
    let filePath = candidate;
    try {
      if (fs.statSync(filePath).isDirectory()) filePath = path.join(filePath, 'index.html');
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) throw new Error('not a file');
      const ext = path.extname(filePath).toLowerCase();
      const types = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
      };
      res.writeHead(200, {
        'content-type': types[ext] || 'application/octet-stream',
        'content-length': stat.size,
        'cache-control': 'no-cache',
      });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(filePath).pipe(res);
    } catch {
      sendError(res, 404, '页面文件不存在');
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const { pathname } = url;

      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, gateway: gatewayUrl() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, statePayload());
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/settings') {
        const settings = updateSettings(await readJson(req));
        if (!settings) sendError(res, 400, '默认模型不存在或未启用');
        else sendJson(res, 200, settings);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/providers') {
        const body = await readJson(req);
        const provider = createProvider(body);
        sendJson(res, 201, provider);
        return;
      }

      const providerMatch = pathname.match(/^\/api\/providers\/([^/]+)$/);
      if (providerMatch && req.method === 'PUT') {
        const provider = updateProvider(decodeURIComponent(providerMatch[1]), await readJson(req));
        if (!provider) sendError(res, 404, '供应商不存在');
        else sendJson(res, 200, provider);
        return;
      }

      if (providerMatch && req.method === 'DELETE') {
        const deleted = deleteProvider(decodeURIComponent(providerMatch[1]));
        if (!deleted) sendError(res, 404, '供应商不存在');
        else sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/fetch-models') {
        const body = await readJson(req);
        const models = await fetchModels(body.baseUrl, String(body.apiKey || ''));
        sendJson(res, 200, { models, count: models.length });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test-model') {
        const body = await readJson(req);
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
          sendError(res, 400, '找不到要测试的模型');
          return;
        }
        const result = await testModel({
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          modelConfig,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/codex/apply') {
        const result = applyCodexConfig();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/models') {
        const { aggregatedModels } = readState();
        sendJson(res, 200, {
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
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/v1/models/')) {
        const id = decodeURIComponent(pathname.slice('/v1/models/'.length));
        const row = readState().aggregatedModels.find((model) => model.id === id);
        if (!row) sendError(res, 404, '模型不存在');
        else sendJson(res, 200, { id: row.id, object: 'model', created: 0, owned_by: row.providerName });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/responses') {
        await proxyOpenAi(req, res, 'responses');
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/responses/compact') {
        await proxyOpenAi(req, res, 'responses/compact');
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/chat/completions') {
        await proxyOpenAi(req, res, 'chat/completions');
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && !pathname.startsWith('/api/') && !pathname.startsWith('/v1/')) {
        serveStatic(req, res, pathname);
        return;
      }

      sendError(res, 404, '接口不存在');
    } catch (error) {
      sendError(res, 500, error.message || '服务器内部错误');
    }
  });

  const initialState = readState();
  writeCatalog(initialState.providers, initialState.settings.defaultModel);

  return {
    server,
    store,
    providersPath,
    catalogPath,
    configPath,
  };
}

if (require.main === module) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const hub = createHubServer();
  hub.server.on('error', (error) => {
    console.error(`Provider Hub 启动失败: ${error.message}`);
    process.exitCode = 1;
  });
  hub.server.listen(port, host, () => {
    console.log(`Provider Hub 已启动: http://${host}:${port}`);
    console.log(`Codex Base URL: http://127.0.0.1:${port}/v1`);
    console.log(`配置文件: ${hub.configPath}`);
  });
}

module.exports = {
  createHubServer,
  fetchModels,
  parseModelResponse,
};










