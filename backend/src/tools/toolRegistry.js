import { createHash } from 'node:crypto';
import { z } from 'zod';
import { analyzeMessageSignals } from './analyzeMessageSignals.js';
import { lookupSafetyGuidance } from './lookupSafetyGuidance.js';
import {
  AnalyzeSignalsOutputSchema,
  LookupGuidanceOutputSchema,
} from '../schemas/analysisSchemas.js';

const TOOL_DEFINITIONS = {
  analyzeMessageSignals: {
    name: 'analyzeMessageSignals',
    inputSchema: z.object({
      message: z.string().min(1).max(4000),
      simulateFailure: z.boolean().optional().default(false),
    }),
    outputSchema: AnalyzeSignalsOutputSchema,
    handler: async (args) => {
      if (args.simulateFailure) {
        throw new Error('Simulated tool failure in analyzeMessageSignals for resilience testing.');
      }
      return analyzeMessageSignals({ message: args.message });
    },
  },
  lookupSafetyGuidance: {
    name: 'lookupSafetyGuidance',
    inputSchema: z.object({
      categories: z.array(z.string()).max(20),
      message: z.string().max(4000).optional().default(''),
      simulateFailure: z.boolean().optional().default(false),
    }),
    outputSchema: LookupGuidanceOutputSchema,
    handler: async (args) => {
      if (args.simulateFailure) {
        throw new Error('Simulated tool failure in lookupSafetyGuidance for resilience testing.');
      }
      return lookupSafetyGuidance({
        categories: args.categories,
        message: args.message,
      });
    },
  },
};

export const ALLOWLISTED_TOOLS = Object.freeze(Object.keys(TOOL_DEFINITIONS));

export async function executeRegisteredTool({ toolName, requestingAgent, input }) {
  const startedAt = Date.now();
  const timestamp = new Date().toISOString();
  const traceId = `trace-${startedAt}-${Math.random().toString(36).slice(2, 7)}`;

  // Data minimization: never echo raw user message text into trace inputs
  const sanitizedInput =
    input && typeof input === 'object'
      ? {
          ...(typeof input.message === 'string'
            ? {
                messageLength: input.message.length,
                messageSha256Prefix: createHash('sha256')
                  .update(input.message)
                  .digest('hex')
                  .slice(0, 12),
              }
            : {}),
          ...(Array.isArray(input.categories)
            ? { categories: input.categories.slice(0, 20) }
            : {}),
          ...(typeof input.simulateFailure === 'boolean'
            ? { simulateFailure: input.simulateFailure }
            : {}),
        }
      : { rawType: typeof input };

  if (!ALLOWLISTED_TOOLS.includes(toolName)) {
    const trace = {
      id: traceId,
      toolName: 'analyzeMessageSignals',
      requestingAgent,
      input: sanitizedInput,
      output: null,
      status: 'failed',
      durationMs: Date.now() - startedAt,
      timestamp,
      error: `Tool "${toolName}" is not in the backend allowlist.`,
    };
    return { ok: false, output: null, trace, error: trace.error };
  }

  const def = TOOL_DEFINITIONS[toolName];

  try {
    const validatedInput = def.inputSchema.parse(input);
    const rawOutput = await def.handler(validatedInput);
    const validatedOutput = def.outputSchema.parse(rawOutput);
    const trace = {
      id: traceId,
      toolName,
      requestingAgent,
      input: sanitizedInput,
      output: validatedOutput,
      status: 'success',
      durationMs: Math.max(1, Date.now() - startedAt),
      timestamp,
      error: null,
    };
    return { ok: true, output: validatedOutput, trace, error: null };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown tool execution error';
    const trace = {
      id: traceId,
      toolName,
      requestingAgent,
      input: sanitizedInput,
      output: null,
      status: 'failed',
      durationMs: Math.max(1, Date.now() - startedAt),
      timestamp,
      error: errorMessage,
    };
    return { ok: false, output: null, trace, error: errorMessage };
  }
}
