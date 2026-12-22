# @paratranz/mcp

[English](./README.en.md) | 简体中文

ParaTranz 的 MCP（Model Context Protocol）服务器，通过 stdio 运行，让支持 MCP 的 AI 客户端直接查询和编辑 ParaTranz 项目。

## 环境要求

- Node.js >= 20
- ParaTranz API Token：在个人资料页的「设置」选项卡获取

## 配置

| 环境变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `PARATRANZ_TOKEN` | 是 | - | ParaTranz API Token |
| `PARATRANZ_API_BASE` | 否 | `https://paratranz.cn/api` | API 地址（本地开发可指向 `http://localhost:3002/api`） |
| `PARATRANZ_TIMEOUT_MS` | 否 | `60000` | 单次请求超时（毫秒） |
| `PARATRANZ_ALLOW_WRITE` | 否 | 关 | `1`/`true` 才允许写操作 |
| `PARATRANZ_SESSION_PATH` | 否 | 无 | sid 会话缓存文件；多进程共用同一路径可减少并发刷新 |
| `PARATRANZ_MIN_INTERVAL_MS` | 否 | `200` | 请求最小间隔（毫秒），全部请求串行 |

## 客户端配置示例

Claude Desktop（`claude_desktop_config.json`）：

```json
{
  "mcpServers": {
    "paratranz": {
      "command": "npx",
      "args": ["-y", "@paratranz/mcp"],
      "env": {
        "PARATRANZ_TOKEN": "你的 Token"
      }
    }
  }
}
```

Cursor / 其他 MCP 客户端同理：以 stdio 方式启动 `paratranz-mcp`，并注入 `PARATRANZ_TOKEN`。

## 本地开发

```bash
# 安装依赖
yarn

# 直接运行（需要 Token）
PARATRANZ_TOKEN=xxx yarn start

# 单元测试
yarn test
```

## 当前工具

### 只读

项目与文件：

- `list_projects`：项目列表（game/uid/stage/source/target/filter 等筛选）
- `get_project`：项目详情
- `list_files` / `get_file`：文件列表与信息
- `get_file_strings`：某文件的全部词条（结果可能较大）
- `get_file_content`：归档的原文内容，可按版本或词条定位
- `list_file_revisions`：文件上传/导入/删除历史
- `list_file_labels`：文件标签
- `list_jobs` / `get_job`：导出任务列表与轮询
- `get_latest_artifact` / `get_artifact_link`：最近导出产物与签名下载链接

词条与翻译：

- `list_strings`：词条列表（文件/任务/状态/编辑人/翻译人/审核人/标签/字数/字段操作符筛选）
- `get_string`：词条详情（含历史与评论）
- `list_history`：项目历史（词条/术语/导入/评论，时间参数为 begin/end）
- `get_suggestions`：翻译记忆建议（服务端串行队列，避免并发）
- `get_string_terms`：词条命中的项目术语；`list_strings` / `get_string` 可选 `terms: true` 附带命中的术语（紧凑 id/term/translation，默认关；列表只拉一次术语表本地匹配，单条走术语端点）
- `get_mt_suggestion`：机器翻译建议（凭据按调用传入）
- `project_overview`：一次拿项目名/语言、各 stage 词条数、任务列表、术语/文件/通知数；先汇报任务用它
- `qa_check`：只读 QA 巡检（占位符/数字/换行不一致、同原文、长度比、术语译法未采用、stage 与译文矛盾），只回候选、分页紧凑，需人工确认
- `get_string_context`：同文件前后邻居词条（紧凑原文/译文/stage/fp），翻译前看上下文
- `list_strings` / `get_string` / `qa_check` / `get_string_context` 每条带 `fp` 指纹；`update_string` / `batch_update_strings` 可带 `expect`（fp）/ `expectStage` / `expectTranslation` 乐观锁，词条已被改动则整批拒绝不写入

术语：

- `list_terms` / `get_term` / `list_term_history` / `find_unused_terms`（分页拉全部术语与词条原文、本地按变体与大小写敏感标记匹配，报未命中术语及扫描计数）

任务：

- `list_tasks` / `get_task`
- `get_task_artifact` / `get_task_artifact_link`

协作：

- `list_members` / `list_announcements` / `get_announcement`
- `list_issues` / `get_issue`

### 写入

- 文件：`operate_file`（目录重命名 renameFolder / 文件合并 mergeFiles）
- 词条：`update_string`、`batch_update_strings`（单次最多 1000 条；多条更新优先走 batch；删除不暴露）
- 翻译导入：`import_file_translation`（items JSON 模式或本地文件 multipart）
- 术语：`create_term`、`update_term`（均支持 `variants` 变体）、`delete_term`（仅创建者/管理员，支持 `dryRun` 预演）、`import_terms`（JSON/CSV，可选 overwrite）
- 任务：`create_task`、`update_task`、`operate_task`、`update_task_strings`、`trigger_task_export`
- 项目导出：`trigger_project_export`
- 讨论：`create_issue`、`reply_issue`

写操作按项目角色校验：文件/翻译导入/任务/标签写需管理员，词条写入需翻译者以上，术语创建需成员，术语删除仅创建者/管理员。词条删除与站内专用接口（加入口令、测试题库）不会暴露。

## 发布

发布使用 Trusted Publishing（OIDC），由 tag 触发（`.github/workflows/publish.yml`）：

1. 在 npmjs.com 为 `@paratranz/mcp` 配置 Trusted Publisher：GitHub 仓库 `paratranz/mcp`、
   workflow `publish.yml`、Environment 留空
2. 更新 `package.json` 版本号并提交
3. 推送标签：`git tag v0.1.0 && git push origin v0.1.0`

工作流会校验标签与包版本一致、运行测试，然后通过 OIDC 以 `--provenance` 发布，
无需配置长期 token。也可在 Actions → Publish → Run workflow 手动触发。

> 首次发布：若 npm 暂不允许为未发布的包预配置 Trusted Publisher，
> 先用 `npm login`（带 2FA）手动执行一次 `npm publish --access public --registry=https://registry.npmjs.org`，
> 再补上 Trusted Publisher 配置。

## 说明

- 工具权限与 Token 所属用户一致；写接口按项目角色校验（如文件写操作需管理员）
- 翻译建议接口开销较高，客户端需串行调用

## License

[MIT](./LICENSE)

## Fork 增强（icey9527）

- 写操作自动用 Token 换 sid 会话署名（只带 Cookie，不带 Authorization），编辑记录会署名，不再是匿名导入。
- 新增工具：`list_comments` / `add_comment` / `delete_comment`（词条评论读写，`type=text`；官方 OpenAPI 未公开评论接口，术语评论无已证实的类型值，不要臆测 `type=term`）、`list_notifications`（站内通知）、`delete_term`（删除术语，支持 `dryRun`）。
- `update_string` 改走集合路径（单条路径回 200 但不生效）；`batch_update_strings` 自动按 100 条分块。
- 写安全门：默认不允许写，设置环境变量 `PARATRANZ_ALLOW_WRITE=1` 才开启；写工具支持 `dryRun` 预演。
- 可选 `PARATRANZ_SESSION_PATH`：sid 会话缓存文件路径。多个 MCP 进程（如子代理并发）务必共用同一路径：401 时会先重读别人刷新落盘的 sid 再决定是否自己刷新，会话文件原子写入；即便如此也尽量避免多进程同时写。
- 全部请求经全局串行队列（默认最小间隔 200ms，`PARATRANZ_MIN_INTERVAL_MS` 可调）；429 按 Retry-After 重试一次（上限 30 秒）。
