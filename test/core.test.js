const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeBaseUrl,
  endpointUrl,
  createProviderKey,
  encodeModelId,
  decodeModelId,
  buildAggregatedModels,
  buildModelCatalog,
  buildCodexSnippet,
  patchCodexConfig,
} = require('../lib/core');

const providers = [
  {
    id: 'acme',
    key: 'acme',
    name: 'Acme Cloud',
    baseUrl: 'https://api.acme.test/v1',
    apiKey: 'sk-acme',
    models: ['gpt-5.2', 'deepseek/v4'],
    enabled: true,
  },
  {
    id: 'local',
    key: 'local',
    name: 'Local Lab',
    baseUrl: 'http://127.0.0.1:11434',
    apiKey: '',
    models: ['qwen3-coder'],
    enabled: true,
  },
  {
    id: 'off',
    key: 'off',
    name: 'Disabled',
    baseUrl: 'https://off.test/v1',
    apiKey: 'x',
    models: ['hidden-model'],
    enabled: false,
  },
];

test('normalizeBaseUrl preserves custom prefixes and strips trailing slashes', () => {
  assert.equal(normalizeBaseUrl(' https://api.acme.test/v1/// '), 'https://api.acme.test/v1');
  assert.throws(() => normalizeBaseUrl('api.acme.test/v1'), /http/);
  assert.throws(() => normalizeBaseUrl('http://[invalid'), /格式无效/);
});

test('endpointUrl appends /v1 only for origin-only URLs', () => {
  assert.equal(endpointUrl('https://api.acme.test', 'responses'), 'https://api.acme.test/v1/responses');
  assert.equal(endpointUrl('https://api.acme.test/v1', 'models'), 'https://api.acme.test/v1/models');
  assert.equal(endpointUrl('https://api.acme.test/openai', 'responses'), 'https://api.acme.test/openai/responses');
});

test('createProviderKey produces stable unique URL-safe key candidates', () => {
  assert.equal(createProviderKey('Acme Cloud / 主线路', new Set()), 'acme-cloud');
  assert.equal(createProviderKey('Acme Cloud', new Set(['acme-cloud'])), 'acme-cloud-2');
  const unicodeKey = createProviderKey('中文供应商', new Set());
  assert.match(unicodeKey, /^provider-[a-z0-9]+$/);
  assert.equal(createProviderKey('中文供应商', new Set()), unicodeKey);
});

test('model IDs round-trip provider key and upstream model', () => {
  const id = encodeModelId('acme', 'deepseek/v4');
  assert.equal(id, 'ccs-acme/deepseek/v4');
  assert.deepEqual(decodeModelId(id), { providerKey: 'acme', model: 'deepseek/v4' });
  assert.equal(decodeModelId('deepseek/v4'), null);
  assert.equal(decodeModelId('ccs-/missing-provider'), null);
});

test('aggregated models include only enabled providers and deduplicate within a provider', () => {
  const rows = buildAggregatedModels([
    ...providers,
    { ...providers[0], models: ['gpt-5.2', 'gpt-5.2'] },
  ]);
  assert.deepEqual(rows.map((row) => row.id), [
    'ccs-acme/gpt-5.2',
    'ccs-acme/deepseek/v4',
    'ccs-local/qwen3-coder',
  ]);
  assert.equal(rows[0].providerName, 'Acme Cloud');
});

test('model catalog carries Codex UI metadata and namespaced slugs', () => {
  const catalog = buildModelCatalog(providers);
  assert.equal(catalog.models.length, 3);
  assert.equal(catalog.models[0].slug, 'ccs-acme/gpt-5.2');
  assert.match(catalog.models[0].display_name, /Acme Cloud/);
  assert.equal(catalog.models[0].visibility, 'list');
  assert.equal(catalog.models[0].context_window, 200000);
  assert.ok(catalog.models.every((model) => model.support_verbosity === false));
});

