<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Provider Hub：把多个 OpenAI 兼容供应商聚合成一个本地 Codex 入口">
</p>

<p align="center">
  <strong>面向需要同时使用多家 OpenAI 兼容供应商的 Codex 用户。</strong><br>
  一个本地地址聚合模型、上下文窗口、思考等级和真实模型测试，不需要额外数据库。
</p>

<p align="center">
  <a href="https://github.com/HP-Patience/codex-provider-hub/stargazers"><img src="https://img.shields.io/github/stars/HP-Patience/codex-provider-hub?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="https://github.com/HP-Patience/codex-provider-hub/network/members"><img src="https://img.shields.io/github/forks/HP-Patience/codex-provider-hub?style=flat-square&logo=github" alt="GitHub forks"></a>
  <a href="https://github.com/HP-Patience/codex-provider-hub/issues"><img src="https://img.shields.io/github/issues/HP-Patience/codex-provider-hub?style=flat-square" alt="Open issues"></a>
  <a href="https://github.com/HP-Patience/codex-provider-hub/commits/main"><img src="https://img.shields.io/github/last-commit/HP-Patience/codex-provider-hub?style=flat-square" alt="Last commit"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/HP-Patience/codex-provider-hub?style=flat-square" alt="MIT license"></a>
  <a href="https://fastify.dev/"><img src="https://img.shields.io/badge/Fastify_5_%2B_Node_%E2%89%A5_22-0f766e?style=flat-square&logo=fastify&logoColor=white" alt="Fastify 5 and Node.js 22 or newer"></a>
</p>

## 它解决什么问题

当你有多个 Codex 供应商时，通常需要反复修改 `config.toml`、维护多份模型列表，并确认每个模型到底属于哪一家。Provider Hub 把这些工作集中到一个本地界面里：

- Codex 始终只连接 `http://127.0.0.1:8787/v1`
- 多家供应商的模型自动合并到一个选择列表
- 每个模型独立配置上下文窗口和思考等级
- 模型请求按 `ccs-供应商/模型` 自动路由到对应上游
- 写入 Codex 配置前自动备份原文件
- 不引入额外数据库，所有配置以明文文件保存在本机

<p align="center">
  <img src="./assets/readme/workflow.svg" width="100%" alt="Provider Hub 使用流程：添加供应商、读取模型、配置能力、测试模型、写入 Codex">
</p>

## 核心能力

| 能力 | 说明 |
| --- | --- |
| 多供应商聚合 | 每家供应商保留自己的 Base URL、API Key 和模型列表 |
| 模型级配置 | 每个模型可以设置上下文窗口、支持的思考等级和默认思考等级 |
| 默认模型选择 | 在界面中直接指定 Codex 启动时使用的模型 |
| 真实模型测试 | 调用上游 `/responses`，显示状态、耗时、思考等级和响应摘要 |
| 明文配置 | `data/providers.json` 保存完整配置，方便检查和迁移 |
| 一键写入 | 修改 `~/.codex/config.toml` 前自动生成时间戳备份 |
| 旧会话迁移 | 写入配置时自动同步 SQLite 会话和 rollout 元数据，将能唯一匹配的模型迁移到 `providerhub`，修改前自动备份 |

## 快速开始

要求 Node.js 22 或更高版本，后端使用 Fastify 5。

```powershell
git clone https://github.com/HP-Patience/codex-provider-hub.git
cd codex-provider-hub
npm install
npm run dev
```

开发模式会同时启动：

- Vite 前端与热重载：`http://127.0.0.1:5173`
- 本地网关：`http://127.0.0.1:8787/v1`

打开 `http://127.0.0.1:5173` 即可使用，修改 `src/` 下的文件会自动热更新。

开发启动器会先检查 `8787` 和 `5173`：

- 如果端口由本项目的旧实例占用，会安全结束后重新启动，方便加载后端修改。
- 如果端口无法确认归属或由其他项目占用，不会结束对方进程，而是自动改用后续空闲端口。
- 使用备用端口时，终端会打印实际的 UI 和网关地址；如果 Codex 需要连接备用网关，请在该实例的 UI 中重新写入 Codex 配置。

生产模式：

```powershell
npm start
```

它会先构建 `dist/`，再通过 `http://127.0.0.1:8787` 提供页面和网关。Windows 也可以双击 `启动 Provider Hub.bat` 启动开发模式。

## 使用流程

1. 添加供应商，填写名称、Base URL 和 API Key。
2. 点击“从上游拉取”读取 `/models`，或手动添加模型。
3. 为每个模型设置上下文窗口、可用思考等级和默认思考等级。
4. 点击“测试模型”，确认模型实际可用。
5. 在“模型选择”中指定 Codex 默认模型。
6. 点击“写入 Codex 配置”，Provider Hub 会先自动修复可迁移的旧会话。
7. 写入完成后，彻底退出并重新打开 Codex。
8. 如果仍有会话在运行时无法同步，关闭 Codex 后再点一次“扫描并修复”。

