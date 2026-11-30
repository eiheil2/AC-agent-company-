import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const labels = Object.freeze({
  draft: '草稿', ready: '就绪', blocked: '阻塞', leased: '已分配', running: '运行中',
  waiting_review: '待验收', waiting_approval: '待审批', pausing: '停止中', paused: '已暂停', resuming: '恢复中',
  completed: '已完成', failed: '失败', cancelled: '已取消', unknown: '未知',
  pending: '等待回执', partial: '部分完成', postexecution_failed: '执行后失败', approved: '通过',
  rejected: '拒绝', revoked: '撤销', start: '启动', finish: '完成', acceptance: '验收',
  observed: '已读取', unavailable: '不可用', ended: '已结束', expired: '已过期', unexpired: '有效',
  artifact: '产物', context: '上下文', normal: '正常', read_only: '只读', no_memory: '无记忆', isolated: '隔离',
  retrieved: '检索返回', prepared: '准备注入', handed_to_transport: '交给传输层', provider_confirmed: '供应商确认',
});
const label = value => Object.hasOwn(labels, value) ? labels[value] : value ?? '—';

const esc = value => String(value ?? '—').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const formatTime = value => Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : '—';
const status = value => `<span class="state" data-state="${esc(value)}">${esc(label(value))}</span>`;
const fields = entries => `<dl>${entries.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('')}</dl>`;
const nav = ({ taskId, after, cursor, contextAfter, afterApprovalId } = {}) => {
  const query = new URLSearchParams();
  if (taskId) query.set('task', taskId);
  if (after != null) query.set('after', String(after));
  if (cursor) query.set('cursor', cursor);
  if (contextAfter != null) query.set('context_after', String(contextAfter));
  if (afterApprovalId) query.set('approval_after', afterApprovalId);
  return esc(query.size ? `/?${query}` : '/');
};

const css = `
:root {
  color-scheme: dark;
  --bg: #081518;
  --panel: #102227;
  --line: #264751;
  --ink: #e2f1f2;
  --muted: #afc9ce;
  --focus: #7ce6d5;
  --alert: #f2bb71;
  --ok: #9fe7a9;
  --danger: #ffb1a2;
  font-family: Inter, "Noto Sans SC", system-ui, sans-serif;
}
.manage-form { display: flex; align-items: end; flex-wrap: wrap; gap: .65rem 1rem; margin-bottom: .75rem; }
.manage-form label { display: grid; gap: .35rem; flex: 1 1 16rem; }
.manage-form input, .manage-form button {
  font: inherit; padding: .45rem .7rem; border-radius: 5px; border: 1px solid var(--line);
  background: var(--bg); color: var(--ink);
}
.manage-form button { cursor: pointer; color: var(--focus); }
.manage-form button[value=cancel] { color: var(--danger); }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font-size: 15px; line-height: 1.55; }
header, main { width: min(1100px, calc(100% - 32px)); margin: auto; }
header {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  align-items: center;
  border-bottom: 1px solid var(--line);
  padding: 1rem 0;
}
header p { margin: 0; color: var(--muted); }
main { padding: 2.5rem 0 3rem; }
h1 { font-size: clamp(1.6rem, 5vw, 2.2rem); margin: 0; }
h2 { font-size: 1.125rem; margin: 0 0 1rem; }
p { margin-top: .5rem; }
.muted { color: var(--muted); }
a { color: var(--focus); text-underline-offset: .2em; }
a:focus-visible { outline: 2px solid var(--focus); outline-offset: 4px; }
.brand { font-weight: 700; letter-spacing: .09em; text-decoration: none; }
.row { display: flex; gap: 1rem; align-items: baseline; flex-wrap: wrap; margin-bottom: 1rem; }
.panel {
  border: 1px solid var(--line);
  background: var(--panel);
  border-radius: 10px;
  padding: 1.15rem;
  margin-top: 1rem;
  min-width: 0;
}
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(255px, 100%), 1fr)); gap: 1rem; }
.state {
  display: inline-flex;
  border: 1px solid currentcolor;
  border-radius: 4px;
  padding: .05rem .5rem;
  font-size: .86rem;
  color: var(--muted);
}
.state[data-state=completed], .state[data-state=approved], .state[data-state=ready] { color: var(--ok); }
.state[data-state=running] { color: var(--focus); }
.state[data-state=blocked], .state[data-state=unknown], .state[data-state=failed] { color: var(--alert); }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: .7rem .75rem; text-align: left; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; font-size: .86rem; }
td a, dd { overflow-wrap: anywhere; }
.reference { overflow-wrap: anywhere; }
.reference code { font-size: .83rem; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .45rem .85rem; margin: 0; }
dt { color: var(--muted); }
dd { margin: 0; }
footer { margin-top: 1.25rem; color: var(--muted); }
@media (max-width: 500px) {
  main { padding-top: 1.5rem; }
  th, td { padding: .55rem .5rem; }
}
`;

