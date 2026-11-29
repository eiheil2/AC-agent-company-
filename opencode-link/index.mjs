import z from '@deepseek-ai/schemastery';
import { LlmAdapter, LlmError, isAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createOpenCodeAdapter, OPENCODE_PROVIDER_ID } from './adapter.mjs';
import { createOpenCodeHandlers, createOpenCodeModelCatalog, registerOpenCodeRoutes } from './host-api.mjs';
import { createOpenCodeMcpServer } from './standalone-mcp.mjs';
import { createOpenCodeMcpBridge, openCodeMcpConfig } from './mcp-bridge.mjs';
import { createUsageMeter, defaultUsageStateFile } from './usage-meter.mjs';
import { fileURLToPath } from 'node:url';


export const name = 'dsh-opencode-link';
export const inject = ['llm', 'tools', 'agents'];

export const Config = z.object({
  enabled: z.boolean().default(true),
  enableMemoryTools: z.boolean().default(true).volatile(),
  opencodeBin: z.string().default('opencode').volatile(),
  defaultModel: z.string().default('').volatile(),
  models: z.array(z.object({
    id: z.string().required(),
    name: z.string().default(''),
    contextWindow: z.number().step(1).min(1),
  })).default([]).volatile(),
  workspaceRoot: z.string().default('').volatile(),
  agent: z.string().default('plan').volatile(),
  standalone: z.boolean().default(true).volatile(),
  showThinking: z.boolean().default(true).volatile(),
  timeoutMs: z.number().min(1000).max(3_600_000).default(600_000).volatile(),
});

const OpenCodeAdapter = createOpenCodeAdapter(LlmAdapter, LlmError);
const read = value => value && typeof value.get === 'function' ? value.get() : value;

/** One detached config snapshot keeps each model operation internally consistent. */
function configSnapshot(config) {
  const models = read(config.models);
  return {
    enabled: read(config.enabled) !== false,
    enableMemoryTools: read(config.enableMemoryTools) !== false,
    opencodeBin: read(config.opencodeBin) || 'opencode',
    defaultModel: read(config.defaultModel) || '',
    models: Array.isArray(models) ? models.map(model => ({
      id: model.id,
      name: model.name ?? '',
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    })) : [],
    workspaceRoot: read(config.workspaceRoot) || '',
    agent: read(config.agent) || 'plan',
    standalone: read(config.standalone) !== false,
    showThinking: read(config.showThinking) !== false,
    timeoutMs: read(config.timeoutMs) ?? 600_000,
  };
}

export function apply(ctx, config = {}) {
  if (read(config.enabled) === false) return;
  const getConfig = () => configSnapshot(config);
  const modelCatalog = createOpenCodeModelCatalog();
  const usageMeter = createUsageMeter({ stateFile: defaultUsageStateFile() });
  const requestAgent = new AsyncLocalStorage();
  const admittedToolSets = new WeakMap();
  ctx.on('system-prompt/assemble', (_presentation, { signal, toolSet }, next) => {
    if (signal && toolSet) admittedToolSets.set(signal, toolSet);
    return next();
  });
  ctx.on('llm/stream', (options, next) => {
    if (options.provider !== OPENCODE_PROVIDER_ID || options.purpose || !isAgentLoopRequest(options)) return next();
    const agent = ctx.agents.get(options.sessionId);
    if (!agent || agent.id !== options.sessionId || agent.session?.id !== agent.id) return next();
    const toolSet = options.signal && admittedToolSets.get(options.signal);
    if (!toolSet) return next();
    const request = { agent, toolSet };
    const stream = next();
    return (async function* () {
      const iterator = stream[Symbol.asyncIterator]();
      try {
        while (true) {
          const step = await requestAgent.run(request, () => iterator.next());
          if (step.done) return;
          yield step.value;
        }
      } finally {
        await requestAgent.run(request, () => iterator.return?.());
      }
    })();
  });
  const activeBridges = new Set();
  let disposed = false;
  const bridgeScript = fileURLToPath(new URL('./dsh-memory-stdio.mjs', import.meta.url));
  const adapter = new OpenCodeAdapter({}, {
    getConfig,
    getModelContext: async ({ model, config }) => {
      const models = await modelCatalog.list(config);
      const found = models.find(item => item.id === model)
        ?? models.find(item => item.id === model.split('#', 1)[0]);
      return found?.contextWindow;
    },
    getMcpConfig: async ({ sessionId, signal, cwd, bin }) => {
      if (disposed || signal?.aborted || !getConfig().enableMemoryTools || !getConfig().standalone) return null;
      const admitted = requestAgent.getStore();
      const agent = admitted?.agent;
      if (!agent || agent.id !== sessionId || agent.session?.id !== sessionId || ctx.agents.get(sessionId) !== agent) return null;
      if (ctx.tools.schemas(agent, admitted.toolSet).every(tool => !['ac_memory', 'ac_archive', 'ac_artifact', 'ac_deletion', 'ac_context', 'ac_file_view'].includes(tool.name))) return null;
      const bridge = await createOpenCodeMcpBridge({ tools: ctx.tools, agents: ctx.agents, agent, toolSet: admitted.toolSet });
      const lifetime = new AbortController();
      const closeBridge = { close: () => { lifetime.abort(); return bridge.close(); } };
      activeBridges.add(closeBridge);
      try {
        if (disposed) { await closeBridge.close(); activeBridges.delete(closeBridge); return null; }
        const server = await createOpenCodeMcpServer({ bin, cwd,
          signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
          config: openCodeMcpConfig({ ...bridge, bridgeScript }),
        });
        closeBridge.close = async () => {
          lifetime.abort();
          activeBridges.delete(closeBridge);
          await Promise.all([server.close(), bridge.close()]);
        };
        if (disposed || signal?.aborted) { await closeBridge.close(); return null; }
        return { url: server.url, env: server.env, close: closeBridge.close };
      } catch (error) {
        await closeBridge.close();
        activeBridges.delete(closeBridge);
        throw error;
      }
    },
    onCallComplete: entry => {
      if (entry?.source === 'chat') return usageMeter.recordCall(entry);
      return undefined;
    },
  });
  ctx.effect(() => {
    const dispose = ctx.llm.registerAdapter([OPENCODE_PROVIDER_ID], adapter);
    return () => { if (typeof dispose === 'function') dispose(); };
  }, 'dsh-opencode-link: provider registration');
  ctx.effect(() => () => {
    disposed = true;
    for (const bridge of activeBridges) void bridge.close();
    activeBridges.clear();
  }, 'dsh-opencode-link: memory MCP bridge');


  // Volatile settings edit the live Config refs; announce a new catalog when model IDs change.
  ctx.effect(() => ctx.on('loader/volatile-update', paths => {
    if (paths.some(path => path[0] === 'models' || path[0] === 'defaultModel')) {
      ctx.emit('llm/models-updated', OPENCODE_PROVIDER_ID);
    }
  }), 'dsh-opencode-link: live catalog updates');

  const handlers = createOpenCodeHandlers({
    getConfig,
    OpenCodeAdapter,
    LlmError,
    usageMeter,
    modelCatalog,
  });
  ctx.inject(['connection'], sub => {
    const connection = sub.get('connection');
    return registerOpenCodeRoutes(connection, handlers);
  });
}
