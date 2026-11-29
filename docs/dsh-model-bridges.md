# DSH 模型路由与记忆工具

记忆插件按当前 DSH Session 绑定主体和任务。普通 DSH 模型、OpenCode 与 AGY 都可以使用同一套授权、来源校验和候选审核。为新会话配置绑定与任务策略后，工具只在该会话和本步工具策略允许时出现。

| 模型路由 | 使用条件 |
| --- | --- |
| DSH 原生 | 当前 Session 已绑定，插件和相应工具已启用 |
| OpenCode | `standalone` 与 `enableMemoryTools` 开启；CLI 支持注册临时 MCP 服务 |
| AGY | `mcpBridge` 开启；`mcpToolAllowlist` 包含要使用的记忆工具；AGY 能读取当前账户的 MCP 注册表 |

两套桥接可调用 `ac_memory`、`ac_archive`、`ac_artifact`、`ac_deletion`、`ac_context`、`ac_file_view`。模型写入记忆时生成候选，发布仍需独立审核。工具凭证只在本次模型运行期间有效。模型提交的 Session ID、主体或 ACL 字段不能改变调用授权。

在已绑定的 Web 会话中切换模型后，可以用 `ac_context` 的 `capabilities` 操作进行只读验证。返回字段 `checkpoint_send_eligible` 为 `false`；DSH 保存的历史视图只能用于恢复时重新组装。恢复后实际发送使用后端的 Host 校验入口，并要求可信执行检查点。详见 [上下文发送检查](v4.3-context-dispatch.md)。

## 本地回归

```sh
DSH_TEST_OPENCODE_BIN=.local/opencode/bin/opencode \
DSH_TEST_AGY_BIN=.local/bin/agy \
DSH_TEST_AGY_OFFLINE=1 \
node --test test/*.test.mjs opencode-link/test/*.test.mjs agy-permission-report-fix/test/memory-bridge.test.mjs
```

替换为对应的 CLI 路径。AGY 离线握手测试需要 Linux 的 `unshare --net`，用于隔离模型网络请求；AGY 注册表测试和工具管线测试可独立运行。测试包含 DSH 端到端 SQLite 写入、授权拒绝、调用结果状态、真实 CLI 工具发现与检查点发送前置校验。