function shell(title, projectId, body) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · AC 控制台</title><style>${css}</style><header><a class="brand" href="/" aria-label="AC 任务概览">AC · AGENT COMPANY</a><p>${esc(projectId)}</p></header><main>${body}</main></html>`;
}

function renderList(view) {
  const { tasks, freshness, page_counts: counts } = view;
  const rows = tasks.map(item => `<tr><td><a href="${nav({ taskId: item.task_id })}">${esc(item.task_id)}</a></td><td>${status(item.state)}</td><td>${esc(item.assignee_agent_id)}</td><td>${esc(item.event_watermark)}</td></tr>`).join('');
  return shell('项目概览', view.project_id, `<h1>项目任务</h1><p class="muted">本页 ${esc(counts.tasks)} 项 · ${esc(formatTime(freshness.generated_at))}</p><section class="panel">${rows ? `<div class="scroll"><table><thead><tr><th>任务</th><th>状态</th><th>负责人</th><th>事件水位</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>本页没有可见任务。</p>'}</section>${view.next_cursor ? `<footer><a href="${nav({ cursor: view.next_cursor })}">下一页</a></footer>` : ''}`);
}

const taskActions = Object.freeze({ pause: '请求暂停', cancel: '取消任务' });
const availableActions = task => [
  ...(task.state === 'running' ? ['pause'] : []),
  ...(!['completed', 'failed', 'cancelled'].includes(task.state) ? ['cancel'] : []),
];

function renderManagement(view, actions, token) {
  if (!actions.length) return '';
  const { task } = view;
  const buttons = actions.map(action => `<button type="submit" name="action" value="${esc(action)}">${esc(taskActions[action])}</button>`).join('');
  return `<section class="panel"><h2>任务操作</h2><form method="post" action="/task-control" class="manage-form">
    <input type="hidden" name="task" value="${esc(task.task_id)}">
    <input type="hidden" name="revision" value="${esc(task.revision)}">
    <input type="hidden" name="token" value="${esc(token)}">
    <label>操作原因<input name="reason" maxlength="120" required></label>${buttons}
    </form><p class="muted">暂停需等待运行时确认。取消后仍需处理未决外部动作。</p></section>`;
}

const approvalActions = Object.freeze({ approve: '批准此动作', revoke: '撤销此审批' });

