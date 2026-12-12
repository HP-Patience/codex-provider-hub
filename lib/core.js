const CODEX_PREFIX = 'ccs-';
const CODEX_PROVIDER_ID = 'providerhub';
const CODEX_PROVIDER_NAME = 'Provider Hub';
const DEFAULT_CONTEXT_WINDOW = 200000;
const AUTO_COMPACT_TOKEN_LIMIT = 700000;
const DEFAULT_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh'];
const DEFAULT_REASONING_LEVEL = 'high';

const REASONING_LEVELS = [
  { effort: 'none', description: 'No extra reasoning' },
  { effort: 'minimal', description: 'Minimal reasoning' },
  { effort: 'low', description: 'Fast responses with lighter reasoning' },
  { effort: 'medium', description: 'Balances speed and reasoning depth' },
  { effort: 'high', description: 'Greater reasoning depth for complex problems' },
  { effort: 'xhigh', description: 'Extra high reasoning depth' },
  { effort: 'max', description: 'Maximum reasoning effort' },
  { effort: 'ultra', description: 'Very high reasoning effort' },
];
const REASONING_LEVEL_NAMES = new Set(REASONING_LEVELS.map((level) => level.effort));

const CODEX_BASE_INSTRUCTIONS =
  'You are Codex, a coding agent. You and the user share the same workspace and collaborate to achieve the user\'s goals.';

function normalizeBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error('Base URL 必须以 http:// 或 https:// 开头');
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Base URL 格式无效');
  }

  if (!parsed.hostname) throw new Error('Base URL 缺少主机名');
  if (parsed.search || parsed.hash) throw new Error('Base URL 不能包含查询参数或锚点');

  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

function endpointUrl(baseUrl, endpoint) {
  const base = normalizeBaseUrl(baseUrl);
  const suffix = String(endpoint || '').replace(/^\/+|\/+$/g, '');
  const parsed = new URL(base);
  const alreadyVersioned = parsed.pathname && parsed.pathname !== '/';
  return `${base}/${alreadyVersioned ? '' : 'v1/'}${suffix}`;
}

