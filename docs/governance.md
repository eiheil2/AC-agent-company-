# 受控跨范围共享

本模块在 `GovernedStore` 中实现显式的字段解密发布。它继承保真导出/隔离导入 `PortableStore` 和规范记忆主库；普通来源仍执行完整受众交集，共享是另一个受审批的新根流程，不修改原始私有记忆的 ACL。

## 流程与权限

1. 主体在原任务中调用 `proposeShare`，固定原记忆 ID、published revision/hash、拟公开的 title/summary/content/keywords，以及由人类预配置的同主体目标任务。模型不能创建目标任务或扩大 write_scope。
2. 人类控制面通过 `getShareProposal` 阅读精确差异；`approveShare` 需要 human admin、受信增强认证断言、源普通读取与记录 ACL、两端 `declassify` 动作资格、目标 `share/write` 和任务范围。管理员与 break-glass 都不是隐含解密发布权限；带 break-glass 的 actor 不能批准。
3. 批准绑定全部字段、目标 visibility/ACL、来源版本/hash、两侧任务版本、当前授权纪元和恢复世代；有效期最多十五分钟，重复批准不会延长原到期时间。
4. `publishShare` 只能提交获批提案 ID/hash，不能替换正文或受众。当前主体、批准者与两端权限会再次复验，再创建新的目标候选和只含获批字段的 release snapshot。
5. 目标候选还需独立 Agent 审查发布。普通审批不升级 evidence_level；taint 完整继承。

目标读者看到的是获批字段和 release 引用，不会得到原 private ID、source scope、原始正文或未经批准的时间字段。内部 provenance 仍保存于受信主库，用于逐次检查原来源版本、有效期、全部递归依赖与 Artifact 密文认证。原来源自身 ACL 保持不变。

## 撤销、来源变化与恢复

- 来源删除、改版、撤权或授权纪元变化会阻止新读取，并使依赖的共享、候选和索引失效。
- 当前实现对全局 ACL 纪元采取保守策略：即使不相关授权变化，也使旧 release stale。撤销或重新授予权限都不会自动使其复活，须重新提案审批。
- `revokeShare` 是独立正常人类控制面操作，需要当前窄范围资格，且不依赖原来源仍可读；因此来源删除后仍能撤销。撤销写安全日志并传播到派生及 FTS。
- 恢复使用动态存储类重放扩展安全事件；恢复世代变化使未消费的提案/批准失效，禁止从旧备份复活发布许可。恢复仍保持隔离，不自动执行外部副作用。
- 批准 TTL 限制新候选创建；已经创建的不可变获批快照可在 TTL 后独立审查，但来源和权限仍必须有效。

## 本地控制面示例

CLI 使用 `GovernedStore`。新增方法有 `proposeShare`、`getShareProposal`、`publishShare`；人工管理方法 `approveShare`、`revokeShare` 只在 `control` 命令中提供。不要把 `control` 的 JSON 或增强认证参数委托给模型。当前增强认证为受信调用者断言，未接入 MFA 服务。

```js
const proposal = store.proposeShare(sourceActor, {
  memory_id, expected_revision: 1, expected_hash,
  target_task_id: 'preconfigured-destination-task',
  title: '获批字段标题', content: '仅包含拟公开的字段',
  keywords: ['公开字段'],
  reason: '跨范围发布提案', idempotency_key: 'share-proposal-1'
});

store.approveShare(humanControlActor, {
  proposal_id: proposal.proposal_id,
  proposal_hash: proposal.proposal_hash,
  payload_hash: proposal.payload_hash,
  enhanced_auth: true,
  reason: '独立核对源、字段和受众后批准', idempotency_key: 'share-approve-1'
});

const candidate = store.publishShare(sourceActor, {
  proposal_id: proposal.proposal_id, proposal_hash: proposal.proposal_hash,
  reason: '创建精确获批的新根候选', idempotency_key: 'share-publish-1'
});
// 再由有目标范围审核资格的独立主体执行 review。
```

## 安全边界

这是本地可信宿主原型；同 root shell 仍可绕过数据库接口，需独立 OS 账户/容器保护服务和密钥。字段审批不是自动脱敏保证；需要人类审查语义，检测器不替代授权。模型生成提案不会被自动批准。组织范围支持明确授权，但目前仅项目导出 API，不声称任意组织全量导出。
