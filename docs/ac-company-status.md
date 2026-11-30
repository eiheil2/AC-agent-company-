# AC 控制面开发与项目内试用

规范以 AC v1.1 为准。下列状态更新于 2026-11-30。

## 已接入

- `TaskRecord` 保存任务状态。SQLite 同一写事务内保存状态变更、Attempt、fence 与任务事件。调度再次检查依赖、Gate 与当前资格。
- `TeamPreset` 独立版本化。每次带预设的租约在同一事务钉住预设版本、角色与本地路由，形成 `AgentInstanceRecord`。历史实例可审计。运行态输入要求当前租约且剔除 UI 字段。
- 外部动作账本先持久化意图、审批和派发票据，再由宿主调用外部系统。未决、未知、部分执行或执行后未处理的动作阻止新 Attempt。测试强杀了独立进程，验证崩溃后票据与稳定幂等键。
- 工作区保存独立 SQLite 逻辑视图、不可变补丁与基线，合并使用队列、当前 fence 和项目头比较。验证与验收使用单独的签名身份与引用。
- 技能包保留文件哈希、私有范围、精确依赖、第三方隔离与污点。发布需要可信测试和独立审查，风险与污点可触发额外审批。技能解析复核当前发布与绑定，返回惰性数据。

- 持久权限以项目成员和精确动作授权为基础，工作调用还绑定 Attempt 与 fence。证据清单绑定任务、版本和动作结果，读回校验哈希。
- 只读控制台可以读任务、Attempt、Gate、事件水位及未决动作统计。用量账本支持未知成本和预算阈值。工作区与控制面加密快照已经有独立测试。
- 类型化委派、回传与消息按授权引用传递。运行时档案维护渠道版本、校准、漂移和 Attempt 配置；OpenCode 适配器依赖可信无工具传输。

入口通过同一 SQLite 连接组织控制面模块。现有记忆库由原记忆插件管理。项目试用使用私有本地数据库，插件安装在独立 DSH profile 中验证。[控制面入口](../src/ac-company.mjs)

## 项目内首次试用

从项目根目录运行 `node docs/ac-project-pilot.mjs`。此入口只跑本项目记忆插件回归，使用新建的本地临时数据库与证据文件。运行者和报告校验者是流程内不同主体，独立人员审查还需要额外环境。

已观察到 `ac-memory-regression` 完成，15 项本地测试通过。脚本核对 TAP 计数和退出状态，使用精确授权和持久证据清单验收。状态可由只读 CLI 查询。任务事件依次为 `task_created`、`readiness_changed`、`attempt_leased`、`attempt_started`、`review_requested` 和 `gate_decided`。[试用入口](ac-project-pilot.mjs)

```sh
node company-cli.mjs status --directory /absolute/path/from/pilot --project agent-company --as project-controller --task ac-memory-regression
node docs/ac-workspace-pilot.mjs --isolated
```

实文件试用以本项目验收文档为基线，在 Linux 私有工作目录收集改动。`--isolated` 启用 Bubblewrap，使用只读检出目录、独立网络命名空间和受限临时目录执行固定校验命令。独立验证者核对候选内容，维护者合并，合并后验收关联到同一补丁和提交。生产部署负责 CPU、内存和进程数配额。

本地控制台可用 `node company-cli.mjs web` 启动，参数 `--directory`、`--project` 和 `--as` 与状态查询相同。由本机安全环境提供高熵 `AC_COMPANY_CONSOLE_PASSWORD`，登录用户名为 `ac`。监听地址显示在终端，访问范围为同一台机器的 `127.0.0.1`。控制台默认只读。本机管理员启用 `--manage` 后可按授权请求暂停、取消任务或处理动作审批，提交时填写原因并校验当前修订号。

模型现场抽检使用相同的短审查目的。OpenCode 的 `opencode/deepseek-v4.1-flash-free`、`agentrouter/gpt-6.2-astra`、`agentrouter/gpt-6.2-sol`、`xingchi/gpt-6.1-sol` 各有成功响应。AGY 也成功完成一次只读审查。`agentrouter/gpt-6.2-sol` 后续透过 AC 动作账本完成一次独立文本试用，保存派发与回执，报告费用为 0。官方免费路由随后的隔离调用触及供应商额度，上游提供了重试时间。[模型试用](ac-runtime-pilot.mjs)

[模型恢复试用](ac-runtime-recovery-pilot.mjs) 使用独立临时控制库。OpenCode 返回文本后，宿主将回执和证据同时提交至 SQLite，随后试用终止 Worker 进程。新进程先确认未知动作阻止交接，再核验回执、接手原任务并执行验收。账本应只显示一次模型派发。运行前将 `AC_PROJECT_OPENCODE_BIN` 指向已配置的 OpenCode v2.3.2，并使用已授权的模型路由。

```sh
AC_PROJECT_OPENCODE_BIN=/absolute/path/to/opencode node docs/ac-runtime-recovery-pilot.mjs agentrouter/gpt-6.2-sol
```

回执覆盖适配器已收到并保存的响应。回执落盘前中断仍需供应商查询或人工核证。

配置了记忆库、`measureContext` 和支持 `sendContext` 的文本适配器后，宿主可提交由真实执行检查点校验过的上下文。宿主使用 `makeRuntimeMemoryMessage` 将已授权的正文装入明确标为不可信的用户级消息，并把精确版本和消息哈希绑定到请求。适配器须接收同一冻结请求，不得将记忆内容提升为系统指令、增添工具或更改路由。

派发前再次核对当前租约、两套权限、检查点引用和实际消息哈希。启用这一入口还需配置 `verifyContextReference` 和 `verifyContextObservation`，使控制台在读回时按当前权限过滤。`prepared` 与派发票据同事务保存；`handed_to_transport` 表示适配器已接收请求，不表示供应商确认。后者须有独立供应商证据。文本 CLI 试用尚不支持此结构化传输入口。