function slugify(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function stableHash(value) {
  let hash = 2166136261;
  for (const char of String(value)) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function createProviderKey(name, usedKeys = new Set()) {
  const base = slugify(name) || `provider-${stableHash(name)}`;
  let key = base;
  let suffix = 2;
  while (usedKeys.has(key)) {
    key = `${base}-${suffix}`;
    suffix += 1;
  }
  return key;
}

function encodeModelId(providerKey, model) {
  const key = String(providerKey || '').trim();
  const upstream = String(model || '').trim();
  if (!key || key.includes('/')) throw new Error('供应商 key 无效');
  if (!upstream) throw new Error('模型名称不能为空');
  return `${CODEX_PREFIX}${key}/${upstream}`;
}

function decodeModelId(modelId) {
  const raw = String(modelId || '');
  if (!raw.startsWith(CODEX_PREFIX)) return null;
  const rest = raw.slice(CODEX_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  return {
    providerKey: rest.slice(0, slash),
    model: rest.slice(slash + 1),
  };
}

function providerKeyOf(provider) {
  return String(provider.key || provider.id || slugify(provider.name) || '').trim();
}

function normalizeModelConfig(entry) {
  const raw = typeof entry === 'string' ? { name: entry } : (entry || {});
  const name = String(raw.name || raw.id || raw.model || '').trim();
  if (!name) return null;

  const parsedWindow = Number(raw.contextWindow ?? raw.context_window);
  const contextWindow = Number.isFinite(parsedWindow) && parsedWindow > 0
    ? Math.floor(parsedWindow)
    : DEFAULT_CONTEXT_WINDOW;

  const requestedLevels = Array.isArray(raw.reasoningLevels)
    ? raw.reasoningLevels
    : Array.isArray(raw.reasoning_levels)
      ? raw.reasoning_levels
      : DEFAULT_REASONING_LEVELS;
  const reasoningLevels = [...new Set(requestedLevels
    .map((level) => String(level || '').toLowerCase())
    .filter((level) => REASONING_LEVEL_NAMES.has(level)))];
  const finalLevels = reasoningLevels.length ? reasoningLevels : [...DEFAULT_REASONING_LEVELS];

  const requestedDefault = String(raw.defaultReasoningLevel ?? raw.default_reasoning_level ?? '').toLowerCase();
  const defaultReasoningLevel = finalLevels.includes(requestedDefault)
    ? requestedDefault
    : finalLevels.includes(DEFAULT_REASONING_LEVEL)
      ? DEFAULT_REASONING_LEVEL
      : finalLevels[0];

  return {
    name,
    displayName: String(raw.displayName || raw.display_name || name).trim() || name,
    contextWindow,
    reasoningLevels: finalLevels,
    defaultReasoningLevel,
  };
}

function buildAggregatedModels(providers, requestedDefaultModel) {
  const rows = [];
  const seen = new Set();

  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!provider || provider.enabled === false) continue;
    const providerKey = providerKeyOf(provider);
    if (!providerKey) continue;

    for (const entry of Array.isArray(provider.models) ? provider.models : []) {
      const model = normalizeModelConfig(entry);
      if (!model) continue;
      const id = encodeModelId(providerKey, model.name);
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push({
        id,
        providerKey,
        providerId: provider.id,
        providerName: provider.name,
        upstreamModel: model.name,
        displayName: model.displayName,
        contextWindow: model.contextWindow,
        reasoningLevels: model.reasoningLevels,
        defaultReasoningLevel: model.defaultReasoningLevel,
      });
    }
  }

  const selectedDefault = rows.some((row) => row.id === requestedDefaultModel)
    ? requestedDefaultModel
    : rows[0]?.id || '';
  const defaultIndex = rows.findIndex((row) => row.id === selectedDefault);
  if (defaultIndex > 0) {
    const [selected] = rows.splice(defaultIndex, 1);
    rows.unshift(selected);
  }
  return rows.map((row) => ({
    ...row,
    isDefault: row.id === selectedDefault,
  }));
}

function buildModelCatalog(providers, requestedDefaultModel) {
  const rows = buildAggregatedModels(providers, requestedDefaultModel);
  return {
    models: rows.map((row, index) => ({
      slug: row.id,
      display_name: `${row.displayName} · ${row.providerName}`,
      description: `${row.providerName} · ${row.upstreamModel} · ${row.contextWindow.toLocaleString('en-US')} context`,
      base_instructions: CODEX_BASE_INSTRUCTIONS,
      context_window: row.contextWindow,
      max_context_window: row.contextWindow,
      auto_compact_token_limit: Math.min(
        Math.floor(row.contextWindow * 0.9),
        AUTO_COMPACT_TOKEN_LIMIT,
      ),
      default_reasoning_level: row.defaultReasoningLevel,
      default_reasoning_summary: 'none',
      effective_context_window_percent: 95,
      experimental_supported_tools: [],
      input_modalities: ['text', 'image'],
      priority: index + 1,
      service_tiers: [],
      additional_speed_tiers: [],
      shell_type: 'shell_command',
      supported_in_api: true,
      supported_reasoning_levels: row.reasoningLevels.map((effort) => ({
        effort,
        description: REASONING_LEVELS.find((level) => level.effort === effort)?.description || effort,
      })),
      supports_image_detail_original: false,
      supports_parallel_tool_calls: false,
      support_verbosity: false,
      supports_reasoning_summaries: true,
      supports_search_tool: false,
      truncation_policy: { limit: 10000, mode: 'bytes' },
      visibility: 'list',
      availability_nux: null,
      upgrade: null,
    })),
  };
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function buildCodexSnippet({ gatewayUrl, catalogPath, firstModel, defaultReasoningLevel }) {
  const model = String(firstModel || '').trim();
  const reasoning = String(defaultReasoningLevel || 'high').trim() || 'high';
  return [
    `model_provider = ${tomlString(CODEX_PROVIDER_ID)}`,
    `model = ${tomlString(model)}`,
    `model_catalog_json = ${tomlString(catalogPath)}`,
    `model_reasoning_effort = ${tomlString(reasoning)}`,
    `model_auto_compact_token_limit = ${AUTO_COMPACT_TOKEN_LIMIT}`,
    '',
    `[model_providers.${CODEX_PROVIDER_ID}]`,
    `name = ${tomlString(CODEX_PROVIDER_NAME)}`,
    `base_url = ${tomlString(gatewayUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
  ].join('\n');
}

function splitTopLevel(text) {
  const lines = text.split(/\r?\n/);
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTable < 0) return { top: lines, body: [] };
  return { top: lines.slice(0, firstTable), body: lines.slice(firstTable) };
}

function removeManagedProviderBlock(lines) {
  const output = [];
  let skipping = false;
  for (const line of lines) {
    if (/^\s*\[model_providers\.providerhub\]\s*(?:#.*)?$/.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && /^\s*\[/.test(line)) skipping = false;
    if (!skipping) output.push(line);
  }
  return output;
}

function patchCodexConfig(originalText, options) {
  const original = String(originalText || '').replace(/^\uFEFF/, '');
  const { top, body } = splitTopLevel(original);
  const managedKeys = /^\s*(?:model_provider|model|model_catalog_json|model_reasoning_effort|model_auto_compact_token_limit)\s*=/;
  const remainingTop = top.filter((line) => !managedKeys.test(line));
  const remainingBody = removeManagedProviderBlock(body);

  const cleanedTop = remainingTop.join('\n').trim();
  const cleanedBody = remainingBody.join('\n').trim();
  const managedTop = [
    `model_provider = ${tomlString(CODEX_PROVIDER_ID)}`,
    `model = ${tomlString(options.firstModel)}`,
    `model_catalog_json = ${tomlString(options.catalogPath)}`,
    `model_reasoning_effort = ${tomlString(options.defaultReasoningLevel || 'high')}`,
    `model_auto_compact_token_limit = ${AUTO_COMPACT_TOKEN_LIMIT}`,
  ].join('\n');
  const providerBlock = [
    `[model_providers.${CODEX_PROVIDER_ID}]`,
    `name = ${tomlString(CODEX_PROVIDER_NAME)}`,
    `base_url = ${tomlString(options.gatewayUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
  ].join('\n');

  return [managedTop, cleanedTop, cleanedBody, providerBlock]
    .filter(Boolean)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd() + '\n';
}

module.exports = {
  CODEX_PREFIX,
  AUTO_COMPACT_TOKEN_LIMIT,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_REASONING_LEVELS,
  REASONING_LEVELS,
  normalizeModelConfig,
  CODEX_PROVIDER_ID,
  normalizeBaseUrl,
  endpointUrl,
  createProviderKey,
  encodeModelId,
  decodeModelId,
  buildAggregatedModels,
  buildModelCatalog,
  buildCodexSnippet,
  patchCodexConfig,
};




