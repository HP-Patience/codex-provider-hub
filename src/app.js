'use strict';

const DEFAULT_CONTEXT_WINDOW = 200000;
const DEFAULT_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh'];
const DEFAULT_REASONING_LEVEL = 'high';
const REASONING_LEVELS = [
  { value: 'none', label: '无' },
  { value: 'minimal', label: '极低' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'xhigh', label: '很高' },
  { value: 'max', label: '最大' },
  { value: 'ultra', label: '超高' },
];
const REASONING_VALUES = new Set(REASONING_LEVELS.map((level) => level.value));

const app = {
  data: null,
  currentId: null,
  isNew: false,
  formModels: [],
  fetchedModels: [],
  selectedFetchedModels: new Set(),
  formTestResults: new Map(),
  modelTestResults: new Map(),
  toastTimer: null,
};

const el = (id) => document.getElementById(id);

const dom = {
  liveChip: el('liveChip'),
  liveText: el('liveText'),
  applyCodexBtn: el('applyCodexBtn'),
  gatewayUrl: el('gatewayUrl'),
  copyGatewayBtn: el('copyGatewayBtn'),
  statProviders: el('statProviders'),
  statModels: el('statModels'),
  addProviderBtn: el('addProviderBtn'),
  emptyAddBtn: el('emptyAddBtn'),
  providerList: el('providerList'),
  editorEmpty: el('editorEmpty'),
  providerForm: el('providerForm'),
  formTitle: el('formTitle'),
  providerName: el('providerName'),
  providerBaseUrl: el('providerBaseUrl'),
  providerApiKey: el('providerApiKey'),
  providerEnabled: el('providerEnabled'),
  modelEditorHint: el('modelEditorHint'),
  modelConfigList: el('modelConfigList'),
  addModelBtn: el('addModelBtn'),
  fetchModelsBtn: el('fetchModelsBtn'),
  deleteProviderBtn: el('deleteProviderBtn'),
  saveProviderBtn: el('saveProviderBtn'),
  defaultModelSelect: el('defaultModelSelect'),
  catalogCount: el('catalogCount'),
  modelList: el('modelList'),
  configSnippet: el('configSnippet'),
  configPath: el('configPath'),
  catalogPath: el('catalogPath'),
  sessionDbPath: el('sessionDbPath'),
  repairSessionsBtn: el('repairSessionsBtn'),
  sessionRepairResult: el('sessionRepairResult'),
  copyConfigBtn: el('copyConfigBtn'),
  modelPickerDialog: el('modelPickerDialog'),
  modelPickerDescription: el('modelPickerDescription'),
  modelPickerSearch: el('modelPickerSearch'),
  modelPickerSelectedCount: el('modelPickerSelectedCount'),
  modelPickerList: el('modelPickerList'),
  confirmModelPickerBtn: el('confirmModelPickerBtn'),
  closeModelPickerBtn: el('closeModelPickerBtn'),
  cancelModelPickerBtn: el('cancelModelPickerBtn'),
  toast: el('toast'),
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: { message: text } };
    }
  }
  if (!response.ok) {
    throw new Error(body?.error?.message || `请求失败（HTTP ${response.status}）`);
  }
  return body;
}

function showToast(message, type = 'success') {
  clearTimeout(app.toastTimer);
  dom.toast.textContent = message;
  dom.toast.classList.toggle('is-error', type === 'error');
  dom.toast.classList.add('is-visible');
  app.toastTimer = setTimeout(() => {
    dom.toast.classList.remove('is-visible');
  }, type === 'error' ? 5000 : 3200);
}