双库回归还覆盖派发提交失败时 `prepared` 观测与派发票据在控制库内一并回滚、测量期间撤销 AC 授权或将记忆策略改为 `no_memory` 后拒绝发送、删除来源后的历史引用过滤，以及已发送但交付观测保存失败时保留未知动作、禁止盲重试。记忆库复验与控制库提交不宣称为跨库原子事务。

### 控制台实际引用明细

任务页提供按观测序号分页的引用明细，列出 invocation、Attempt、阶段、当前可见的记忆 ID/版本及内容和消息哈希，不返回正文、提示词或证据文件。每页最多 50 条观测；`context_after` 与事件分页位置互相独立。交给传输层仍不等于供应商确认。

明细除 `console.readTask` 外，还要求 `console.readContextUsage` 和 `context_usage.read`。受信宿主的 `verifyContextReference` 在每次读回时核对来源；撤权或删除后不再返回相关引用，历史阶段不被改写。新建本地管理员获得控制台明细权限，已有项目须显式授予。未配置来源核证器的独立 CLI 不能据历史记录重新公开引用，只能显示阶段及空的可见引用列表。

### 本机动作审批

`web --manage` 的任务页列出有效且未消费的审批，保留数据库重开前的原审批编号、目标、参数哈希、策略版本和有效期。每页最多 50 条；`approval_after` 按原审批记录定位，前一页批准或撤销后仍可继续翻页。页面不返回模型提示词或参数正文。

查看需要当前人类管理员资格、项目成员身份、`tasks.read`、`console.readTask`、`console.readApprovals` 和 `actions.listPendingApprovals`。批准或撤销还需相应 `actions.approve` / `actions.revokeApproval` 授权。新建本地控制库会授予管理员这些管理权限，已有库须显式配置。提交同时验证本机来源、表单令牌、任务修订、原审批状态、参数哈希、策略版本和有效期，并在账本写事务内复验权限。维护、受限和应急模式拒绝此管理入口。

批准只保存审查决定，运行时再次校验当前租约、权限和审批后才能派发；成功派发只消费一次。高风险动作保留增强认证要求，本机表单只提供有权限的撤销操作，核准须由已配置认证器的受信管理入口完成。HTTP 与 SQLite 联测使用可核验的模拟模型传输，真实供应商待审批导出与恢复能力仍按适配器单独验收。

## 备份接手与分支发布

2026-11-30 起，项目在本机完整归档的已核验解压副本内继续开发。原目录和未完成草稿保留；恢复数据库不自动绑定生产 DSH。完整归档、校验回执及本地数据不提交至 Git。

GitHub 发布改为独立功能分支。仅提交已审查并通过回归的明确路径，显式推送该分支并核对远端提交号；不直接提交、推送或合并至 `main`。此前提到直接同步 `main` 的说明不再适用。

## 本地管理入口

在已有父目录下创建新的项目控制库。下面三个命令使用受信任的本地操作系统账户。选择当前机器的实际目录。

```sh
node company-cli.mjs init --directory /absolute/ac-control --project agent-company --as operator --worker local-worker --reason '初始化 AC 项目'
node company-cli.mjs create-task --directory /absolute/ac-control --project agent-company --as operator --task regression --worker local-worker --objective '运行回归' --acceptance '测试全部通过'
node company-cli.mjs status --directory /absolute/ac-control --project agent-company --as operator --task regression
```

任务调度和取消接受精确修订号。`mode` 查看全局运行模式，设置模式时提供当前模式修订号和原因。进入维护、受限或应急模式会更新执行代次并保留对账记录。使用 `node company-cli.mjs --help` 查看参数。插件通过宿主绑定使用独立的记忆权限。此 CLI 使用项目控制库。

管理员可用 `backup` 写出加密快照，用 `restore-inspect` 在新目录验证快照并查看恢复水位。备份目录需要本机用户持有的私有目录。将 32 字节备份密钥保存在独立文件中，另行保存到批准的位置。恢复库由隔离标记和 SQLite 写入围栏共同保护。

删除影响预览记录当前记忆版本和作用范围。确认时重新核对状态，预览漂移时需要重新计算。销毁和卸载由本机管理员发起，按资产类别明确确认。处理凭证绑定库存、停派证明及增强认证，剩余资产保留待对账状态。实际宿主处理由配置的执行器提供。

## DSH 任务记忆入口

独立 DSH profile 可通过 [任务记忆配置示例](../deploy/examples/company-memory.patch.yml) 启用 `ac_task_memory`。宿主先准备项目控制库、独立记忆库与执行尝试，将当前 Session 和 Attempt 的身份字段填入 `bindings`。任务内每次调用同时检查 AC 的执行租约、项目授权和记忆策略。该入口的默认绑定为空。

## 交付状态

本地控制面已经用于本项目的记忆回归、实文件沙盒校验、独立验收和实际模型委派。项目可以从 GitHub 克隆后使用 Node.js 26 执行 `npm ci`、`npm run check` 和 `npm test`。HTTPS 网关通过本机账户登录、设备签名和撤权验证。

联合备份要求宿主进入维护模式并确认控制面和记忆库都已停止写入。恢复副本供隔离检查，记忆覆盖截至独立可信的日志检查点。配额门禁记录经过核证的供应商状态，在冷却和重置确认完成前拦截对应路由。供应商额度查询与核证由部署的适配器提供。

P0、P1、P2 的发布验收仍在推进。待验证的现场环境包括真实运行时的内部检查点、不同机器上的备份恢复、供应商删除回执、管理员增强认证和真实移动设备。逐项跟踪见 [E01–E27 验收进度](ac-acceptance.md)。
