# AC Agent Company · DSH 记忆系统

按照《多 Agent 记忆系统设计稿 v4.3》实现的本地记忆系统，使用 Node.js 内置 SQLite，提供核心 API、本地管理 CLI 和 DeepSeek Harness 插件。OpenCode 与 AGY 的配置及验收方法见 [DSH 模型路由](docs/dsh-model-bridges.md)。

## AC 控制面试用

使用 Node.js 26 及以上版本，在仓库根目录执行以下命令。试用会创建独立的本地 SQLite 数据库，运行本项目的记忆插件回归，并记录任务、执行尝试、证据和验收。

```sh
npm ci
npm test
node docs/ac-project-pilot.mjs
```

试用输出包含数据库目录路径，随后可用 `node company-cli.mjs status` 查询。控制面能力、验收场景和恢复限制见[控制面进度](docs/ac-company-status.md)。

## 目录

| 目录 | 内容 |
| --- | --- |
| `src/` | SQLite 主库、迁移、检索、来源闭包、写入协调、上下文与治理 |
| `plugin/` | DSH 记忆工具和 Session 授权 |
| `deploy/` | 治理插件与部署配置示例 |
| `opencode-link/` | OpenCode 模型适配和临时记忆 MCP |
| `agy-permission-report-fix/` | 基于 MIT 许可的 AGY Link 本地适配，保留随包提供的构建产物与许可证 |
| `test/`、`docs/` | 后端回归和使用说明 |

## DSH 安装与配置

可安装插件目录是项目根目录。详细工具和配置步骤见 [插件使用说明](plugin/README.md)。插件提供 `ac_memory`、`ac_archive`、`ac_deletion`、`ac_artifact`、`ac_context` 和 `ac_file_view` 六个工具，默认 `bindings: []`，未绑定会话不会出现这些工具。

在受信任的部署配置中填写实际的 Session ID、主体与任务。可从 [会话绑定示例](deploy/examples/session-bindings.patch.yml) 开始。directory/bindings 是普通 Host 配置，没有自动生成的“插件设置”表单；请使用受信配置包或在用户 profile 中添加完整配置 override，并由 DSH 正常重载。Session ID 可由已认证会话执行 `printf '%s\n' "$DSH_SESSION_ID"` 获取，不能用 Agent 昵称代替。配置包绑定不会创建主体、grant 或任务策略，新会话也不会自动继承。

## 新增治理与迁移模块

本地 CLI 现在使用 `GovernedStore`，支持[受控跨范围共享](docs/governance.md)和[保真导出、隔离导入与继承式恢复](docs/portability.md)。默认导出包含有历史授权的已发布版本链、ACL/污点与获授权的最小删除说明；附件和原始历史须显式选择并分别验权。导入只进入隔离表，不自动发布。

共享必须经过精确字段/目标/源版本批准，再生成新根候选并独立审查。`approveShare` 和 `revokeShare` 是人类本地控制面操作，Agent 工具不提供审批、增强认证或授权参数。共享内容保留来源污点，原私有对象的权限不变，来源变更/撤销会阻断后续读取。

基础六工具继续使用稳定版存储；新的共享记录使用单独治理工具读写，避免在未验证更新时替换已安装入口。治理扩展的安装和接口见 [治理插件说明](deploy/governance/README.md)。尚未配置目标任务和独立人类资格时，跨范围共享会明确拒绝。

## 运行条件

- Node.js 26 或更新版本，构建需含 SQLite FTS5。
- DSH 插件适配安装版本 `0.2.2-rc.5`；其他版本需重跑契约测试。
- 无向量数据库、外部记忆服务、模型调用或对外监听端口。

```bash
node --test test/*.test.mjs
node cli.mjs bootstrap --project demo --directory /absolute/path/to/memory
node cli.mjs status --directory /absolute/path/to/memory
```

当前环境的 Node 路径可用 `$DSH_NODE_EXECUTABLE`。所有 CLI 示例中的路径请换为自己的绝对路径。CLI 是受信操作系统账户的管理入口，不能向模型开放任意 control 操作。

## 写入、独立审查与检索

`bootstrap` 创建作者 `alice`、审查者 `bob` 与本地管理身份。演示项目共享写入必须显式指定 `visibility: project`；默认记忆是 private。两位 Agent 分别绑定 `demo-alice`、`demo-bob` 任务，原始历史搜索默认未授权。

```bash
node cli.mjs call remember --principal alice --task demo-alice \
  --directory /absolute/path/to/memory \
  --json '{"title":"缓存决策","content":"订单缓存有效期为五分钟。","visibility":"project","idempotency_key":"decision-1","reason":"记录已讨论的候选决策"}'
```

写入返回 `memory_id`、`revision` 和 `candidate_committed`。候选不会出现在正常检索中；作者不能批准自己的候选。将精确 ID/版本交给审查者；审查者先读取候选并检查来源，再批准或拒绝。private 候选须由受信配置预先给审查代理 ACL；当前示例使用已授权的 project 范围。

```bash
node cli.mjs call get --principal bob --task demo-bob \
  --directory /absolute/path/to/memory \
  --json '{"memory_id":"替换为返回ID","revision":1,"include_candidate":true}'
node cli.mjs call review --principal bob --task demo-bob \
  --directory /absolute/path/to/memory \
  --json '{"memory_id":"替换为返回ID","revision":1,"decision":"approve","idempotency_key":"review-1","reason":"独立核对来源后批准"}'
node cli.mjs call recall --principal bob --task demo-bob \
  --directory /absolute/path/to/memory --json '{"query":"缓存"}'
```

