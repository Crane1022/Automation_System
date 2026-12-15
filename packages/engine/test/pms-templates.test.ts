import { describe, expect, it } from 'vitest';
import { createDefaultRegistry } from '@widebed/nodes';
import { BUILT_IN_TEMPLATES, type WorkflowTemplate } from '@widebed/shared';
import type { WorkflowDefinition } from '@widebed/shared';
import { validateWorkflow } from '../src/graph.js';

/**
 * Phase 4, Milestone 2 — the three new PMS-backed templates (pre-arrival guest reminder,
 * missing check-in instructions, daily operations report) must be structurally valid workflows:
 * every node type exists in the registry, every connection targets a real node/handle, and the
 * static graph (cycles, dangling branches) passes the engine's own validator. Templates
 * deliberately leave connection-picking fields (credentialId, locationId, "to" addresses) blank
 * for the user to fill in, so this fills those in with placeholders before validating — the same
 * thing publishing a workflow created from the template would require of a real user.
 */

const registry = createDefaultRegistry();

const NEW_TEMPLATE_IDS = ['tpl_pms_guest_prearrival_reminder', 'tpl_pms_missing_checkin_instructions', 'tpl_pms_daily_ops_report'];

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

describe('New PMS-backed workflow templates (Milestone 2)', () => {
  it('are registered as built-in templates', () => {
    for (const id of NEW_TEMPLATE_IDS) expect(() => template(id)).not.toThrow();
  });

  it.each(NEW_TEMPLATE_IDS)('%s: every node type is known and the graph validates once connection fields are filled in', (id) => {
    const filled = fillPlaceholders(template(id).definition);
    const issues = validateWorkflow(filled, registry).filter((i) => i.severity === 'error');
    expect(issues).toEqual([]);
  });

  it('pre-arrival reminder: queries by exact tomorrow-date match (fires once per booking, never a range that could repeat)', () => {
    const def = template('tpl_pms_guest_prearrival_reminder').definition;
    const read = def.nodes.find((n) => n.name === 'Bookings arriving tomorrow')!;
    expect(read.config.where).toEqual([{ field: 'arrival', op: '==', value: '{{ $today.tomorrow }}' }]);
  });

  it('pre-arrival reminder: looks up the guest by the booking’s tenantId before messaging, and checks for a phone number first', () => {
    const def = template('tpl_pms_guest_prearrival_reminder').definition;
    const lookup = def.nodes.find((n) => n.name === 'Look up the guest')!;
    expect(lookup.type).toBe('data.firebaseRead');
    expect(lookup.config.collection).toBe('tenants/{{$json.tenantId}}/private');
    const send = def.nodes.find((n) => n.type === 'comm.ghlMessage')!;
    expect(send.config.phone).toBe('{{ $json.guest.phone }}');
    const phoneCheck = def.nodes.find((n) => n.name === 'Has a phone number on file')!;
    expect(phoneCheck.type).toBe('logic.filter');
  });

  it('missing check-in instructions: merges bookings with checkin-tagged issues by unit, and keeps only the unmatched (left join + isEmpty)', () => {
    const def = template('tpl_pms_missing_checkin_instructions').definition;
    const merge = def.nodes.find((n) => n.type === 'logic.merge')!;
    expect(merge.config).toMatchObject({ mode: 'matchFields', fields: [{ key: 'unitCode', value: 'unit' }], join: 'left' });
    const filter = def.nodes.find((n) => n.name === 'No matching issue')!;
    expect(filter.config.conditions).toEqual([{ left: '{{ $json.tags }}', operator: 'isEmpty', right: '' }]);
    // Both branches must fan out from the schedule trigger, and both feed the merge's two inputs.
    expect(def.connections.filter((c) => c.source === 's1')).toHaveLength(2);
    expect(def.connections.some((c) => c.target === merge.id && c.targetHandle === 'a')).toBe(true);
    expect(def.connections.some((c) => c.target === merge.id && c.targetHandle === 'b')).toBe(true);
  });

  it('daily operations report: combines open issues, today’s arrivals and today’s departures into one digest', () => {
    const def = template('tpl_pms_daily_ops_report').definition;
    const reads = def.nodes.filter((n) => n.type === 'data.firebaseRead');
    expect(reads.map((n) => n.config.collection)).toEqual(['issues', 'offlineBookings', 'offlineBookings']);
    expect(reads.some((n) => n.config.where && JSON.stringify(n.config.where).includes('"status"'))).toBe(true);
    expect(reads.some((n) => JSON.stringify(n.config.where).includes('"arrival"'))).toBe(true);
    expect(reads.some((n) => JSON.stringify(n.config.where).includes('"departure"'))).toBe(true);
    const merges = def.nodes.filter((n) => n.type === 'logic.merge');
    expect(merges).toHaveLength(2); // three branches combined two at a time
  });
});
