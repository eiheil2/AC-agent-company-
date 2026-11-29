# 受控导出、隔离导入与继承式恢复

`PortableStore` 继承 `OperationalStore`，只增加声明式数据可迁移能力，不监听端口、不上传远端、不自动执行或发布导入内容。治理模块可继续继承 `PortableStore`。

## 导出 API

```js
const args = {
  project_id: 'p',
  include_history: true, // 默认 true；每个历史版本需要 history 资格
  // memory_ids: ['memory_...'], // 可选：默认有界选择项目记录
  artifact_ids: [],             // 附件必须显式选择
  archive_entry_ids: [],        // 原始历史必须显式选择且独立 archive 授权
};
const dryRun = store.exportProject(actor, args);
const approval = store.approveExport(trustedHumanAdmin, {
  actor_id: actor.principal_id,
  task_id: actor.task_id,
  plan_hash: dryRun.plan_hash,
  reason: '批准本次精确范围导出',
});
const bundle = store.exportProject(actor, {
  ...args, dry_run: false, approval_id: approval.approval_id,
});
```

批准机制沿用短时、单次、精确 `plan_hash` 绑定。计划包含 task 配置版本、当前 ACL epoch、明确选择、所有记录元数据、版本负载 hash、附件与原始事件 hash。计划后权限、版本或选择变化会使旧批准失效。所有内容读取及批准消费在同一短事务完成，审计可靠持久化后才返回包。

### 包格式 v2

返回 `manifest`、`records`、`revisions`、`tombstones`、`artifacts`、`transcripts`。清单含格式版本、ID/版本/hash、ACL/taint 元数据、来源引用、未包含类别、批准、操作者、生成时间、包负载 hash 与外发限制。

- 每个已发布 revision 使用 `get(actor,{memory_id,revision})` 回验；不会用 SQL 批量绕过历史授权。默认包含完整已发布链，不含 candidate/stale/aborted。
- `include_history:false` 明确只导出当前头，并在清单标记历史未包含。不能把此模式称为完整历史备份。
- 删除正文永不导出。待删除/清除/销毁记录仅可导出当前项目 export 及原记录 ACL 仍允许的最小墓碑（ID、世代、时间、范围、状态）；不导出删除理由或正文。
- 没有权限的记录不会泄露 ID 或遗漏数量。显式选择未授权对象则拒绝，不静默扩大范围。
- 附件要求明确 `artifact_ids`，每个经过 `getArtifact` 解密/验权，以 base64 输出；原始事件要求明确 `archive_entry_ids` 和独立原始历史权限。
- 来源引用精确保留，但未显式选择的来源字节不自动随包导出。清单明确这一限制。
- 包不含密钥、生产配置、其他项目、派生投影字节；内存包**未额外加密**。调用方负责传输/持久化加密；当前模块没有远端上传或目标路径功能，不能把内存包宣称为已加密远程导出。
- 默认最多 1000 记录、5000 已发布 revisions、100 个附件、1000 原始事件；包默认上限 16 MiB，可由宿主 `maxPortableBytes` 调整。
- 已下载副本不承诺能被后续删除或撤权收回。

## 隔离导入

```js
const staged = store.stageImport(actor, {
  package: parsedBundle, // 或 JSON 字符串
  idempotency_key: 'import-once',
  reason: '隔离审查外来包',
});
const inspection = store.inspectImport(actor, {
  import_id: staged.import_id,
  include_payload: true,
});
```

`stageImport` 只写 `import_staging` 和规范审计/幂等账本，不写 memory_record、revision、FTS、Artifact 或 ACL 表。状态固定 `quarantined`，发布能力明确 `unsupported`。相同主体、相同幂等键但不同请求拒绝。

包内作者、owner、ACL、可见性、verified、升级者、版本头、supersedes、脚本、配置均为不可信声明，**不会应用**。包只能是有限深度、有限大小的纯 JSON 数据，不接受函数、循环对象、无限值或自定义对象。脚本字符串仅隔离保存，从不执行。

检查需要当前 read scope、所属主体和同一任务；知道 import ID、拥有同项目 grant、管理员身份都不自动允许读取他人的隔离包。返回正文前记录审计并验证隔离 hash。包内正文统一 `content_is_untrusted_data:true`。

当前不支持直接从隔离区“批准整个包进入生产”；未来提升必须重新绑定本地主体/任务/来源、重建候选并逐条审查，不能信任包内权限。

## 动态继承式恢复

`verifyRestore` 使用 `new this.constructor(...)`，使治理子类的 `applySecurity` 能处理扩展安全事件（例如 release 撤销）。保持原恢复硬门：

1. 仅受信 human admin；认证 HMAC manifest、AES-256-GCM 数据、每个文件大小/hash、固定安全文件名。
2. 当前 live security_log 在备份 watermark 之后连续；缺口立即拒绝。
3. 新目录先写 `RESTORE_ISOLATED`，禁止直接生产打开；数据库和对象以独占创建、fsync 持久化。
4. 校验快照内部 watermark 与已认证清单一致，然后重放全部增量安全事件。
5. 撤销旧 action approvals、break-glass、export approvals；Outbox 只置为 reconcile。
6. 重建 FTS，验证当前活跃墓碑的删除世代、主记录隐藏和索引不复活；核对 principals/grants/task policies 与 live 当前权威一致。
7. 保留隔离标记，成功只表示恢复验证通过，不自动连接 DSH、不开放外部动作。

恢复构造透传执行检查点验证器、恢复密钥路径和对象/包配额。若子类需要其他必需构造参数，应自行覆盖构造配置或进一步覆写恢复，不应隐式依赖 Agent 输入。

## 验证

运行 `node --test test/portability.test.mjs`。覆盖历史逐版本回验、精确批准与漂移、删除元数据权限、附件/原始事件分权、隔离不入索引、恶意声明不生效，以及子类安全事件恢复。
