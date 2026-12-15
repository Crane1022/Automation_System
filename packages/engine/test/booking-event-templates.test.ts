import { describe, expect, it } from 'vitest';
import { createDefaultRegistry } from '@widebed/nodes';
import { BUILT_IN_TEMPLATES, type WorkflowTemplate } from '@widebed/shared';
import type { WorkflowDefinition } from '@widebed/shared';
import { validateWorkflow } from '../src/graph.js';

/**
 * Phase 4, Milestone 4 — the three new booking-event-pipeline templates (check-out thank-you,
 * housekeeping check-out notice, booking-cancelled notification) must be structurally valid
 * workflows, the same check packages/engine/test/pms-templates.test.ts applies to the
 * Milestone 2 templates.
 */

const registry = createDefaultRegistry();
const NEW_TEMPLATE_IDS = ['tpl_pms_checkout_guest_thankyou', 'tpl_pms_housekeeping_checkout_notice', 'tpl_booking_cancelled_notify'];

function fillPlaceholders(def: WorkflowDefinition): WorkflowDefinition {
  const clone: WorkflowDefinition = JSON.parse(JSON.stringify(def));
  for (const node of clone.nodes) {
    if (node.credentialId === null) node.credentialId = 'cred_test';
    const c = node.config as Record<string, unknown>;
    if (node.type === 'comm.ghlMessage' && !c.locationId) c.locationId = 'loc_test';
  }
  return clone;
}

function template(id: string): WorkflowTemplate {
  const t = BUILT_IN_TEMPLATES.find((t) => t.templateId === id);
  if (!t) throw new Error(`template not found: ${id}`);
  return t;
}

describe('New booking-event-pipeline workflow templates (Milestone 4)', () => {
  it('are registered as built-in templates', () => {
    for (const id of NEW_TEMPLATE_IDS) expect(() => template(id)).not.toThrow();
  });

  it.each(NEW_TEMPLATE_IDS)('%s: every node type is known and the graph validates once connection fields are filled in', (id) => {
    const filled = fillPlaceholders(template(id).definition);
    const issues = validateWorkflow(filled, registry).filter((i) => i.severity === 'error');
    expect(issues).toEqual([]);
  });

  it('check-out thank-you: queries by exact today-departure match, same as the housekeeping notice', () => {
    const thankYou = template('tpl_pms_checkout_guest_thankyou').definition;
    const notice = template('tpl_pms_housekeeping_checkout_notice').definition;
    for (const def of [thankYou, notice]) {
      const read = def.nodes.find((n) => n.name === 'Bookings departing today')!;
      expect(read.config.where).toEqual([{ field: 'departure', op: '==', value: '{{ $today.date }}' }]);
    }
  });

  it('booking-cancelled notification listens for the canonical event and tolerates every field being missing', () => {
    const def = template('tpl_booking_cancelled_notify').definition;
    const trigger = def.nodes.find((n) => n.type === 'trigger.event')!;
    expect(trigger.config.eventName).toBe('booking.cancelled');
    const email = def.nodes.find((n) => n.type === 'comm.gmailSend')!;
    // Every field pulled from the event payload has a fallback — the payload has no required fields (Milestone 4).
    for (const field of ['bookingNo', 'unitCode', 'propertyName', 'reason']) {
      expect(String(email.config.body)).toContain(`$json.data.${field} || "(not given)"`);
    }
  });
});
