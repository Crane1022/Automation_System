import { z } from 'zod';
import type { Item } from '@widebed/shared';
import { defineNode, NodeError, requireService } from '../types.js';

/*
 * Workflows working together:
 *   - “Run another workflow” hands items to a shared workflow and gets its result back.
 *   - “When called by another workflow” is the trigger of such a shared workflow.
 *   - “When a workflow fails” starts a workflow (e.g. an alert) when another one fails.
 */

function testDataItems(raw: string | undefined, fallback: Record<string, unknown>): Item[] {
  if (!raw?.trim()) return [{ json: fallback }];
  const v = JSON.parse(raw);
  const list = Array.isArray(v) ? v : [v];
  return list.map((x) => ({ json: x && typeof x === 'object' ? x : { value: x } }));
}

const jsonText = z
  .string()
  .optional()
  .refine((v) => {
    if (!v || !v.trim()) return true;
    try {
      JSON.parse(v);
      return true;
    } catch {
      return false;
    }
  }, 'Test data must be valid JSON');

export const workflowCallTrigger = defineNode({
  descriptor: {
    type: 'trigger.workflowCall',
    version: 1,
    displayName: 'When Called by Another Workflow',
    description: 'Start this workflow from a “Run another workflow” step, e.g. a shared “send guest email” workflow.',
    category: 'trigger',
    icon: 'log-in',
    isTrigger: true,
    inputs: [],
    outputs: [{ id: 'main' }],
    fields: [
      { key: 'testData', label: 'Test data (JSON)', type: 'json', default: '{ "guestName": "Test Guest", "email": "you@widebed.com" }', help: 'Used when you press Test run here. A real call hands over the calling step’s items.' },
    ],
    inputSchema: { description: 'No input. The calling step’s items arrive here.' },
    outputSchema: { description: 'The items of the step that called this workflow.' },
    retryable: true,
    available: true,
    docs: [
      '### When Called by Another Workflow',
      'Build a piece once and use it from many workflows: e.g. *find the guest by phone*, or *send the check-in email*.',
      '',
      '1. Start the shared workflow with this trigger, **Publish** it (it does not need to be Active).',
      '2. In another workflow add **Run another workflow** and pick it.',
      '3. Whatever the **last step(s)** of this workflow output goes back to the calling workflow.',
    ].join('\n'),
  },
  configSchema: z.object({ testData: jsonText }),
  async execute(ctx) {
    if (ctx.items.length) return { outputs: { main: ctx.items } };
    return { outputs: { main: testDataItems(ctx.config.testData, {}) } };
  },
});