function normalizeModel(entry) {
  const raw = typeof entry === 'string' ? { name: entry } : (entry || {});
  const name = String(raw.name || raw.upstreamModel || raw.id || '').trim();
  const windowValue = Number(raw.contextWindow ?? raw.context_window);
  const contextWindow = Number.isFinite(windowValue) && windowValue > 0
    ? Math.floor(windowValue)
    : DEFAULT_CONTEXT_WINDOW;
  const requestedLevels = Array.isArray(raw.reasoningLevels)
    ? raw.reasoningLevels
    : Array.isArray(raw.reasoning_levels)
      ? raw.reasoning_levels
      : DEFAULT_REASONING_LEVELS;
  const reasoningLevels = [...new Set(requestedLevels
    .map((level) => String(level || '').toLowerCase())
    .filter((level) => REASONING_VALUES.has(level)))];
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

function blankModel(name = '') {
  return {
    name,
    displayName: name,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    reasoningLevels: [...DEFAULT_REASONING_LEVELS],
    defaultReasoningLevel: DEFAULT_REASONING_LEVEL,
  };
}

function formatNumber(value) {
  return new Intl.NumberFormat('zh-CN').format(Number(value) || 0);
}

function reasoningLabel(value) {
  return REASONING_LEVELS.find((level) => level.value === value)?.label || value;
}

function formatLatency(value) {
  return `${Math.max(0, Math.round(Number(value) || 0))} ms`;
}

function testResultHtml(result) {
  if (!result) return '';
  if (result.status === 'loading') {
    return '<div class="test-result is-loading">正在测试模型…</div>';
  }
  if (result.ok) {
    const text = result.text ? ` · ${escapeHtml(result.text)}` : '';
    const reasoning = result.reasoningLevel ? ` · ${escapeHtml(reasoningLabel(result.reasoningLevel))}` : '';
    return `<div class="test-result is-success">测试通过 · ${formatLatency(result.latencyMs)}${reasoning}${text}</div>`;
  }
  const status = result.status ? `HTTP ${result.status} · ` : '';
  return `<div class="test-result is-failure">测试失败 · ${escapeHtml(status + (result.error || '未知错误'))}</div>`;
}

async function runFormModelTest(index) {
  const model = normalizeModel(app.formModels[index]);
  if (!model.name) {
    showToast('请先填写模型名称', 'error');
    return;
  }
  const baseUrl = dom.providerBaseUrl.value.trim();
  if (!baseUrl) {
    showToast('请先填写 Base URL', 'error');
    dom.providerBaseUrl.focus();
    return;
  }

  const key = model.name;
  app.formTestResults.set(key, { status: 'loading' });
  renderModelConfigList();
  try {
    const result = await api('/api/test-model', {
      method: 'POST',
      body: JSON.stringify({
        baseUrl,
        apiKey: dom.providerApiKey.value,
        modelConfig: model,
        model: model.name,
      }),
    });
    app.formTestResults.set(key, result);
  } catch (error) {
    app.formTestResults.set(key, { ok: false, error: error.message, latencyMs: 0, status: 0 });
  }
  renderModelConfigList();
}

async function runSavedModelTest(modelId) {
  const model = app.data?.aggregatedModels?.find((entry) => entry.id === modelId);
  if (!model) return;
  app.modelTestResults.set(modelId, { status: 'loading' });
  renderModels();
  try {
    const result = await api('/api/test-model', {
      method: 'POST',
      body: JSON.stringify({ providerId: model.providerId, model: model.upstreamModel }),
    });
    app.modelTestResults.set(modelId, result);
  } catch (error) {
    app.modelTestResults.set(modelId, { ok: false, error: error.message, latencyMs: 0, status: 0 });
  }
  renderModels();
}

function setLive(online) {
  dom.liveChip.classList.toggle('is-offline', !online);
  dom.liveText.textContent = online ? '本地网关在线' : '连接失败';
}

function currentProvider() {
  if (!app.data || !app.currentId) return null;
  return app.data.providers.find((provider) => provider.id === app.currentId) || null;
}

function renderStats() {
  const providers = app.data?.providers || [];
  const models = app.data?.aggregatedModels || [];
  dom.statProviders.textContent = String(providers.length);
  dom.statModels.textContent = String(models.length);
  dom.gatewayUrl.textContent = app.data?.gateway?.url || 'http://127.0.0.1:8787/v1';
  dom.catalogCount.textContent = String(models.length);
  dom.applyCodexBtn.disabled = models.length === 0;
}

function renderProviders() {
  const providers = app.data?.providers || [];
  if (!providers.length) {
    dom.providerList.innerHTML = `
      <div class="provider-empty">
        <strong>还没有供应商</strong>
        <span>点击右上角按钮添加</span>
      </div>`;
    return;
  }

  dom.providerList.innerHTML = providers.map((provider) => {
    const active = provider.id === app.currentId;
    const initial = (provider.name || '?').trim().slice(0, 1).toUpperCase();
    const url = provider.baseUrl.replace(/^https?:\/\//, '');
    return `
      <button class="provider-card ${active ? 'is-active' : ''} ${provider.enabled === false ? 'is-disabled' : ''}"
        type="button" data-provider-id="${escapeHtml(provider.id)}" aria-pressed="${active}">
        <span class="provider-avatar">${escapeHtml(initial)}</span>
        <span class="provider-info">
          <strong>${escapeHtml(provider.name)}</strong>
          <span>${escapeHtml(url)}</span>
        </span>
        <span class="provider-count">${provider.models?.length || 0}</span>
      </button>`;
  }).join('');
}

function renderModelConfigList() {
  if (!app.formModels.length) {
    dom.modelConfigList.innerHTML = `
      <div class="models-empty">
        <span>还没有模型配置</span>
        <button class="btn btn-secondary" id="inlineAddModelBtn" type="button">添加模型</button>
      </div>`;
    return;
  }

  dom.modelConfigList.innerHTML = app.formModels.map((model, index) => {
    const levelOptions = model.reasoningLevels.map((level) => `
      <option value="${escapeHtml(level)}" ${level === model.defaultReasoningLevel ? 'selected' : ''}>
        ${escapeHtml(reasoningLabel(level))}
      </option>`).join('');
    const levelChecks = REASONING_LEVELS.map((level) => `
      <label class="level-option">
        <input type="checkbox" data-reasoning-level="${level.value}" ${model.reasoningLevels.includes(level.value) ? 'checked' : ''}>
        <span>${level.label}</span>
      </label>`).join('');
    const testResult = app.formTestResults.get(model.name);
    const testing = testResult?.status === 'loading';

    return `
      <div class="model-config-row" data-model-index="${index}">
        <div class="model-config-main">
          <label class="field model-name-field">
            <span>模型名称</span>
            <input data-model-field="name" type="text" value="${escapeHtml(model.name)}" spellcheck="false" placeholder="例如：gpt-5.2">
          </label>
          <label class="field context-field">
            <span>上下文窗口</span>
            <div class="number-input">
              <input data-model-field="contextWindow" type="number" min="1" step="1000" value="${model.contextWindow}">
              <span>tokens</span>
            </div>
          </label>
          <label class="field default-level-field">
            <span>默认思考等级</span>
            <select data-model-field="defaultReasoningLevel" ${model.reasoningLevels.length ? '' : 'disabled'}>
              ${levelOptions}
            </select>
          </label>
          <div class="model-row-actions">
            <button class="btn btn-small btn-secondary" data-test-form-model="${index}" type="button" ${testing ? 'disabled' : ''}>
              ${testing ? '测试中…' : '测试模型'}
            </button>
            <button class="remove-model-button" data-remove-model="${index}" type="button">删除</button>
          </div>
        </div>
        <div class="reasoning-row">
          <span class="reasoning-label">可用思考等级</span>
          <div class="level-options">${levelChecks}</div>
        </div>
        ${testResultHtml(testResult)}
      </div>`;
  }).join('');

  dom.modelEditorHint.textContent = `已配置 ${app.formModels.length} 个模型，每个模型可独立设置上下文和思考等级。`;
}
function fillProviderForm(provider) {
  app.formTestResults.clear();
  dom.providerName.value = provider?.name || '';
  dom.providerBaseUrl.value = provider?.baseUrl || '';
  dom.providerApiKey.value = provider?.apiKey || '';
  dom.providerEnabled.checked = provider ? provider.enabled !== false : true;
  app.formModels = provider && Array.isArray(provider.models) && provider.models.length
    ? provider.models.map(normalizeModel)
    : [blankModel()];
  renderModelConfigList();
}

function renderForm() {
  const provider = currentProvider();
  const showForm = app.isNew || Boolean(provider);
  dom.editorEmpty.hidden = showForm;
  dom.providerForm.hidden = !showForm;
  dom.deleteProviderBtn.hidden = app.isNew || !provider;

  if (!showForm) return;
  dom.formTitle.textContent = app.isNew ? '新增供应商' : provider.name;
  fillProviderForm(app.isNew ? null : provider);
}

function renderDefaultSelector() {
  const models = app.data?.aggregatedModels || [];
  if (!models.length) {
    dom.defaultModelSelect.innerHTML = '<option value="">暂无可用模型</option>';
    dom.defaultModelSelect.disabled = true;
    return;
  }

  dom.defaultModelSelect.disabled = false;
  dom.defaultModelSelect.innerHTML = models.map((model) => `
    <option value="${escapeHtml(model.id)}" ${model.isDefault ? 'selected' : ''}>
      ${escapeHtml(model.displayName)} · ${escapeHtml(model.providerName)}
    </option>`).join('');
}

function renderModels() {
  const models = app.data?.aggregatedModels || [];
  if (!models.length) {
    dom.modelList.innerHTML = `
      <div class="models-empty">
        <span>添加供应商和模型后，这里会显示 Codex 可选模型。</span>
      </div>`;
    return;
  }

  dom.modelList.innerHTML = models.map((model) => {
    const testResult = app.modelTestResults.get(model.id);
    const testing = testResult?.status === 'loading';
    return `
      <article class="model-list-row ${model.isDefault ? 'is-default' : ''}">
        <div class="model-list-main">
          <strong>${escapeHtml(model.displayName)}</strong>
          <span>${escapeHtml(model.providerName)} · ${escapeHtml(model.upstreamModel)}</span>
        </div>
        <div class="model-meta">
          <span class="meta-pill">${formatNumber(model.contextWindow)} tokens</span>
          <span class="meta-pill">默认 ${escapeHtml(reasoningLabel(model.defaultReasoningLevel))}</span>
          <span class="meta-pill">${model.reasoningLevels.map((level) => escapeHtml(reasoningLabel(level))).join(' / ')}</span>
        </div>
        <div class="model-row-actions">
          <button class="btn btn-small btn-secondary" data-test-saved-model="${escapeHtml(model.id)}" type="button" ${testing ? 'disabled' : ''}>
            ${testing ? '测试中…' : '测试'}
          </button>
          <button class="btn btn-small ${model.isDefault ? 'btn-selected' : 'btn-secondary'}"
            type="button" data-set-default="${escapeHtml(model.id)}" ${model.isDefault ? 'disabled' : ''}>
            ${model.isDefault ? '当前默认' : '设为默认'}
          </button>
        </div>
        ${testResultHtml(testResult)}
      </article>`;
  }).join('');
}
function renderConfig() {
  const codex = app.data?.codex;
  const snippet = codex?.snippet || '';
  dom.configSnippet.textContent = snippet;
  dom.configPath.textContent = codex?.configPath || '未知';
  dom.catalogPath.textContent = codex?.catalogPath || '未知';
  dom.sessionDbPath.textContent = codex?.sessions?.databasePath || '未找到';
  dom.repairSessionsBtn.disabled = !codex?.sessions?.databasePath || !app.data?.aggregatedModels?.length;
  dom.repairSessionsBtn.title = !codex?.sessions?.databasePath
    ? '没有找到 Codex 会话数据库'
    : !app.data?.aggregatedModels?.length
      ? '请先添加可用模型'
      : '扫描 custom 会话并迁移到 Provider Hub';
  dom.copyConfigBtn.disabled = !snippet;
}

function renderAll() {
  renderStats();
  renderProviders();
  renderForm();
  renderDefaultSelector();
  renderModels();
  renderConfig();
}

async function refreshState(selectedId) {
  const data = await api('/api/state');
  app.data = data;

  if (selectedId) {
    app.currentId = selectedId;
    app.isNew = false;
  } else if (app.isNew) {
    app.currentId = null;
  } else if (app.currentId && data.providers.some((provider) => provider.id === app.currentId)) {
    // Keep selection.
  } else {
    app.currentId = data.providers[0]?.id || null;
  }

  renderAll();
  setLive(true);
}

function openNewProvider() {
  app.currentId = null;
  app.isNew = true;
  renderProviders();
  renderForm();
  requestAnimationFrame(() => dom.providerName.focus());
}

function selectProvider(id) {
  if (!app.data?.providers.some((provider) => provider.id === id)) return;
  app.currentId = id;
  app.isNew = false;
  renderProviders();
  renderForm();
}

async function copyText(value) {
  const text = String(value || '');
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  showToast('已复制到剪贴板');
}

async function saveDefaultModel(modelId) {
  if (!modelId) return;
  try {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ defaultModel: modelId }),
    });
    await refreshState(app.currentId);
    showToast('已更新 Codex 默认模型');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function addModel(name = '') {
  app.formModels.push(blankModel(name));
  renderModelConfigList();
  const rows = dom.modelConfigList.querySelectorAll('.model-config-row');
  rows[rows.length - 1]?.querySelector('[data-model-field="name"]')?.focus();
}

