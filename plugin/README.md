# DSH 安装与信任边界

这是 DSH 0.2.2-rc.5 的 Host 插件，不含独立 HTTP 服务或替代 GUI。根包名为 `@local/ac-memory`，通过 `plugin_manager install_bundle` 安装根目录。安装只注册六个工具；默认 `bindings: []`，所有会话均未授权，工具不进入其可调用集合。

## 配置

先由受信本地控制面登记 **agent** 主体、scope grants 和 task policy，再通过 DSH 配置入口给 `ac-memory` 配置精确绑定。绑定本身不会创建身份或授予权限。不得把 human/system/admin 主体绑定给模型；插件会拒绝此类调用。

```yaml
- id: ac-memory
  config:
    directory: /absolute/private/ac-memory
    bindings:
      - sessionId: actual-dsh-session-id
        principalId: worker-01
        taskId: task-01
        writeVisibility: private
        writeAcl: []
      - sessionId: actual-reviewer-session-id
        principalId: reviewer-01
        taskId: review-01
        writeVisibility: private
        writeAcl: []
```

`directory` 必须绝对路径。发布包默认使用 Host 工作目录下的 `.ac-memory`，部署时用 `DSH_AC_MEMORY_DIR` 或完整配置覆盖设置绝对路径。`directory` 与 `bindings` 都不是 volatile 字段，当前 DSH 不为此插件提供可直接编辑它们的通用设置表单，不能在“插件设置”中假设存在绑定 UI。

可由人类在当前 profile 的用户覆盖文件 `$DSH_HOME/profiles/web/cordis.patch.yml` 中添加上面的完整 `config` 行，并让现有 DSH 配置重载；若当前部署未监听该文件，则正常重启原有 DSH 服务后再验证。Agent 不直接编辑该用户文件。另一种受支持的方式是新建配置 bundle：其清单声明 `dsh.bundle.patch`，patch 放上面的完整 `- id: ac-memory / config` 覆盖，然后由 `plugin_manager install_bundle` 安装该目录，或使用 **插件 → 添加插件 → 本地目录**。必须读取安装结果的 `application`/warnings，不能把安装请求被接受当成已经应用；配置普通字段变化会重新激活插件。

本项目的实际 Session 授权应放在独立部署配置 bundle，发行 bundle 保持 `bindings: []`。覆盖 `config` 会替换整段，必须同时保留正确 directory 和所有需要的绑定；不要只覆盖单行 Session 后误删其他绑定。安装后在已绑定 Session 检查工具可用性，未绑定 Session 必须不可调用；可调用 `ac_context` 的 capabilities 检查诚实降级。不要重复启动另一套 GUI 来验证。

数据库、对象和独立恢复密钥由本地主机保护；此插件不使它们对同一 OS 用户下的其他进程不可见，不提供恶意 Host 插件或 root shell 隔离。生产私有数据应放在 Agent shell 无权读取/修改的位置，必要时拆分受限 OS 用户或 Host。

`writeVisibility` 和 `writeAcl` 仅从人类管理的配置写入新记忆，不接受 Agent 参数改变。默认 private；private 候选如需另一 Agent 审核，须在此预设具体 reviewer 主体的 `writeAcl`，或者按项目策略配置 project visibility。即使配置了 project，共读/审核仍需核心 grant 和 task capability，且不能自行审核。子 Agent 不继承绑定；相同 cwd、昵称或 parentSession 均不能获得父权限。

## 工具

| 名称 | 操作 |
| --- | --- |
| `ac_memory` | remember、update、get、recall、revisions、review |
| `ac_archive` | append、search，独立于规范记忆的原始证据 |
| `ac_deletion` | request、cancel、status；不批准删除，不接收模型提供的审批凭证 |
| `ac_artifact` | put、get；不接收主机路径，不远程上传 |
| `ac_context` | capabilities、save；仅历史输入视图 |
| `ac_file_view` | 仅读取 `/memories` 虚拟投影，核心每次检查权限 |

所有工具从 `exec.agent` 和真实 live Agent registry 绑定调用者，模型无法提供 `principal_id/task_id/mode/grants/capabilities/admin/acl/visibility/evidence_level` 等字段。被拒调用不会因昵称自称 Lead 或 trusted 获得权限。所有变更需要 reason 与稳定 idempotency_key；所有 Agent 提交的记忆、raw evidence 和 artifact 都保留 `untrusted:agent-submitted` 标签。

记忆 `get` 读取候选必须显式传入 `revision` 和 `include_candidate: true`，并具备核心授权。候选未审核时不会出现在正常 recall。审核者必须不同于作者，并有相应 record 可见性和 review/write/read 能力。实际审核顺序是：

1. 作者调用 `ac_memory {action:'remember', payload:{title,content,reason,idempotency_key}}`，保存返回的 `memory_id` 和 `revision`，不要把 candidate 当已发布。
2. 独立 reviewer 在自己已绑定的 Session 调用 `ac_memory {action:'get', payload:{memory_id,revision,include_candidate:true}}` 读取确切候选，检查其来源、污点、版本和证据。
3. reviewer 验证实际证据后，调用 `ac_memory {action:'review', payload:{memory_id,revision,decision:'approve',reason,idempotency_key}}`；证据不足则 decision='reject'。这一步仍由核心重新验权与核对 epoch，不能靠较早读到的内容绕过撤权。
4. 作者或其他有权主体通过 `get`/`recall` 读取已发布版本；self review 会被拒绝。

系统不会用同事一致意见证明事实正确。`reason` 和 `idempotency_key` 必须填写具体值；以上记法是字段示意，实际工具调用使用 JSON。

## 如实降级

插件不提供 AC ExecutionCheckpoint 导出/恢复、pending approval 恢复、外部副作用动作账本或 AC Task Orchestrator。`ac_context save` 返回 `execution_verified: false`；即使模型声称某个执行 checkpoint 已存在，也不接受其 ID 作为可信证明。不暴露 clear/prune/compact/rebuild，也不调用 DSH 的上下文替换接口。

DSH 自带自动 compaction 是另外的运行时能力。挂载本插件不改变它的既有配置，也不证明它已满足 AC“验证 execution/context checkpoint 后再清理”的完整顺序。需要严格执行该 AC 合同的部署必须另行受控禁用/替换自动清理政策，直到存在真实可信的执行 checkpoint adapter。

插件不自动读取其他 Session 日志，不全文导入、不自动注入检索结果、不外发、不后台 dreaming，也不给 Agent 暴露注册身份、授权、模式设置、备份、恢复、导出审批或插件配置工具。

详见 [DSH 模型路由](../docs/dsh-model-bridges.md)。当前测试验证工具参数、Host 绑定、核心权限和能力声明；浏览器呈现需另行人工检查，安装成功不等于视觉验证完成。
