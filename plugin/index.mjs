import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { OperationalStore } from '../src/operations.mjs';
import { compileBindings, createToolSpecs } from './integration.mjs';
import { withDshErrors } from './dsh-errors.mjs';

export const name = 'ac-memory';
export const inject = ['tools', 'agents'];

/** Host-only configuration: bindings associate existing identities/policies; they grant nothing. */
export const Config = z.object({
  directory: z.string().required(),
  bindings: z.array(z.object({
    sessionId: z.string().required(),
    principalId: z.string().required(),
    taskId: z.string().required(),
    writeVisibility: z.union(['private', 'project', 'organization', 'restricted']).default('private'),
    writeAcl: z.array(z.string()).default([]),
  })).default([]),
});

export function apply(ctx, config) {
  const bindings = compileBindings(config);
  // No executionCheckpointVerifier: DSH does not expose the AC execution-state contract.
  const store = new OperationalStore({ directory: bindings.directory });
  ctx.effect(() => () => store.close(), 'ac-memory: close local store');
  const dependencies = { store, bindings, agents: ctx.agents };
  for (const spec of createToolSpecs(dependencies)) {
    ctx.tools.register(defineTool(withDshErrors(spec)), {
      when: ({ agent }) => bindings.has(agent, ctx.agents),
    });
  }
}