function renderApprovals(view, page, token, positions) {
  if (!page) return '';
  if (page.status === 'unavailable') return '<section class="panel"><h2>动作审批</h2><p class="muted">审批明细未获授权或当前不可用。</p></section>';
  const entries = page.entries.map(entry => {
    const buttons = entry.allowedActions.map(action => `<button type="submit" name="action" value="${esc(action)}">${esc(approvalActions[action])}</button>`).join('');
    return `<article class="panel" data-approval="${esc(entry.approvalId)}"><h3>${esc(entry.logicalAction)}</h3>${fields([
      ['审批编号', entry.approvalId], ['目标', entry.targetScope], ['参数 SHA-256', entry.normalizedArgsHash],
      ['策略版本', entry.policyEpoch], ['有效期 UTC', formatTime(entry.expiresAt)],
      ['状态', entry.state === 'pending' ? '待审批' : '已批准待消费'],
    ])}${entry.stepUpRequired ? '<p class="muted">批准此动作需要增强认证，请使用已配置认证器的管理入口。</p>' : ''}${buttons ? `<form method="post" action="/action-approval" class="manage-form">
      <input type="hidden" name="task" value="${esc(view.task.task_id)}">
      <input type="hidden" name="revision" value="${esc(view.task.revision)}">
      <input type="hidden" name="approval" value="${esc(entry.approvalId)}">
      <input type="hidden" name="args_hash" value="${esc(entry.normalizedArgsHash)}">
      <input type="hidden" name="policy_epoch" value="${esc(entry.policyEpoch)}">
      <input type="hidden" name="expires_at" value="${esc(entry.expiresAt)}">
      <input type="hidden" name="token" value="${esc(token)}">
      <label>审批原因<input name="reason" maxlength="120" required></label>${buttons}</form>` : ''}</article>`;
  }).join('');
  const next = page.nextAfterApprovalId ? `<p><a href="${nav({ taskId: view.task.task_id,
    after: positions.afterEventSeq, contextAfter: positions.afterContextSeq,
    afterApprovalId: page.nextAfterApprovalId })}">下一页动作审批</a></p>` : '';
  return `<section class="panel"><h2>动作审批</h2><p class="muted">核对目标、参数哈希和有效期后再批准。批准仅保存决定，执行仍须通过当前权限和租约检查。</p>${entries || '<p>没有有效且未消费的审批。</p>'}${next}</section>`;
}

function renderReferences(view, positions) {
  const page = view.memory_reference_page;
  if (page?.status !== 'observed') {
    return '<section class="panel"><h2>实际记忆引用明细</h2><p class="muted">明细未获授权或观测来源不可用。</p></section>';
  }
  const rows = page.entries.map(entry => {
    const references = entry.references.length ? entry.references.map(ref => `<div class="reference"><code>${esc(ref.memoryId)} @ ${esc(ref.revision)}</code><br><small>内容 SHA-256：${esc(ref.contentHash)}</small>${ref.messageId ? `<br><small>消息：${esc(ref.messageId)} · ${esc(ref.messageHash)}</small>` : ''}</div>`).join('')
      : '<span class="muted">没有当前可见引用（可能为空或已不可读）。</span>';
    return `<tr><td>${esc(entry.seq)}</td><td class="reference">${esc(entry.invocation_id)}<br><small>Attempt：${esc(entry.attempt_id)}</small></td><td>${esc(label(entry.phase))}</td><td>${references}</td><td>${esc(formatTime(entry.at))}</td></tr>`;
  }).join('');
  const next = page.next_after_seq == null ? '' : `<p><a href="${nav({ taskId: view.task.task_id,
    after: positions.afterEventSeq, contextAfter: page.next_after_seq, afterApprovalId: positions.afterApprovalId })}">下一页引用观测</a></p>`;
  return `<section class="panel"><h2>实际记忆引用明细</h2><p class="muted">引用按当前权限重新核对；只展示编号、版本与哈希，不展示正文。交给传输层不等于供应商确认。</p>${rows ? `<div class="scroll"><table><thead><tr><th>观测</th><th>Invocation / Attempt</th><th>阶段</th><th>当前可见引用</th><th>时间 UTC</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">此页没有引用观测。</p>'}${next}</section>`;
}

