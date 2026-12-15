import { normalisePhone } from '@widebed/nodes';
import type { MessagingComplianceServices } from '@widebed/nodes';
import { newId, nowIso } from '../lib/ids.js';
import type { Repositories } from '../repositories/types.js';

/**
 * Milestone 3.3/3.4: the one place that decides whether a guest message may go out, and the
 * one place that records every attempt. Both `comm.ghlMessage` (workflow node) and
 * `send_guest_reminder` (AI Skill) call the same instance of this through `NodeServices.comms` /
 * `SkillContext.comms` (Milestone 1.2's `sendGhlMessage` chokepoint did the same for SSRF
 * protection) — a guest who opts out is protected everywhere a message could reach them, not
 * just in the one path that happened to be tested.
 */
export class CommsComplianceService implements MessagingComplianceServices {
  constructor(private repos: Pick<Repositories, 'commsConsent' | 'commsLog'>) {}

  private key(recipient: string, channel: string): { key: string; phone: string } {
    const phone = normalisePhone(recipient);
    return { key: `${phone}|${channel}`, phone };
  }

  async checkConsent(recipient: string, channel: string, category: 'transactional' | 'marketing'): Promise<{ allowed: boolean; reason?: string }> {
    const { key, phone } = this.key(recipient, channel);
    if (!phone) return { allowed: false, reason: 'No phone number to check' };
    const consent = await this.repos.commsConsent.get(key);
    if (!consent) return { allowed: true };
    if (consent.scope === 'all') return { allowed: false, reason: 'This guest has opted out of all messages on this channel' };
    if (consent.scope === 'marketing' && category === 'marketing') return { allowed: false, reason: 'This guest has opted out of marketing messages' };
    return { allowed: true };
  }

  async logCommunication(entry: {
    recipient: string;
    channel: string;
    category: 'transactional' | 'marketing';
    status: 'sent' | 'failed' | 'blocked_optout';
    messageId?: string | null;
    source: { kind: 'node' | 'skill'; name: string };
  }): Promise<void> {
    const { phone } = this.key(entry.recipient, entry.channel);
    await this.repos.commsLog.add({
      logId: newId('cl'),
      phone,
      channel: entry.channel,
      category: entry.category,
      status: entry.status,
      messageId: entry.messageId ?? null,
      sourceKind: entry.source.kind,
      sourceName: entry.source.name,
      createdAt: nowIso(),
    });
  }

  /** Admin: records or clears a guest's opt-out. `scope: null` clears it (the guest opts back in). */
  async setOptOut(recipient: string, channel: string, scope: 'all' | 'marketing' | null, source: string, actorId: string | null): Promise<void> {
    const { key, phone } = this.key(recipient, channel);
    if (!phone) throw new Error('Not a phone number');
    if (scope === null) {
      await this.repos.commsConsent.delete(key);
      return;
    }
    await this.repos.commsConsent.set({ key, phone, channel, scope, source, updatedAt: nowIso(), updatedBy: actorId });
  }

  async listHistory(recipient: string, limit: number) {
    const phone = normalisePhone(recipient);
    return this.repos.commsLog.listForPhone(phone, limit);
  }
}