更新必须带 `expected_revision` 和新幂等键；更新仍先创建候选，独立批准后才移动版本头。`verified` 不能通过普通写入自报。

## 权限与来源

主体由宿主绑定 `{principal_id, task_id}`；模型工具没有创建身份、改模式、授予权限或自选主体的参数。服务端逐次检查主体资格、任务能力、读写范围、记录 ACL、记忆模式及来源权限。

- `normal`：按显式范围操作。
- `read_only`：可读，拒绝规范写入与删除申请。
- `no_memory`：记忆、产物、投影及原始历史查询均拒绝。
- `isolated`：只允许当前任务私有范围，禁止共享。

管理员身份不自动读取 private 正文。原始 Transcript 搜索还需要独立 `archive_read_scopes` 与 `archive` 动作授权；可读会议摘要不表示可读所有原始会话。

所有正文作为 `content_is_untrusted_data: true` 返回。来源使用精确 ID、版本和哈希；派生读取重新检查上游权限。来源的污点默认继承，摘要和另一 Agent 的复述不能清除污点。文件虚拟投影只读，不自动执行脚本或附件。

## 附件、上下文与运行时能力

附件采用权限域内内容寻址，使用 AES-256-GCM 保存，提供哈希校验、配额与行范围读取；附件未自动执行，也不声称通过恶意软件扫描。

上下文检查点与执行检查点分开。核心提供确定性完整工具组掩码，必须先有持久检查点、可回取附件以及可信执行检查点验证器。未决、结果未知或 pin 的组不可掩码。DSH 适配目前不能导出 AC 合同要求的执行检查点，因此插件只保存上下文历史视图，拒绝以此声称已实现 DSH 的安全执行恢复或自动清理。不会自动调用模型生成摘要。

## 删除、备份与恢复

删除申请提交即写 Tombstone、移除 FTS 并隐藏派生记录；返回分项状态，不把隐藏称为物理销毁。最终清除受审批、备份验证、保留期和其他引用约束。

备份使用 SQLite 一致快照，数据库和附件构成哈希清单，备份使用 AES-256-GCM 加密，清单使用 HMAC-SHA256 验证。密钥位于数据目录旁的 `.recovery-key` 文件，权限 0600，**不在备份包里**。请将恢复密钥另行保存在受控位置；没有它无法解密附件和备份。当前规范数据库本身使用明文 SQLite，须依赖受限文件权限及磁盘加密保护静态数据。

```bash
node cli.mjs control backup --principal local-admin --task control \
  --directory /absolute/path/to/memory --json '{"reason":"本地一致备份"}'
node cli.mjs control verifyRestore --principal local-admin --task control \
  --directory /absolute/path/to/memory \
  --json '{"backup_path":"/absolute/path/to/backup","target_directory":"/absolute/new/restore-directory"}'
```

恢复先校验签名和哈希，再在新目录重放当前存活的安全日志与墓碑，撤销旧授权凭证、对账 Outbox、重建索引并检查删除反例。缺少连续日志时失败闭合。恢复验证目录保留 `RESTORE_ISOLATED` 标记，不自动替换生产库、不重放工具副作用、不自动外发。当前仅提供同一可信实例存活日志参与的本地恢复演练；完全丢失原机后，必须另有完整且可信的增量日志和密钥，不得仅凭旧快照承诺防复活恢复。

项目导出先 dry-run，生成精确清单和哈希，再由本地管理入口签发短时批准；默认排除原始历史和附件。已下载副本无法通过源删除收回。没有配置或执行远端上传。

## DSH 与 AC 的边界

参见 [上下文发送检查](docs/v4.3-context-dispatch.md)。DSH 可以复用模型路由、工具执行、子 Agent、会话持久化、Goal 和轻量团队任务板。团队任务板没有 AC 的完整 Gate、Attempt、租约、独立验收或副作用账本，不能替代完整 AC 控制面。本项目不另建第二套可写任务状态，也不从记忆反写 DSH 任务完成状态。

DSH 工具使用精确 Session 绑定，默认未绑定拒绝；子 Agent 不自动继承父级数据权限。身份、grant 和任务策略由本地控制面配置，插件 binding 仅映射，不自动授予能力。安装后通过受信配置包或 profile override 为每个需要使用记忆的会话配置绑定，详见前述安装步骤。

宿主进程和本地控制面是受信边界。让 Agent 同时持有 root shell、数据库目录和恢复密钥访问权，会使应用层 ACL 无法抵御该 Agent 直接改数据库。生产多用户部署应使用独立 OS 身份/容器保护服务、数据与密钥。本系统不宣称在当前 root/full-access 开发会话中提供恶意宿主隔离。

## 验收

测试通过真实 SQLite 和落盘对象检查版本竞争、幂等、ACL、四种模式、来源伪造、污染继承、FTS 回滚、独立审查、附件密文、原子工具组、删除与旧备份恢复等。

`npm run bench` 运行中文、代码、日志和多 Agent 的小规模可重复 API 基线，打印 Recall@20、延迟和显式成本字段；不调用模型，不将其称为真实模型端到端任务效果或供应商账单测量。P2 向量/图/Temporal、远程备份与完整 AC orchestrator 另行评测和实现。