function renderDetail(view, management = '', positions = {}) {
  const { task, attempt, execution_checkpoint: cp, pending_actions: actions, events, gates, freshness } = view;
  const pending = actions.counts ? Object.entries(actions.counts).map(([state, count]) => [label(state), count]) : [['外部动作', label(actions.status)]];
  if (actions.approvals) pending.push(['待审批', actions.approvals.pending], ['已批准待消费', actions.approvals.approved_unconsumed]);
  const usage = view.actual_memory_usage;
  const cost = view.cost;
  const costs = [['任务树成本', cost.status === 'recorded' ? '已记录' : label(cost.status)]];
  for (const [unit, micros] of Object.entries(cost.known_micros_by_currency ?? {})) {
    const amount = BigInt(micros);
    costs.push([`${unit} 已知小计`, `${amount / 1_000_000n}.${(amount % 1_000_000n).toString().padStart(6, '0')}`]);
  }
  if (cost.unknown_records) costs.push(['金额未知的记录', cost.unknown_records]);
  const memory = usage.invocation_counts ? [['检索', usage.invocation_counts.retrieved], ['准备注入', usage.invocation_counts.prepared],
    ['交给传输层', usage.invocation_counts.handed_to_transport], ['供应商确认', usage.invocation_counts.provider_confirmed]] : [['实际记忆引用', label(usage.status)]];
  const rows = events.entries.map(item => `<tr><td>${esc(item.seq)}</td><td>${esc(item.type)}</td><td>${esc(item.task_revision)}</td><td>${esc(formatTime(item.at))}</td></tr>`).join('');
  const body = `<p><a href="/">返回任务列表</a></p><div class="row"><h1>${esc(task.task_id)}</h1>${status(task.state)}</div>
    <p class="muted">观测于 ${esc(formatTime(freshness.generated_at))} · 事件水位 ${esc(freshness.event_watermark)}</p>
    ${management}
    <div class="grid">
    <section class="panel"><h2>调度</h2>${fields([['负责人', task.assignee_agent_id], ['记忆模式', label(task.memory_mode)], ['调度器', view.dispatcher_stopped ? '已停止' : '开放'], ['任务修订', task.revision], ['配置版本', task.config_version]])}</section>
    <section class="panel"><h2>执行尝试</h2>${attempt ? fields([['运行时', attempt.runtime_id], ['适配器', attempt.adapter_version], ['Fence', attempt.fence], ['租约', label(attempt.lease_time_status)]]) : '<p class="muted">尚未分配</p>'}</section>
    <section class="panel"><h2>执行检查点</h2>${cp ? fields([['编号', cp.checkpoint_id], ['事件水位', cp.event_watermark], ['当前复验', label(cp.current_verification)]]) : '<p class="muted">没有记录</p>'}</section>
    <section class="panel"><h2>外部动作</h2>${fields(pending)}</section>
    <section class="panel"><h2>验收门禁</h2>${gates.length ? fields(gates.map(gate => [label(gate.gate), label(gate.decision)])) : '<p class="muted">没有记录</p>'}</section>
    <section class="panel"><h2>资源观测</h2>${fields([...costs, ...memory])}</section>
    </div>${renderReferences(view, positions)}<section class="panel"><h2>事件</h2><div class="scroll"><table><thead><tr><th>序号</th><th>类型</th><th>修订</th><th>时间 UTC</th></tr></thead><tbody>${rows}</tbody></table></div></section>
    ${events.next_after_seq != null ? `<footer><a href="${nav({ taskId: task.task_id, after: events.next_after_seq, contextAfter: positions.afterContextSeq, afterApprovalId: positions.afterApprovalId })}">更早页面之后的事件</a></footer>` : ''}`;
  return shell(task.task_id, task.project_id, body);
}

function invalidForm() {
  return Object.assign(new Error('Invalid task form'), { code: 'INVALID' });
}