test('Codex snippet points at the local gateway and first aggregated model', () => {
  const snippet = buildCodexSnippet({
    gatewayUrl: 'http://127.0.0.1:8787/v1',
    catalogPath: 'C:\\Users\\me\\.codex\\provider-hub-model-catalog.json',
    firstModel: 'ccs-acme/gpt-5.2',
  });
  assert.match(snippet, /model_provider = "providerhub"/);
  assert.match(snippet, /model = "ccs-acme\/gpt-5.2"/);
  assert.match(snippet, /base_url = "http:\/\/127\.0\.0\.1:8787\/v1"/);
  assert.match(snippet, /model_catalog_json = "C:\\\\Users\\\\me/);
});

test('patchCodexConfig preserves unrelated tables and replaces the managed provider block', () => {
  const input = `model_provider = "custom"\nmodel = "old"\nmodel_reasoning_effort = "high"\n\n[model_providers.custom]\nname = "old"\nbase_url = "https://old.test/v1"\n\n[model_providers.providerhub]\nname = "old hub"\nbase_url = "http://old"\n\n[[skills.config]]\npath = 'C:\\skills\\x\\SKILL.md'\n`;
  const output = patchCodexConfig(input, {
    gatewayUrl: 'http://127.0.0.1:8787/v1',
    catalogPath: 'C:\\Users\\me\\.codex\\provider-hub-model-catalog.json',
    firstModel: 'ccs-acme/gpt-5.2',
  });
  assert.match(output, /^model_provider = "providerhub"/);
  assert.match(output, /model = "ccs-acme\/gpt-5.2"/);
  assert.match(output, /model_reasoning_effort = "high"/);
  assert.match(output, /\[model_providers\.custom\]/);
  assert.doesNotMatch(output, /old hub/);
  assert.match(output, /\[\[skills\.config\]\]/);
  assert.equal((output.match(/\[model_providers\.providerhub\]/g) || []).length, 1);
});

const structuredProviders = [
  {
    id: 'acme',
    key: 'acme',
    name: 'Acme Cloud',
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
  },
  {
    id: 'local',
    key: 'local',
    name: 'Local Lab',
    models: [
      {
        name: 'qwen3-coder',
        displayName: 'Qwen3 Coder',
        contextWindow: 128000,
        reasoningLevels: ['low', 'medium'],
        defaultReasoningLevel: 'medium',
      },
    ],
    enabled: true,
  },
];

test('structured model settings flow into aggregated model metadata', () => {
  const rows = buildAggregatedModels(structuredProviders);
  assert.equal(rows[0].displayName, 'GPT-5.2 Pro');
  assert.equal(rows[0].contextWindow, 400000);
  assert.deepEqual(rows[0].reasoningLevels, ['medium', 'high', 'xhigh']);
  assert.equal(rows[0].defaultReasoningLevel, 'high');
});

test('model catalog uses each model context window and reasoning levels', () => {
  const catalog = buildModelCatalog(structuredProviders);
  assert.equal(catalog.models[0].context_window, 400000);
  assert.equal(catalog.models[0].max_context_window, 400000);
  assert.equal(catalog.models[0].auto_compact_token_limit, 360000);
  assert.equal(catalog.models[0].default_reasoning_level, 'high');
  assert.deepEqual(
    catalog.models[0].supported_reasoning_levels.map((level) => level.effort),
    ['medium', 'high', 'xhigh'],
  );
});

test('selected default model is moved first and marked default', () => {
  const rows = buildAggregatedModels(structuredProviders, 'ccs-local/qwen3-coder');
  assert.equal(rows[0].id, 'ccs-local/qwen3-coder');
  assert.equal(rows[0].isDefault, true);
  assert.equal(rows[1].isDefault, false);
});

test('Codex snippet and config patch sync the selected default reasoning level', () => {
  const snippet = buildCodexSnippet({
    gatewayUrl: 'http://127.0.0.1:8787/v1',
    catalogPath: 'C:\\Users\\me\\.codex\\provider-hub-model-catalog.json',
    firstModel: 'ccs-acme/gpt-5.2',
    defaultReasoningLevel: 'medium',
  });
  assert.match(snippet, /model_reasoning_effort = "medium"/);
  assert.match(snippet, /model_auto_compact_token_limit = 700000/);

  const output = patchCodexConfig('model = "old"\nmodel_reasoning_effort = "high"\n', {
    gatewayUrl: 'http://127.0.0.1:8787/v1',
    catalogPath: 'C:\\Users\\me\\.codex\\provider-hub-model-catalog.json',
    firstModel: 'ccs-acme/gpt-5.2',
    defaultReasoningLevel: 'medium',
  });
  assert.equal((output.match(/model_reasoning_effort/g) || []).length, 1);
  assert.equal((output.match(/model_auto_compact_token_limit/g) || []).length, 1);
  assert.match(output, /model_reasoning_effort = "medium"/);
  assert.match(output, /model_auto_compact_token_limit = 700000/);
});