## Codex 配置

Provider Hub 会生成类似下面的配置：

```toml
model_provider = "providerhub"
model = "ccs-commandcode/deepseek/deepseek-v4.1-flash"
model_catalog_json = "E:\\path\\to\\data\\model-catalog.json"
model_reasoning_effort = "high"
model_auto_compact_token_limit = 700000

[model_providers.providerhub]
name = "Provider Hub"
base_url = "http://127.0.0.1:8787/v1"
wire_api = "responses"
requires_openai_auth = false
```

模型目录会把自动压缩阈值限制在最多 `700000` token。经常处理截图或大段工具输出时，这可以减少单个 Codex 会话持续膨胀。模型代理接口默认允许最大 `128 MiB` 请求体，管理接口仍保持 `32 MiB`；如需调整代理上限，可在启动前设置 `PROXY_BODY_LIMIT_BYTES`。

写回前会备份到：

```text
~/.codex/config.toml.providerhub-backup-<时间戳>
```

### 旧会话迁移

Codex 会为每个会话单独保存 `model_provider`。只修改全局配置不会迁移旧会话，因此旧聊天可能仍把请求发到原来的 `custom` 端点。

“写入 Codex 配置”会先读取 `state_*.sqlite`，再同步对应 rollout 中的 `session_meta`、`thread_settings_applied` 和 `turn_context`。也可以单独点击“扫描并修复”。只处理满足以下条件的会话：

- 数据库中的 `model_provider` 是 `custom`，或数据库已是 `providerhub` 但 rollout 元数据仍是 `custom`
- 模型 ID 与 Provider Hub 聚合模型精确匹配，或裸模型名在当前列表中唯一匹配
- 修复后统一把数据库和 rollout 的 provider 改为 `providerhub`，必要时同时改写为 `ccs-供应商/模型`

未知模型、匹配到多个供应商的模型和官方 `openai` 会话不会被修改。数据库与 rollout 修改前会分别生成备份：

```text
~/.codex/state_*.sqlite.providerhub-backup-<时间戳>.sqlite
~/.codex/providerhub-rollout-backups/<时间戳>/
```

## 模型路由

供应商 key 是 `acme-cloud`、上游模型是 `gpt-5.2` 时，Codex 看到的模型 ID 是：

```text
ccs-acme-cloud/gpt-5.2
```

请求进入本地网关后，会依次完成：

```text
解析供应商 → 找到对应 Base URL 和 API Key → 还原模型名 → 转发到上游
```

未知或已停用的供应商不会静默回落到其他供应商。

## 模型测试

界面中有两个测试入口：

- 供应商模型配置行：测试当前表单中的配置
- 模型选择列表：测试已保存的聚合模型

测试会真实请求一次上游模型，可能产生调用费用。结果包含：

- 成功或失败
- HTTP 状态
- 响应耗时
- 使用的默认思考等级
- 返回文本摘要

## 数据与安全

```text
data/providers.json        明文供应商配置与 API Key（不提交到 Git）
data/model-catalog.json    Codex 模型目录
index.html                 Vite 页面入口
src/app.js                 前端逻辑
src/styles.css             前端样式
lib/core.js                路由、模型目录和 TOML 生成
lib/store.js               明文 JSON 持久化
lib/codex-sessions.js      Codex 旧会话扫描、备份与 provider 迁移
server.js                  Fastify HTTP API 与转发网关
vite.config.mjs            Vite 开发代理与构建配置
scripts/dev.js             同时启动 Vite 和本地网关
dist/                      生产构建产物
```

- 服务默认只监听 `127.0.0.1`
- API Key 明文保存在本机
- `data/providers.json` 和生成的模型目录已被 `.gitignore` 排除
- 不要直接分享包含密钥的项目目录
- 如果需要局域网访问，请自行增加鉴权与 HTTPS

## 兼容范围

当前版本面向支持 OpenAI Responses API 的上游：

- `POST /v1/responses`
- `POST /v1/responses/compact`
- `POST /v1/chat/completions`
- `GET /v1/models`
- `POST /api/test-model`

Codex 使用 `wire_api = "responses"`，因此上游必须支持 Responses API。只支持 Chat Completions、但不支持 Responses API 的供应商不会自动转换协议。

选择思考等级时，请只勾选上游实际支持的档位；部分供应商会拒绝未知的 reasoning effort。

## 开发

```powershell
npm run dev
```

Vite 在 `5173` 端口提供页面和热重载，并把 `/api`、`/v1` 请求代理到 `8787` 的本地网关。

```powershell
npm test
npm run test:coverage
npm run check
```

测试覆盖供应商 CRUD、明文持久化、模型目录、默认模型、配置写入、SQLite 与 rollout 旧会话迁移、自动备份、工作流路由、代理鉴权、错误处理和 SSE 流式转发。测试策略、风险分级和覆盖率门槛见 [docs/TESTING.md](./docs/TESTING.md)。

## License

[MIT](./LICENSE)

