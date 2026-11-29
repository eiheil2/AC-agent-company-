import { HarnessError } from '@deepseek-ai/dsh-error';
import { MemoryError } from '../src/core.mjs';
import { IntegrationError } from './integration.mjs';

/** Preserve canonical denial codes through DSH's HarnessError-only error.info projection. */
export function withDshErrors(spec) {
  return {
    ...spec,
    async execute(args, exec) {
      try { return await spec.execute(args, exec); }
      catch (error) {
        if (error instanceof MemoryError || error instanceof IntegrationError) {
          const mapped = new HarnessError(error.message, error.code, { cause: error });
          mapped.name = error.name;
          throw mapped;
        }
        // Keep AbortError and unexpected Host faults under the runtime's own classifier.
        throw error;
      }
    },
  };
}