async function readForm(req, fields) {
  const type = req.headers['content-type']?.split(';', 1)[0];
  const length = Number(req.headers['content-length']);
  if (type !== 'application/x-www-form-urlencoded' || !Number.isSafeInteger(length) || length < 1 || length > 2048 || req.headers['transfer-encoding']) {
    throw invalidForm();
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > length) throw invalidForm();
    chunks.push(chunk);
  }
  if (total !== length) throw invalidForm();
  const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  if ([...params.keys()].length !== fields.length || fields.some(field => params.getAll(field).length !== 1)) throw invalidForm();
  return params;
}

async function readTaskForm(req) {
  const params = await readForm(req, ['action', 'task', 'revision', 'token', 'reason']);
  const taskId = params.get('task');
  const action = params.get('action');
  const reason = params.get('reason');
  const revision = params.get('revision');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(taskId) || !Object.hasOwn(taskActions, action) ||
      !/^\d{1,15}$/.test(revision) || Number(revision) < 1 || !reason.trim() ||
      Buffer.byteLength(reason) > 480 || /[\x00-\x1f\x7f]/.test(reason)) throw invalidForm();
  return { action, taskId, expectedRevision: Number(revision), token: params.get('token'), reason };
}

async function readApprovalForm(req) {
  const params = await readForm(req, ['action', 'task', 'revision', 'approval', 'args_hash', 'policy_epoch', 'expires_at', 'token', 'reason']);
  const number = (field, minimum) => {
    const value = params.get(field);
    if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) throw invalidForm();
    return Number(value);
  };
  const action = params.get('action');
  const taskId = params.get('task');
  const approvalId = params.get('approval');
  const normalizedArgsHash = params.get('args_hash');
  const reason = params.get('reason');
  if (!Object.hasOwn(approvalActions, action) || ![taskId, approvalId].every(value => /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) ||
      !/^[a-f0-9]{64}$/.test(normalizedArgsHash) || !reason.trim() || !reason.isWellFormed() ||
      Buffer.byteLength(reason) > 480 || /[\x00-\x1f\x7f]/.test(reason)) throw invalidForm();
  return { action, taskId, approvalId, normalizedArgsHash, expectedRevision: number('revision', 1),
    policyEpoch: number('policy_epoch', 0), expiresAt: number('expires_at', 1), token: params.get('token'), reason };
}