function updateModelPickerSelection() {
  const count = app.selectedFetchedModels.size;
  dom.modelPickerSelectedCount.textContent = `已选择 ${count} 个`;
  dom.confirmModelPickerBtn.disabled = count === 0;
  dom.confirmModelPickerBtn.textContent = count ? `添加所选模型 (${count})` : '添加所选模型';
}

function renderModelPicker() {
  const existing = new Set(app.formModels.map((model) => model.name).filter(Boolean));
  dom.modelPickerDescription.textContent = `从上游读取到 ${app.fetchedModels.length} 个模型，请选择需要加入配置的模型。`;
  dom.modelPickerList.innerHTML = app.fetchedModels.map((name) => {
    const isExisting = existing.has(name);
    return `
      <label class="model-picker-option ${isExisting ? 'is-existing' : ''}" data-picker-model-name="${escapeHtml(name)}">
        <input type="checkbox" data-fetched-model="${escapeHtml(name)}" ${isExisting ? 'checked disabled' : ''}>
        <code>${escapeHtml(name)}</code>
        <span class="picker-status">${isExisting ? '已配置' : '选择'}</span>
      </label>`;
  }).join('') || '<div class="model-picker-empty">没有可选择的模型</div>';
  filterModelPicker();
  updateModelPickerSelection();
}

