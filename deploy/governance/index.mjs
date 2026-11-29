import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { GovernedStore } from '../../src/governance.mjs';
import { compileBindings } from '../../plugin/integration.mjs';
import { withDshErrors } from '../../plugin/dsh-errors.mjs';
import { governanceTool } from './tool.mjs';

export const name = 'ac-memory-governance';
export const inject = ['tools', 'agents'];
export const Config = z.object({
  directory: z.string().required(),
  bindings: z.array(z.object({
    sessionId: z.string().required(), principalId: z.string().required(), taskId: z.string().required(),
    writeVisibility: z.union(['private','project','organization','restricted']).default('private'),
    writeAcl: z.array(z.string()).default([]),
  })).default([]),
});
export function apply(ctx, config) {
  const bindings = compileBindings(config);
  const store = new GovernedStore({ directory: bindings.directory });
  ctx.effect(() => () => store.close(), 'ac-governance: close local store');
  const spec = governanceTool({ store, bindings, agents: ctx.agents });
  ctx.tools.register(defineTool(withDshErrors(spec)), { when: ({ agent }) => bindings.has(agent, ctx.agents) });
}