/** The caller binds an authenticated, dedicated local console principal and controls listen(). */
export function createLocalConsoleServer({ view, actor, projectId, password, management, approvals }) {
  if (!view || typeof view.getTaskDetail !== 'function' || typeof view.listTasks !== 'function' || !actor ||
      typeof projectId !== 'string' || typeof password !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(password) ||
      (management && (typeof management.can !== 'function' || typeof management.execute !== 'function')) ||
      (approvals && (!management || typeof approvals.list !== 'function' || typeof approvals.decide !== 'function'))) {
    throw new TypeError('A console projection, actor, project and high-entropy password are required');
  }
  const expected = Buffer.from(`Basic ${Buffer.from(`ac:${password}`).toString('base64')}`);
  const formToken = management ? randomBytes(24).toString('base64url') : null;
  function reply(res, code, body, extra = {}) {
    res.writeHead(code, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action '${management ? 'self' : 'none'}'`,
      'Referrer-Policy': management ? 'same-origin' : 'no-referrer', ...extra,
    });
    res.end(body);
  }
  return createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 8192 }, async (req, res) => {
    const address = req.socket.localAddress;
    const expectedHost = address === '127.0.0.1' ? `127.0.0.1:${req.socket.localPort}` : null;
    const origin = `http://${expectedHost}`;
    const approvalRequest = !!approvals && req.method === 'POST' && req.url === '/action-approval';
    const manageRequest = !!management && req.method === 'POST' && (req.url === '/task-control' || approvalRequest);
    if (!expectedHost || req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== expectedHost ||
      (manageRequest ? req.headers.origin !== origin : req.headers.origin !== undefined)) {
      return reply(res, 403, '本机地址或来源校验失败');
    }
    if (req.method !== 'GET' && !manageRequest) return reply(res, 405, '此入口只读', { Allow: 'GET' });
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      return reply(res, 401, 'AC 本地控制台需要登录', { 'WWW-Authenticate': 'Basic realm="AC local console", charset="UTF-8"' });
    }
    const enabled = (detail, action) => management?.can({ actor, projectId, detail, action }) === true;
    try {
      if (manageRequest) {
        const { token, ...command } = await (approvalRequest ? readApprovalForm(req) : readTaskForm(req));
        if (token !== formToken) return reply(res, 403, '操作校验已失效，请重新打开任务');
        const detail = view.getTaskDetail(actor, { projectId, taskId: command.taskId });
        if (command.expectedRevision !== detail.task.revision) return reply(res, 409, '任务已更新，请重新打开任务');
        if (approvalRequest) {
          await approvals.decide(actor, { projectId, ...command });
        } else {
          if (!availableActions(detail.task).includes(command.action) || !enabled(detail, command.action)) {
            return reply(res, 404, '任务操作不可用');
          }
          await management.execute({ actor, projectId, detail, ...command });
        }
        const query = new URLSearchParams({ task: command.taskId });
        return reply(res, 303, '', { Location: `/?${query}` });
      }
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.length > 2048) return reply(res, 400, '请求无效');
      const url = new URL(req.url, origin);
      if (url.pathname !== '/') return reply(res, 404, '页面不可用');
      const params = url.searchParams;
      if ([...params.keys()].some(key => !['task', 'after', 'cursor', 'context_after', 'approval_after'].includes(key) || params.getAll(key).length !== 1)) {
        return reply(res, 400, '查询参数无效');
      }
      if (params.has('task')) {
        const after = params.get('after') ?? '0';
        const contextAfter = params.get('context_after') ?? '0';
        if (!/^\d{1,15}$/.test(after) || !/^\d{1,15}$/.test(contextAfter) || params.has('cursor')) return reply(res, 400, '分页位置无效');
        const afterApprovalId = params.get('approval_after') ?? undefined;
        if (afterApprovalId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(afterApprovalId)) {
          return reply(res, 400, '审批分页位置无效');
        }
        const positions = { afterEventSeq: Number(after), afterContextSeq: Number(contextAfter), afterApprovalId };
        const detail = view.getTaskDetail(actor, { projectId, taskId: params.get('task'), ...positions });
        const possible = availableActions(detail.task).filter(action => enabled(detail, action));
        let approvalPage;
        if (approvals) {
          try { approvalPage = approvals.list(actor, { projectId, taskId: detail.task.task_id, afterApprovalId }); }
          catch { approvalPage = { status: 'unavailable' }; }
        }
        return reply(res, 200, renderDetail(detail, renderManagement(detail, possible, formToken) + renderApprovals(detail, approvalPage, formToken, positions), positions));
      }
      if (params.has('after') || params.has('context_after') || params.has('approval_after')) return reply(res, 400, '分页位置无效');
      const cursor = params.get('cursor') ?? undefined;
      return reply(res, 200, renderList(view.listTasks(actor, { projectId, cursor })));
    } catch (error) {
      if (res.destroyed) return;
      if (['INVALID', 'INVALID_ACTION_INPUT'].includes(error?.code)) return reply(res, 400, '请求参数无效');
      if (['CONFLICT', 'STATE', 'STALE_ATTEMPT', 'APPROVAL_MISMATCH', 'APPROVAL_EXPIRED', 'APPROVAL_UNAVAILABLE', 'ACTION_STATE_CONFLICT'].includes(error?.code)) return reply(res, 409, '任务或审批已更新，请重新打开任务');
      if (['NOT_FOUND', 'DENIED', 'UNAVAILABLE', 'APPROVAL_NOT_FOUND', 'ACTION_NOT_AUTHORIZED', 'STEP_UP_REQUIRED'].includes(error?.code)) return reply(res, 404, '任务操作不可用');
      return reply(res, 500, '控制台操作失败');
    }
  });
}
