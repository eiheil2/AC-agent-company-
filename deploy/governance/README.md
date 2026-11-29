# AC 共享治理 addon

此本地链接包提供独立工具 `ac_governance`。它不会替换已安装 base 的入口，不增加 HTTP 服务，不自行安装或配置权限。

## 安装形态与配置

本包仅支持在完整项目源码树中的本地目录链接安装，入口使用 `../../src/governance.mjs` 和 `../../plugin/`。单独打包或复制该目录会缺少这些依赖，不支持作为独立 npm tarball 发布。由人类/受信控制面使用 DSH 插件安装工具安装本目录，或通过 **插件 → 添加插件 → 本地目录**；实际安装后检查 `application` 与 warnings。

发布配置从 `DSH_AC_MEMORY_DIR` 读取目录，缺省使用 Host 工作目录下的 `.ac-memory`。`bindings: []` 表示默认无授权会话。实际部署使用单独配置 bundle 覆盖完整配置：

```yaml
- id: ac-memory-governance
  config:
    directory: /absolute/path/to/ac-memory
    bindings:
      - sessionId: actual-runtime-session-id
        principalId: existing-agent-principal
        taskId: existing-task-id
        writeVisibility: private
        writeAcl: []
```

Config 与 base 相同；这里保留 writeVisibility/writeAcl 便于一致配置，但治理工具不直接创建任意记忆，受批共享的受众由治理核心精确固定。身份、scope grants 与任务策略必须事先由人类控制面登记；绑定不创建权限。普通配置非 volatile，不存在自动生成的绑定编辑表单；使用受支持配置 bundle 或人类管理的 profile override，并确认原 DSH 服务已应用。子 Agent 不继承父绑定。

## 工具边界

`ac_governance` 只接受 `action` 与 `payload`，每个动作有严格字段白名单：

| action | payload |
| --- | --- |
| propose | memory_id、expected_revision、expected_hash（SHA-256）、target_task_id、title、summary、content、keywords、reason、idempotency_key |
| status | proposal_id |
| publish | proposal_id、proposal_hash、reason、idempotency_key |
| get | memory_id、revision、include_candidate、valid_at、recorded_at |
| recall | query、limit（最多50）、valid_at、recorded_at、memory_type |
| review | memory_id、revision、decision、reason、idempotency_key |
| export_dry_run | project_id、memory_ids、artifact_ids、archive_entry_ids、include_history、reason |

Agent 不能指定 actor/principal/mode/grants/ACL、批准或撤销共享、传 enhanced_auth 或审批凭证、导入、恢复、设置工具权限。export_dry_run 强制 dry_run=true，拒绝模型提供 dry_run/approval_id；只有控制面的独立精确批准才能进入其他导出路径，本工具不支持实际导出。

跨范围共享顺序：

1. 原任务 Agent 读取准确源版本与哈希，提交最小公开字段；target_task_id 可以从模型输入选择，但核心要求它已经由人类为同一 principal 预配置，且两端当前权限满足要求。
2. 独立人类控制面读取提案，使用普通源读取、两端 declassify、目标 share/write 与受信增强认证断言批准精确哈希；BG 不可替代批准。批准不通过本工具。
3. 原 Agent publish 引用准确 proposal/hash，核心重验版本、授权纪元、恢复代次与 TTL，仅创建新根候选。
4. 独立 target reviewer 用自己已绑定的会话 get 指定 revision + include_candidate=true，检查获批片段，再 review approve/reject。不得自行审核；审核不提升 verified 或清除污点。
5. 后续通过本工具 get/recall 读取 release-aware 记忆。原来源变化或授权纪元漂移可能保守隐藏共享内容；重新授权不自动复活。显式撤销只走人类控制面。

## 与 base 的区别及限制

base 的 `ac_memory` 使用旧 OperationalStore，不理解 `source_kind=release`，因此可能拒绝读取新增共享记录。这是失败闭合的兼容边界，不要为了读取共享内容把来源伪装成普通 external 或移除来源。对共享记录及其派生使用本 addon 的 get/recall/review；普通 base 工具保持原行为。

工具从精确 live Agent/Session 绑定非管理员 Agent principal，复用核心当前 ACL/模式/来源检查。所有返回内容均为不可信数据。它不提供 OS/root 隔离、完整 AC 任务控制面、执行检查点或自动上下文清理，不自动外发。当前 root shell 或受信 Host 插件仍可绕过应用 ACL。

本包未自行安装；源码与测试通过不代表真实浏览器的图标/文案/交互已验证。