function filterModelPicker() {
  const query = dom.modelPickerSearch.value.trim().toLowerCase();
  for (const option of dom.modelPickerList.querySelectorAll('[data-picker-model-name]')) {
    option.hidden = query && !option.dataset.pickerModelName.toLowerCase().includes(query);
  }
}

function openModelPicker(models) {
  app.fetchedModels = [...new Set(models)];
  app.selectedFetchedModels.clear();
  dom.modelPickerSearch.value = '';
  renderModelPicker();
  if (!dom.modelPickerDialog.open) dom.modelPickerDialog.showModal();
  dom.modelPickerSearch.focus();
}

function closeModelPicker() {
  if (dom.modelPickerDialog.open) dom.modelPickerDialog.close();
}

function addSelectedFetchedModels() {
  const existing = new Set(app.formModels.map((model) => model.name).filter(Boolean));
  const additions = app.fetchedModels.filter((name) => app.selectedFetchedModels.has(name) && !existing.has(name));
  if (!additions.length) return;
  app.formModels.push(...additions.map((name) => blankModel(name)));
  closeModelPicker();
  renderModelConfigList();
  showToast(`已加入 ${additions.length} 个模型`);
}

async function handleFetchModels() {
  const baseUrl = dom.providerBaseUrl.value.trim();
  if (!baseUrl) {
    showToast('请先填写 Base URL', 'error');
    dom.providerBaseUrl.focus();
    return;
  }

  const original = dom.fetchModelsBtn.textContent;
  dom.fetchModelsBtn.disabled = true;
  dom.fetchModelsBtn.textContent = '读取中…';
  try {
    const result = await api('/api/fetch-models', {
      method: 'POST',
      body: JSON.stringify({ baseUrl, apiKey: dom.providerApiKey.value }),
    });
    if (!result.models.length) {
      showToast('上游没有返回模型', 'error');
      return;
    }
    openModelPicker(result.models);
    showToast(`已读取 ${result.models.length} 个模型，请选择后加入`);
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    dom.fetchModelsBtn.disabled = false;
    dom.fetchModelsBtn.textContent = original;
  }
}
async function handleSave(event) {
  event.preventDefault();
  const name = dom.providerName.value.trim();
  const baseUrl = dom.providerBaseUrl.value.trim();
  if (!name) {
    showToast('请填写供应商名称', 'error');
    dom.providerName.focus();
    return;
  }
  if (!baseUrl) {
    showToast('请填写 Base URL', 'error');
    dom.providerBaseUrl.focus();
    return;
  }

  const payload = {
    name,
    baseUrl,
    apiKey: dom.providerApiKey.value,
    enabled: dom.providerEnabled.checked,
    models: app.formModels
      .map((model) => normalizeModel(model))
      .filter((model) => model.name),
  };

  dom.saveProviderBtn.disabled = true;
  try {
    const provider = app.isNew
      ? await api('/api/providers', { method: 'POST', body: JSON.stringify(payload) })
      : await api(`/api/providers/${encodeURIComponent(app.currentId)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
    await refreshState(provider.id);
    showToast(`已保存「${provider.name}」`);
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    dom.saveProviderBtn.disabled = false;
  }
}

async function handleDelete() {
  const provider = currentProvider();
  if (!provider) return;
  if (!window.confirm(`确定删除「${provider.name}」？`)) return;

  dom.deleteProviderBtn.disabled = true;
  try {
    await api(`/api/providers/${encodeURIComponent(provider.id)}`, { method: 'DELETE' });
    app.currentId = null;
    app.isNew = false;
    await refreshState();
    showToast('供应商已删除');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    dom.deleteProviderBtn.disabled = false;
  }
}

function renderSessionRepairResult(result, errorMessage = '') {
  dom.sessionRepairResult.hidden = false;
  dom.sessionRepairResult.classList.toggle('is-error', Boolean(errorMessage));
  if (errorMessage) {
    dom.sessionRepairResult.textContent = errorMessage;
    return;
  }

  const lines = [];
  if (result.skipped) {
    lines.push(`未迁移旧会话：${result.reason || '未找到会话数据库'}`);
  } else if (result.repaired > 0) {
    lines.push(`已检查 ${result.totalThreads} 个会话，修复 ${result.repaired} 个。`);
  } else if (result.repairable > 0) {
    lines.push(`发现 ${result.repairable} 个待修复会话，但本次没有全部完成。`);
  } else {
    lines.push(`已检查 ${result.totalThreads} 个会话，没有需要修复的项目。`);
  }
  if (result.dbRepaired > 0) lines.push(`数据库会话：${result.dbRepaired} 个`);
  if (result.rolloutFilesRepaired > 0) lines.push(`会话 rollout：${result.rolloutFilesRepaired} 个文件`);
  if (result.rolloutFilesActive > 0) lines.push(`正在写入：${result.rolloutFilesActive} 个文件，请关闭 Codex 后再修复一次。`);
  if (result.rolloutFilesFailed > 0) lines.push(`失败：${result.rolloutFilesFailed} 个 rollout 文件`);
  const skipped = Number(result.skippedAmbiguous || 0) + Number(result.skippedUnsupported || 0);
  if (skipped > 0) lines.push(`跳过 ${skipped} 个无法唯一匹配的会话。`);
  if (result.backupPath) lines.push(`数据库备份：${result.backupPath}`);
  if (result.rolloutBackupDir) lines.push(`rollout 备份：${result.rolloutBackupDir}`);
  if (Array.isArray(result.samples) && result.samples.length) {
    const examples = result.samples.slice(0, 3).map((item) => item.model).join('、');
    lines.push(`跳过示例：${examples}`);
  }
  dom.sessionRepairResult.textContent = lines.join('\n');
}

async function handleRepairSessions() {
  if (!app.data?.aggregatedModels?.length) {
    showToast('请先添加可用模型', 'error');
    return;
  }

  const original = dom.repairSessionsBtn.textContent;
  dom.repairSessionsBtn.disabled = true;
  dom.repairSessionsBtn.textContent = '处理中…';
  try {
    const result = await api('/api/codex/sessions/repair', { method: 'POST', body: '{}' });
    renderSessionRepairResult(result);
    showToast(result.repaired > 0
      ? `已修复 ${result.repaired} 个旧会话`
      : '没有需要修复的旧会话');
  } catch (error) {
    renderSessionRepairResult(null, error.message);
    showToast(error.message, 'error');
  } finally {
    dom.repairSessionsBtn.textContent = original;
    renderConfig();
  }
}

async function handleApplyCodex() {
  if (!app.data?.aggregatedModels?.length) {
    showToast('至少添加一个模型后才能写入配置', 'error');
    return;
  }
  const original = dom.applyCodexBtn.textContent;
  dom.applyCodexBtn.disabled = true;
  dom.applyCodexBtn.textContent = '正在修复并写入…';
  try {
    const result = await api('/api/codex/apply', { method: 'POST', body: '{}' });
    await refreshState(app.currentId);
    if (result.sessionRepair) renderSessionRepairResult(result.sessionRepair);
    const repaired = result.sessionRepair?.repaired || 0;
    const status = repaired > 0 ? `已修复 ${repaired} 个旧会话，配置已写入` : '配置已写入';
    const attention = (result.sessionRepair?.rolloutFilesActive || result.sessionRepair?.rolloutFilesFailed)
      ? ' 部分会话文件仍在使用中，请先完全退出 Codex，再点一次写入修复。'
      : '';
    showToast(`${status}。请完全退出并重新打开 Codex。${attention}`, attention ? 'error' : 'success');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    dom.applyCodexBtn.textContent = original;
    renderStats();
  }
}

function handleModelInput(event) {
  const input = event.target.closest('[data-model-field]');
  if (!input) return;
  const row = input.closest('[data-model-index]');
  const index = Number(row?.dataset.modelIndex);
  const model = app.formModels[index];
  if (!model) return;

  if (input.dataset.modelField === 'name') {
    const previousName = model.name;
    model.name = input.value;
    model.displayName = input.value;
    if (previousName && previousName !== model.name) app.formTestResults.delete(previousName);
  } else if (input.dataset.modelField === 'contextWindow') {
    model.contextWindow = Math.max(1, Number(input.value) || DEFAULT_CONTEXT_WINDOW);
    app.formTestResults.delete(model.name);
  } else if (input.dataset.modelField === 'defaultReasoningLevel') {
    model.defaultReasoningLevel = input.value;
    app.formTestResults.delete(model.name);
  }
}

function handleModelChange(event) {
  const checkbox = event.target.closest('[data-reasoning-level]');
  if (!checkbox) {
    handleModelInput(event);
    return;
  }

  const row = checkbox.closest('[data-model-index]');
  const index = Number(row?.dataset.modelIndex);
  const model = app.formModels[index];
  if (!model) return;

  const checked = [...row.querySelectorAll('[data-reasoning-level]:checked')]
    .map((item) => item.dataset.reasoningLevel);
  model.reasoningLevels = REASONING_LEVELS
    .map((level) => level.value)
    .filter((level) => checked.includes(level));

  if (!model.reasoningLevels.length) {
    model.reasoningLevels = [checkbox.dataset.reasoningLevel];
    showToast('至少保留一个思考等级', 'error');
  }
  if (!model.reasoningLevels.includes(model.defaultReasoningLevel)) {
    model.defaultReasoningLevel = model.reasoningLevels.includes(DEFAULT_REASONING_LEVEL)
      ? DEFAULT_REASONING_LEVEL
      : model.reasoningLevels[0];
  }
  app.formTestResults.delete(model.name);
  renderModelConfigList();
}

function bindEvents() {
  dom.addProviderBtn.addEventListener('click', openNewProvider);
  dom.emptyAddBtn.addEventListener('click', openNewProvider);
  dom.providerList.addEventListener('click', (event) => {
    const card = event.target.closest('[data-provider-id]');
    if (card) selectProvider(card.dataset.providerId);
  });
  dom.providerForm.addEventListener('submit', handleSave);
  dom.addModelBtn.addEventListener('click', () => addModel());
  dom.modelConfigList.addEventListener('click', (event) => {
    if (event.target.closest('#inlineAddModelBtn')) {
      addModel();
      return;
    }
    const testButton = event.target.closest('[data-test-form-model]');
    if (testButton) {
      runFormModelTest(Number(testButton.dataset.testFormModel));
      return;
    }
    const remove = event.target.closest('[data-remove-model]');
    if (remove) {
      const index = Number(remove.dataset.removeModel);
      app.formTestResults.delete(app.formModels[index]?.name);
      app.formModels.splice(index, 1);
      renderModelConfigList();
    }
  });
  dom.modelConfigList.addEventListener('input', handleModelInput);
  dom.modelConfigList.addEventListener('change', handleModelChange);
  dom.fetchModelsBtn.addEventListener('click', handleFetchModels);
  dom.deleteProviderBtn.addEventListener('click', handleDelete);
  dom.applyCodexBtn.addEventListener('click', handleApplyCodex);
  dom.repairSessionsBtn.addEventListener('click', handleRepairSessions);
  dom.copyGatewayBtn.addEventListener('click', () => copyText(app.data?.gateway?.url));
  dom.copyConfigBtn.addEventListener('click', () => copyText(app.data?.codex?.snippet));
  dom.defaultModelSelect.addEventListener('change', () => saveDefaultModel(dom.defaultModelSelect.value));
  dom.modelList.addEventListener('click', (event) => {
    const testButton = event.target.closest('[data-test-saved-model]');
    if (testButton) {
      runSavedModelTest(testButton.dataset.testSavedModel);
      return;
    }
    const button = event.target.closest('[data-set-default]');
    if (button) saveDefaultModel(button.dataset.setDefault);
  });
  dom.modelPickerSearch.addEventListener('input', filterModelPicker);
  dom.modelPickerList.addEventListener('change', (event) => {
    const checkbox = event.target.closest('[data-fetched-model]');
    if (!checkbox || checkbox.disabled) return;
    if (checkbox.checked) app.selectedFetchedModels.add(checkbox.dataset.fetchedModel);
    else app.selectedFetchedModels.delete(checkbox.dataset.fetchedModel);
    const status = checkbox.closest('.model-picker-option')?.querySelector('.picker-status');
    if (status) status.textContent = checkbox.checked ? '已选择' : '选择';
    updateModelPickerSelection();
  });
  dom.confirmModelPickerBtn.addEventListener('click', addSelectedFetchedModels);
  dom.closeModelPickerBtn.addEventListener('click', closeModelPicker);
  dom.cancelModelPickerBtn.addEventListener('click', closeModelPicker);
  dom.modelPickerDialog.addEventListener('click', (event) => {
    if (event.target === dom.modelPickerDialog) closeModelPicker();
  });
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && !dom.providerForm.hidden) {
      event.preventDefault();
      dom.providerForm.requestSubmit();
    }
  });
}

async function init() {
  bindEvents();
  try {
    await refreshState();
  } catch (error) {
    setLive(false);
    showToast(`无法连接本地服务：${error.message}`, 'error');
  }
}

document.addEventListener('DOMContentLoaded', init);
