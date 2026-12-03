import type { NodeCategory, NodeDescriptor, ValidationIssue, WorkflowNode } from '@widebed/shared';
import type { NodeImplementation } from './types.js';
import { manualTrigger } from './nodes/manual-trigger.js';
import { webhookTrigger } from './nodes/webhook-trigger.js';
import { ifCondition } from './nodes/if-condition.js';
import { httpRequest, respondWebhook } from './nodes/http-request.js';
import { combineNode, filterNode, limitNode, loopNode, mergeNode, switchNode, waitNode } from './nodes/logic.js';
import { eventTrigger, scheduleTrigger } from './nodes/triggers.js';
import { codeNode } from './nodes/code.js';
import { firebaseCreate, firebaseDelete, firebaseNextNumber, firebaseRead, firebaseUpdate } from './nodes/firebase.js';
import { gmailRead, gmailSend } from './nodes/gmail.js';
import { settingsNode } from './nodes/settings.js';
import { sheetsCreateRow, sheetsRead, sheetsUpdateRow } from './nodes/sheets.js';
import { aiAgent, aiChat, aiClassify, aiExtract } from './nodes/ai.js';
import { aiChatbot, aiChatForget } from './nodes/chatbot.js';
import { aiPicture } from './nodes/pictures.js';
import { unsupportedNode } from './nodes/unsupported.js';
import { customStepNode } from './nodes/custom-step.js';
import { dateTimeNode, editFieldsNode, groupSumNode, removeDuplicatesNode, sortNode, splitOutNode } from './nodes/transform.js';
import { ghlMessage, telegramSend } from './nodes/messaging.js';
import { runWorkflowNode, workflowCallTrigger, workflowErrorTrigger } from './nodes/flow.js';
import { readFileNode } from './nodes/file.js';

/**
 * The node registry. To add a node type:
 *   1. create a file in ./nodes using defineNode(...)
 *   2. register it below (or call registry.register at startup for custom nodes)
 */
export class NodeRegistry {
  private nodes = new Map<string, NodeImplementation>();

  register(impl: NodeImplementation): this {
    if (this.nodes.has(impl.descriptor.type)) {
      throw new Error(`Node type already registered: ${impl.descriptor.type}`);
    }
    this.nodes.set(impl.descriptor.type, impl);
    return this;
  }

  get(type: string): NodeImplementation | undefined {
    return this.nodes.get(type);
  }

  has(type: string): boolean {
    return this.nodes.has(type);
  }

  descriptors(): NodeDescriptor[] {
    return [...this.nodes.values()].map((n) => n.descriptor);
  }

  /** Validates one node's config against its schema. */
  validateNodeConfig(node: WorkflowNode): ValidationIssue[] {
    const impl = this.get(node.type);
    if (!impl) return [{ nodeId: node.id, message: `Unknown node type "${node.type}"`, severity: 'error' }];
    const result = impl.configSchema.safeParse(node.config ?? {});
    if (result.success) return [];
    return result.error.issues.map((i) => ({
      nodeId: node.id,
      field: i.path.join('.') || undefined,
      message: `${node.name}: ${i.path.length ? i.path.join('.') + ' — ' : ''}${i.message}`,
      severity: 'error' as const,
    }));
  }
}

/**
 * Steps that handle each item on its own (one email / request / write per item). With
 * “If this step fails” set to carry on, the engine runs them one item at a time.
 */
const ITEM_BY_ITEM = new Set([
  'comm.gmailSend', 'data.httpRequest', 'data.firebaseRead', 'data.firebaseCreate', 'data.firebaseUpdate', 'data.firebaseDelete', 'data.firebaseNextNumber',
  'comm.sheetsCreateRow', 'comm.ghlMessage', 'comm.telegram', 'ai.chat', 'ai.classify', 'ai.extract', 'ai.chatbot', 'ai.image',
]);

export function createDefaultRegistry(): NodeRegistry {
  const all = [
    // triggers
    manualTrigger, webhookTrigger, scheduleTrigger, eventTrigger, workflowCallTrigger, workflowErrorTrigger,
    // logic
    ifCondition, switchNode, filterNode, mergeNode, loopNode, waitNode, combineNode, limitNode, sortNode, removeDuplicatesNode, groupSumNode, splitOutNode, runWorkflowNode,
    // data
    editFieldsNode, dateTimeNode, readFileNode, httpRequest, respondWebhook, codeNode, firebaseRead, firebaseCreate, firebaseUpdate, firebaseDelete, firebaseNextNumber, settingsNode,
    // communication
    gmailSend, gmailRead, ghlMessage, telegramSend,
    sheetsRead, sheetsCreateRow, sheetsUpdateRow,
    aiChat, aiChatbot, aiChatForget, aiPicture, aiClassify, aiExtract, aiAgent,
    // imports
    unsupportedNode,
  ];
  const registry = new NodeRegistry();
  for (const n of all) {
    if (ITEM_BY_ITEM.has(n.descriptor.type)) n.descriptor.itemByItem = true;
    registry.register(n as NodeImplementation);
  }
  registry.register(customStepNode(registry) as unknown as NodeImplementation);
  return registry;
}

/** Node types on the roadmap. Shown in the palette as "coming in Phase N", never as usable nodes. */
export interface PlannedNode {
  type: string;
  displayName: string;
  category: NodeCategory;
  icon: string;
  phase: number;
}

export const PLANNED_NODES: PlannedNode[] = [
];