export const workflowErrorTrigger = defineNode({
  descriptor: {
    type: 'trigger.workflowError',
    version: 1,
    displayName: 'When a Workflow Fails',
    description: 'Start this workflow when another workflow fails — e.g. tell the ops team on Telegram.',
    category: 'trigger',
    icon: 'siren',
    isTrigger: true,
    inputs: [],
    outputs: [{ id: 'main' }],
    fields: [
      {
        key: 'scope',
        label: 'Which workflows',
        type: 'select',
        default: 'team',
        options: [
          { label: 'Any workflow of this workflow’s team (department)', value: 'team' },
          { label: 'Only the workflows I choose', value: 'chosen' },
        ],
      },
      { key: 'workflowIds', label: 'Workflows', type: 'list', default: [], addLabel: 'Add a workflow', itemFields: [{ key: 'workflowId', label: 'Workflow', type: 'workflow' }], showIf: { key: 'scope', equals: ['chosen'] } },
      {
        key: 'testData',
        label: 'Test data (JSON)',
        type: 'json',
        default: '{ "workflowName": "Tenant Reminder (PMS)", "error": "Gmail: the connection expired", "failedStep": "Email: rent reminder" }',
        help: 'Used when you press Test run here.',
      },
    ],
    inputSchema: { description: 'No input. Starts when a published run of another workflow fails.' },
    outputSchema: {
      description: 'One item about the failed run.',
      example: [{ json: { workflowId: 'wf_1', workflowName: 'Tenant Reminder (PMS)', executionId: 'exe_1', error: 'Email: rent reminder: Gmail: the connection expired', failedStep: 'Email: rent reminder', triggerType: 'schedule', failedAt: '2026-11-27T01:00:05.000Z', url: 'https://…/executions/exe_1' } }],
    },
    retryable: true,
    available: true,
    docs: [
      '### When a Workflow Fails',
      'Publish this workflow and switch it **Active**. From then on, every published run that fails (in the team, or in the workflows you chose) starts it once.',
      '',
      'Test runs never start it, and a failure of an error workflow itself never starts another error workflow (no loops).',
      'Use `{{ $json.workflowName }}`, `{{ $json.error }}` and `{{ $json.url }}` in your message.',
    ].join('\n'),
  },
  configSchema: z
    .object({
      scope: z.enum(['team', 'chosen']).default('team'),
      workflowIds: z.array(z.object({ workflowId: z.string().default('') })).default([]),
      testData: jsonText,
    })
    .refine((c) => c.scope !== 'chosen' || c.workflowIds.some((w) => w.workflowId.trim()), { message: 'Choose at least one workflow', path: ['workflowIds'] }),
  async execute(ctx) {
    if (ctx.items.length) return { outputs: { main: ctx.items } };
    return { outputs: { main: testDataItems(ctx.config.testData, {}) } };
  },
});

export const runWorkflowNode = defineNode({
  descriptor: {
    type: 'util.runWorkflow',
    version: 1,
    displayName: 'Run Another Workflow',
    description: 'Hand the items to another (shared) workflow and continue with what it sends back.',
    category: 'logic',
    icon: 'workflow',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    fields: [
      { key: 'workflowId', label: 'Workflow', type: 'workflow', required: true, help: 'It must start with “When Called by Another Workflow” and be published. Its live (published) version runs.' },
      {
        key: 'mode',
        label: 'Send',
        type: 'select',
        default: 'all',
        options: [
          { label: 'All items at once (one run)', value: 'all' },
          { label: 'Each item on its own (one run per item)', value: 'each' },
        ],
      },
      {
        key: 'result',
        label: 'Continue with',
        type: 'select',
        default: 'returned',
        options: [
          { label: 'What the other workflow sends back', value: 'returned' },
          { label: 'The same items as before (just wait until it is done)', value: 'same' },
        ],
      },
    ],
    inputSchema: { description: 'Any items.' },
    outputSchema: { description: 'The items the other workflow’s last step(s) output, or the same items.' },
    retryable: false,
    available: true,
    docs: [
      '### Run Another Workflow',
      'Like a shared building block. The other workflow runs as its own run (you see it on the Executions page) and this step waits for it.',
      '',
      '- If the other workflow fails, this step fails with its error (use **If this step fails** to carry on).',
      '- Safe test carries over: in a safe test, the other workflow also sends nothing to guests.',
      '- At most 3 levels deep (a workflow that runs a workflow that runs a workflow).',
    ].join('\n'),
  },
  configSchema: z.object({
    workflowId: z.string().trim().min(1, 'Choose the workflow to run'),
    mode: z.enum(['all', 'each']).default('all'),
    result: z.enum(['returned', 'same']).default('returned'),
  }),
  async execute(ctx) {
    const run = requireService(ctx.services, 'runWorkflow', 'Running other workflows');
    const batches = ctx.config.mode === 'each' ? ctx.items.map((i) => [i]) : [ctx.items];
    const out: Item[] = [];
    for (const batch of batches) {
      if (ctx.signal.aborted) throw new NodeError('Execution cancelled', { code: 'CANCELLED' });
      const r = await run(ctx.config.workflowId, batch, ctx.signal);
      out.push(...(ctx.config.result === 'same' ? batch : r.items));
    }
    return { outputs: { main: out } };
  },
});
