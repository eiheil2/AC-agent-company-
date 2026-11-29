# AC 控制面开发与项目内试用

规范以 AC v1.1 为准。下列状态更新于 2026-11-29。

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
```

模型现场抽检使用相同的短审查目的。OpenCode 的 `opencode/deepseek-v4.1-flash-free`、`agentrouter/gpt-6.2-astra`、`agentrouter/gpt-6.2-sol`、`xingchi/gpt-6.1-sol` 各有一次成功响应，CLI 事件中该次费用为 0。账户剩余额度仍未知。AGY 也成功完成一次只读审查。

## 交付状态

当前是 P0 开发里程碑。E03、E04、E06–E09、E14–E15、E18 的部分核心断言已有真实 SQLite 集成或独立进程故障测试。其余端到端场景按规范逐项验收。

当前缺口包括持续运行的受限宿主、账号与项目权限集成、控制面与记忆存储的统一恢复语义、运行时恢复证据与上下文的交叉验证、真实工作进程隔离、控制台、P1/P2 功能与设备现场验证。已有供应商路由能够返回文本。恢复、配额或工具控制能力仍需分别证明。
