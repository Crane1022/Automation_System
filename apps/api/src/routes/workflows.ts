import { z } from 'zod';
import { Router, type Request } from 'express';
import type { AppUser, Item, Workflow, WorkflowDefinition, WorkflowVersion } from '@widebed/shared';
import {
  canEditWorkflow,
  credentialFields,
  credentialRefs,
  canPublishWorkflow,
  canRunWorkflow,
  canViewWorkflow,
  emptyDefinition,
  hasPermission,
  CUSTOM_STEP_TYPE,
  WORKFLOW_FAILED_EVENT,
  dataChips,
  describeSchedule,
} from '@widebed/shared';
import { scheduleTriggerSchema } from '@widebed/nodes';
import { nextRun } from '../services/scheduler.js';
import { canUseStep } from './custom-steps.js';
import { resolveValue, validateWorkflow } from '@widebed/engine';
import type { AppContext } from '../context.js';
import { ah } from '../middleware/errors.js';
import { canWriteCode } from './misc.js';
import { listAllCredentials } from '../services/credential-service.js';
import { badRequest, forbidden, notFound, unprocessable } from '../lib/http-error.js';
import { newId, nowIso } from '../lib/ids.js';
import { createWorkflowSchema, definitionSchema, runSchema, updateWorkflowSchema } from './schemas.js';
import { convertN8n, detectFormat, exportWorkflow, importNative, ImportError, relinkCredentials, type ExportFile } from '../services/workflow-transfer.js';

const LIST_LIMIT = 500;

/** Event names that a published version listens to (stored on the workflow for fast lookup). */
export function eventNamesOf(version: Pick<WorkflowVersion, 'nodes'>): string[] {
  const names = [...new Set(version.nodes.filter((n) => n.type === 'trigger.event' && !n.disabled).map((n) => String(n.config.eventName ?? '')).filter(Boolean))];
  // “When a workflow fails” workflows are found on a failure through the same list.
  if (version.nodes.some((n) => n.type === 'trigger.workflowError' && !n.disabled)) names.push(WORKFLOW_FAILED_EVENT);
  return names;
}

export function payloadToItems(payload: unknown): Item[] | undefined {
  if (payload === undefined || payload === null) return undefined;
  const list = Array.isArray(payload) ? payload : [payload];
  return list.map((v) => ({ json: v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v } }));
}

/**
 * Test runs from the editor send no data. A Webhook Trigger then uses its "Sample request for
 * Test run" so the steps after it have something to work with.
 */
export function testItems(def: { nodes: { id: string; type: string; config: Record<string, unknown> }[] }, triggerNodeId: string | undefined, payload: unknown): Item[] | undefined {
  const given = payloadToItems(payload);
  if (given) return given;
  const trigger = def.nodes.find((n) => (triggerNodeId ? n.id === triggerNodeId : n.type.startsWith('trigger.')));
  if (trigger?.type !== 'trigger.webhook') return undefined;
  const raw = trigger.config.testData;
  let body: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return undefined;
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
  }
  if (body === undefined || body === null) return undefined;
  return [{ json: { body, query: {}, headers: { 'content-type': 'application/json' }, method: String(trigger.config.method ?? 'POST'), test: true } }];
}

/** Safe test mode: emails go to the person pressing Test run (they need an email address). */
function safeTestFor(req: Request, wanted: boolean | undefined): { emailTo: string } | null {
  if (!wanted) return null;
  const email = req.user?.email?.trim();
  if (!email) throw unprocessable('Safe test mode sends test emails to you, but your account has no email address. Turn safe test mode off, or ask an Admin to add your email.');
  return { emailTo: email };
}

export function workflowsRouter(ctx: AppContext) {
  const r = Router();
  const { repos } = ctx;

  async function load(req: Request, check: 'view' | 'edit' | 'run' | 'publish' = 'view'): Promise<Workflow> {
    const wf = await repos.workflows.get(req.params.id);
    const user = req.user!;
    if (!wf || !canViewWorkflow(user, wf)) throw notFound('Workflow not found');
    const ok =
      check === 'view' ? true
      : check === 'edit' ? canEditWorkflow(user, wf)
      : check === 'run' ? canRunWorkflow(user, wf)
      : canPublishWorkflow(user, wf);
    if (!ok) throw forbidden();
    return wf;
  }

  /**
   * Rules that depend on who is saving:
   *  - Code nodes may only be added or changed by users allowed to write custom code.
   *  - Connections (credentials) must be ones this user is allowed to see.
   */
  async function checkDefinitionRights(user: AppUser, next: WorkflowDefinition, previous: WorkflowDefinition | null) {
    if (!(await canWriteCode(ctx, user))) {
      const before = new Map((previous?.nodes ?? []).filter((n) => n.type === 'data.code').map((n) => [n.id, JSON.stringify(n.config)]));
      const changed = next.nodes.some((n) => n.type === 'data.code' && before.get(n.id) !== JSON.stringify(n.config));
      if (changed) throw forbidden('Only IT Admins can add or change Code steps (an Admin can allow everyone who builds workflows in Settings → Code steps)');
    }
    // Team steps: the saved step must be shared with this user; boxes that pick a connection are checked too.
    // Re-checked for every matching node on every save (not just ones whose config changed in this save) —
    // a credential or step can lose its sharing between saves, and whoever saves next must still be allowed
    // to use what the definition already references, regardless of who added it or when.
    const ids = [...new Set(next.nodes.flatMap((n) => credentialRefs(n, ctx.registry.get(n.type)?.descriptor)))];
    for (const n of next.nodes) {
      if (n.type !== CUSTOM_STEP_TYPE) continue;
      const stepId = String((n.config as any)?.stepId ?? '');
      const step = stepId ? await repos.customSteps.get(stepId) : null;
      if (!step || !canUseStep(user, step)) throw forbidden(`“${n.name}” uses a saved team step that is not shared with you`);
      const base = ctx.registry.get(step.baseType)?.descriptor;
      const values = ((n.config as any)?.values ?? {}) as Record<string, unknown>;
      for (const f of base?.fields ?? []) {
        if (f.type === 'credential' && step.fields.some((x) => x.key === f.key) && typeof values[f.key] === 'string' && values[f.key]) ids.push(values[f.key] as string);
      }
    }
    for (const id of ids) {
      const c = await repos.credentials.get(id);
      if (!c || !ctx.credentials.visibleTo(user, c)) throw forbidden('A node uses a connection you do not have access to');
    }
    // “Run another workflow” / “When a workflow fails”: the person saving must be allowed to run the workflows they pick.
    const picked = new Set<string>();
    for (const n of next.nodes) {
      if (n.type === 'util.runWorkflow' && typeof (n.config as any)?.workflowId === 'string') picked.add((n.config as any).workflowId);
      if (n.type === 'trigger.workflowError') for (const w of ((n.config as any)?.workflowIds ?? []) as { workflowId?: string }[]) if (w?.workflowId) picked.add(w.workflowId);
    }
    for (const id of picked) {
      const target = id.trim() ? await repos.workflows.get(id.trim()) : null;
      if (id.trim() && (!target || !canRunWorkflow(user, target))) throw forbidden('A step picks a workflow you are not allowed to run');
    }
  }

  // List workflows visible to the current user.
  r.get('/', ah(async (req, res) => {
    const user = req.user!;
    let list: Workflow[];
    if (hasPermission(user, 'workflow.viewAll')) {
      list = await repos.workflows.listAll(LIST_LIMIT);
    } else {
      const parts = await Promise.all([
        repos.workflows.listByOwner(user.uid, LIST_LIMIT),
        repos.workflows.listSharedWith(user.uid, LIST_LIMIT),
        user.department && hasPermission(user, 'workflow.manageDepartment')
          ? repos.workflows.listByDepartment(user.department, LIST_LIMIT)
          : Promise.resolve([]),
      ]);
      const map = new Map<string, Workflow>();
      parts.flat().forEach((w) => map.set(w.workflowId, w));
      list = [...map.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    const search = String(req.query.search ?? '').trim().toLowerCase();
    const folderId = req.query.folderId as string | undefined;
    const tag = req.query.tag as string | undefined;
    const status = req.query.status as string | undefined;
    list = list.filter(
      (w) =>
        (!search || w.name.toLowerCase().includes(search) || w.description.toLowerCase().includes(search) || w.tags.some((t) => t.toLowerCase().includes(search))) &&
        (folderId === undefined || (folderId === 'none' ? !w.folderId : w.folderId === folderId)) &&
        (!tag || w.tags.includes(tag)) &&
        (!status || w.status === status),
    );
    // The list view does not need full definitions.
    res.json({
      items: list.map(({ draftDefinition, ...rest }) => ({ ...rest, nodeCount: draftDefinition.nodes.length, nodeTypes: [...new Set(draftDefinition.nodes.map((n) => n.type))] })),
    });
  }));

  r.post('/', ah(async (req, res) => {
    const user = req.user!;
    if (!hasPermission(user, 'workflow.create')) throw forbidden();
    const body = createWorkflowSchema.parse(req.body);
    // Department managers may only create workflows for their own department.
    const department = hasPermission(user, 'workflow.manageAll') ? body.department : user.department;
    const now = nowIso();
    const wf: Workflow = {
      workflowId: newId('wf'),
      name: body.name,
      description: body.description,
      folderId: body.folderId,
      ownerId: user.uid,
      department,
      status: 'inactive',
      tags: body.tags,
      sharedWith: [],
      draftDefinition: emptyDefinition(),
      publishedVersion: null,
      publishedVersionId: null,
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
    };
    await repos.workflows.create(wf);
    await ctx.audit({ actorId: user.uid, action: 'workflow.create', resourceType: 'workflow', resourceId: wf.workflowId, metadata: { name: wf.name } });
    res.status(201).json(wf);
  }));

  /**
   * POST /api/workflows/convert-n8n-node { node }  — for “Paste from n8n” on a step's JSON tab.
   * Accepts one n8n node (or n8n's copied { nodes: [...] }) and returns our step type + settings.
   */
  r.post('/convert-n8n-node', ah(async (req, res) => {
    if (!hasPermission(req.user!, 'workflow.create')) throw forbidden();
    const raw = req.body?.node;
    const list = Array.isArray(raw?.nodes) ? raw.nodes : Array.isArray(raw) ? raw : [raw];
    if (!list.length || !list.every((x: any) => x && typeof x.type === 'string' && typeof x.name === 'string')) {
      throw badRequest('Paste an n8n node: in n8n select the node, press Ctrl+C, and paste here');
    }
    let result;
    try {
      result = convertN8n({ name: 'paste', nodes: list.slice(0, 50), connections: raw?.connections ?? {} });
    } catch (err) {
      throw badRequest(`Could not read the n8n node: ${(err as Error).message}`);
    }
    const node = result.definition.nodes.find((x) => x.type !== 'util.unsupported') ?? result.definition.nodes[0];
    if (!node || node.type === 'util.unsupported') {
      throw badRequest(`This n8n node has no equivalent yet${result.report.unsupported[0] ? `: ${result.report.unsupported[0].reason}` : ''}`);
    }
    res.json({ type: node.type, name: node.name, config: node.config, warnings: result.report.warnings });
  }));

  /**
   * POST /api/workflows/import  { file: <parsed JSON>, folderId?, department? }
   * Accepts a Widebed export or an n8n workflow. Always creates a NEW inactive workflow
   * with the content as its draft, and returns a report of what was converted.
   */
  r.post('/import', ah(async (req, res) => {
    const user = req.user!;
    if (!hasPermission(user, 'workflow.create')) throw forbidden();
    const file = req.body?.file;
    let result;
    try {
      const format = detectFormat(file);
      result = format === 'widebed' ? importNative(file as ExportFile) : convertN8n(file);
    } catch (err) {
      if (err instanceof ImportError) throw badRequest(err.message);
      throw badRequest(`Could not read the file: ${(err as Error).message}`);
    }
    const definition = definitionSchema.parse(result.definition);
    const visible = await ctx.credentials.listVisible(user);
    const refs = detectFormat(file) === 'widebed' ? ((file as ExportFile).credentials ?? []) : [];
    relinkCredentials(definition, refs, visible, result.report, (type) => ctx.registry.get(type)?.descriptor.credentialProvider, (type) => credentialFields(ctx.registry.get(type)?.descriptor));
    // Templates: when there is exactly one usable connection of the right kind, pick it for the user.
    if (req.body.autoConnect === true) {
      for (const node of definition.nodes) {
        const d = ctx.registry.get(node.type)?.descriptor;
        const pick = (provider: string) => {
          const options = visible.filter((c) => c.provider === provider && c.status !== 'error' && c.status !== 'disabled');
          return options.length === 1 ? options[0]!.credentialId : null;
        };
        let open = false;
        let tried = false;
        if (d?.credentialProvider && !node.credentialId) {
          tried = true;
          node.credentialId = pick(d.credentialProvider);
          open ||= !node.credentialId;
        }
        for (const f of credentialFields(d)) {
          // Only fill connection fields the node really needs (an optional "Sign in with" stays empty).
          const needed = f.key === 'googleConnection' && Array.isArray(node.config.lookups) && node.config.lookups.length > 0;
          if (!needed || node.config[f.key]) continue;
          tried = true;
          const id = pick(f.provider);
          if (id) node.config = { ...node.config, [f.key]: id };
          else open = true;
        }
        if (tried && !open) result.report.needsCredential = result.report.needsCredential.filter((x) => x !== node.name);
      }
    }
    await checkDefinitionRights(user, definition, null);

    const now = nowIso();
    const wf: Workflow = {
      workflowId: newId('wf'),
      name: typeof req.body.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 120) : result.name,
      description: result.description,
      folderId: typeof req.body.folderId === 'string' ? req.body.folderId : null,
      ownerId: user.uid,
      department: hasPermission(user, 'workflow.manageAll') ? (req.body.department ?? null) : user.department,
      status: 'inactive',
      tags: [...new Set(result.tags)].slice(0, 20),
      sharedWith: [],
      draftDefinition: definition,
      publishedVersion: null,
      publishedVersionId: null,
      eventTriggers: [],
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
    };
    await repos.workflows.create(wf);
    await ctx.audit({ actorId: user.uid, action: 'workflow.import', resourceType: 'workflow', resourceId: wf.workflowId, metadata: { source: result.report.source, nodes: definition.nodes.length, unsupported: result.report.unsupported.length } });
    res.status(201).json({ workflow: { workflowId: wf.workflowId, name: wf.name }, report: result.report, issues: validateWorkflow(definition, ctx.registry) });
  }));

  // GET /api/workflows/:id/export — downloads the draft as a portable JSON file (no secrets).
  r.get('/:id/export', ah(async (req, res) => {
    const wf = await load(req);
    const file = exportWorkflow(wf, await listAllCredentials(repos));
    const slug = wf.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'workflow';
    await ctx.audit({ actorId: req.user!.uid, action: 'workflow.export', resourceType: 'workflow', resourceId: wf.workflowId });
    res.setHeader('Content-Disposition', `attachment; filename="${slug}.widebed.json"`);
    res.json(file);
  }));

  r.get('/:id', ah(async (req, res) => {
    const wf = await load(req);
    res.json({ ...wf, permissions: { edit: canEditWorkflow(req.user!, wf), run: canRunWorkflow(req.user!, wf), publish: canPublishWorkflow(req.user!, wf) } });
  }));

  r.patch('/:id', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    const patch = updateWorkflowSchema.parse(req.body);
    if (patch.department !== undefined && !hasPermission(req.user!, 'workflow.manageAll')) {
      throw forbidden('Only administrators can move workflows between departments');
    }
    if (patch.sharedWith) {
      // Keep only real, active people (and never the owner).
      const active = new Set((await repos.users.list(500)).filter((u) => u.status === 'active').map((u) => u.uid));
      const unknown = patch.sharedWith.filter((uid) => !active.has(uid));
      if (unknown.length) throw badRequest('Some of the people picked no longer have access');
      patch.sharedWith = [...new Set(patch.sharedWith)].filter((uid) => uid !== wf.ownerId);
      const added = patch.sharedWith.filter((uid) => !wf.sharedWith.includes(uid));
      const removed = wf.sharedWith.filter((uid) => !patch.sharedWith!.includes(uid));
      if (added.length || removed.length) {
        await ctx.audit({ actorId: req.user!.uid, action: 'workflow.share', resourceType: 'workflow', resourceId: wf.workflowId, metadata: { added, removed } });
      }
    }
    await repos.workflows.update(wf.workflowId, { ...patch, updatedAt: nowIso() });
    await ctx.audit({ actorId: req.user!.uid, action: 'workflow.update', resourceType: 'workflow', resourceId: wf.workflowId, metadata: { fields: Object.keys(patch) } });
    res.json(await repos.workflows.get(wf.workflowId));
  }));

  // Save the draft. Published versions are untouched.
  r.put('/:id/draft', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    const definition = definitionSchema.parse(req.body.definition);
    await checkDefinitionRights(req.user!, definition, wf.draftDefinition);
    const issues = validateWorkflow(definition, ctx.registry);
    const updatedAt = nowIso();
    await repos.workflows.update(wf.workflowId, { draftDefinition: definition, updatedAt, draftUpdatedAt: updatedAt });
    res.json({ updatedAt, issues });
  }));

  r.post('/:id/validate', ah(async (req, res) => {
    const wf = await load(req);
    const def = req.body?.definition ? definitionSchema.parse(req.body.definition) : wf.draftDefinition;
    res.json({ issues: validateWorkflow(def, ctx.registry) });
  }));

  r.post('/:id/duplicate', ah(async (req, res) => {
    const src = await load(req);
    if (!hasPermission(req.user!, 'workflow.create')) throw forbidden();
    const now = nowIso();
    const copy: Workflow = {
      ...src,
      workflowId: newId('wf'),
      name: `${src.name} (copy)`.slice(0, 120),
      ownerId: req.user!.uid,
      status: 'inactive',
      sharedWith: [],
      publishedVersion: null,
      publishedVersionId: null,
      publishedAt: null,
      eventTriggers: [],
      createdAt: now,
      updatedAt: now,
    };
    await checkDefinitionRights(req.user!, src.draftDefinition, null);
    await repos.workflows.create(copy);
    await ctx.audit({ actorId: req.user!.uid, action: 'workflow.duplicate', resourceType: 'workflow', resourceId: copy.workflowId, metadata: { from: src.workflowId } });
    res.status(201).json(copy);
  }));

  r.delete('/:id', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    await ctx.scheduler.sync(wf.workflowId, null);
    await ctx.webhooks.deleteForWorkflow(wf.workflowId);
    await repos.versions.deleteByWorkflow(wf.workflowId);
    await repos.workflows.delete(wf.workflowId);
    await ctx.audit({ actorId: req.user!.uid, action: 'workflow.delete', resourceType: 'workflow', resourceId: wf.workflowId, metadata: { name: wf.name } });
    res.status(204).end();
  }));

  // Publish = freeze the current draft into an immutable version snapshot.
  r.post('/:id/publish', ah(async (req, res) => {
    const wf = await load(req, 'publish');
    const issues = validateWorkflow(wf.draftDefinition, ctx.registry);
    const errors = issues.filter((i) => i.severity === 'error');
    if (errors.length) throw unprocessable('Fix the workflow errors before publishing', errors);
    // Re-check rights at publish time too (the draft may have been saved by someone else).
    const live = wf.publishedVersionId ? await repos.versions.get(wf.publishedVersionId) : null;
    await checkDefinitionRights(req.user!, wf.draftDefinition, live ? { schemaVersion: 1, nodes: live.nodes, connections: live.connections } : null);
    const user = req.user!;
    const version = await repos.workflows.publish(wf.workflowId, (n, current) => ({
      versionId: `${current.workflowId}_v${n}`,
      workflowId: current.workflowId,
      versionNumber: n,
      nodes: current.draftDefinition.nodes,
      connections: current.draftDefinition.connections,
      settings: current.draftDefinition.settings ?? {},
      publishedBy: user.uid,
      publishedAt: nowIso(),
    }));
    const issuedWebhooks = await ctx.webhooks.syncForVersion(version);
    await repos.workflows.update(wf.workflowId, { eventTriggers: eventNamesOf(version) });
    if (wf.status === 'active') await ctx.scheduler.sync(wf.workflowId, version);
    await ctx.audit({ actorId: user.uid, action: 'workflow.publish', resourceType: 'workflow', resourceId: wf.workflowId, metadata: { version: version.versionNumber } });
    res.json({ version, issuedWebhooks, warnings: issues.filter((i) => i.severity === 'warning') });
  }));

  r.post('/:id/activate', ah(async (req, res) => {
    const wf = await load(req, 'publish');
    if (!wf.publishedVersionId) throw unprocessable('Publish the workflow before activating it');
    await repos.workflows.update(wf.workflowId, { status: 'active', updatedAt: nowIso() });
    await ctx.scheduler.sync(wf.workflowId, await repos.versions.get(wf.publishedVersionId));
    await ctx.audit({ actorId: req.user!.uid, action: 'workflow.activate', resourceType: 'workflow', resourceId: wf.workflowId });
    res.json({ status: 'active' });
  }));

  r.post('/:id/deactivate', ah(async (req, res) => {
    const wf = await load(req, 'publish');
    await repos.workflows.update(wf.workflowId, { status: 'inactive', updatedAt: nowIso() });
    await ctx.scheduler.sync(wf.workflowId, null);
    await ctx.audit({ actorId: req.user!.uid, action: 'workflow.deactivate', resourceType: 'workflow', resourceId: wf.workflowId });
    res.json({ status: 'inactive' });
  }));

  r.get('/:id/versions', ah(async (req, res) => {
    const wf = await load(req);
    const versions = await repos.versions.listByWorkflow(wf.workflowId, 100);
    res.json({ items: versions.map(({ nodes, connections, settings, ...meta }) => ({ ...meta, nodeCount: nodes.length })) });
  }));

  r.get('/:id/versions/:n', ah(async (req, res) => {
    const wf = await load(req);
    const n = Number(req.params.n);
    if (!Number.isInteger(n) || n < 1) throw badRequest('Invalid version number');
    const v = await repos.versions.get(`${wf.workflowId}_v${n}`);
    if (!v) throw notFound('Version not found');
    res.json(v);
  }));

  // Restore a version into the draft (does not change what is published).
  r.post('/:id/versions/:n/restore', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    const v = await repos.versions.get(`${wf.workflowId}_v${Number(req.params.n)}`);
    if (!v) throw notFound('Version not found');
    const now = nowIso();
    await repos.workflows.update(wf.workflowId, {
      draftDefinition: { schemaVersion: 1, nodes: v.nodes, connections: v.connections, settings: v.settings ?? {} },
      updatedAt: now,
      draftUpdatedAt: now,
    });
    res.json({ ok: true });
  }));

  // Run the whole workflow (draft = test run from the editor).
  r.post('/:id/run', ah(async (req, res) => {
    const body = runSchema.parse(req.body ?? {});
    // A preview never runs the live version: that would send for real.
    if (body.preview && body.mode !== 'draft') throw badRequest('Preview runs the draft only (mode "draft").');
    const wf = await load(req, body.mode === 'draft' ? 'edit' : 'run');
    const result = await ctx.executions.start({
      workflow: wf,
      mode: body.mode,
      triggerType: 'manual',
      triggerNodeId: body.triggerNodeId,
      triggerItems: body.mode === 'draft' ? testItems(wf.draftDefinition, body.triggerNodeId, body.payload) : payloadToItems(body.payload),
      initiatedBy: req.user!.uid,
      safeTest: body.mode !== 'draft' ? null : body.preview ? { emailTo: req.user!.email?.trim() || 'preview@example.invalid', dryRun: true } : safeTestFor(req, body.safeTest),
    });
    res.status(202).json(result);
  }));

  // Test one node: runs the draft from the trigger up to (and including) this node.
  r.post('/:id/nodes/:nodeId/test', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    const body = runSchema.parse(req.body ?? {});
    if (!wf.draftDefinition.nodes.some((n) => n.id === req.params.nodeId)) throw notFound('Node not found in the saved draft. Save first.');
    const result = await ctx.executions.start({
      workflow: wf,
      mode: 'draft',
      triggerType: 'manual',
      triggerNodeId: body.triggerNodeId,
      triggerItems: testItems(wf.draftDefinition, body.triggerNodeId, body.payload),
      initiatedBy: req.user!.uid,
      untilNodeId: req.params.nodeId,
      safeTest: safeTestFor(req, body.safeTest),
    });
    res.status(202).json(result);
  }));

  /** The newest of the last 10 runs that reached this step (or the newest run, when none did). */
  async function latestRunWith(workflowId: string, nodeId: string) {
    const runs = (await repos.executions.list({ workflowId }, 10)).items;
    let chosen: { id: string; steps: Awaited<ReturnType<typeof repos.executions.listSteps>> } | null = null;
    for (const run of runs) {
      const steps = await repos.executions.listSteps(run.executionId);
      if (!chosen) chosen = { id: run.executionId, steps };
      if (steps.some((st) => st.nodeId === nodeId)) {
        chosen = { id: run.executionId, steps };
        break;
      }
    }
    return chosen;
  }

  /**
   * GET /api/workflows/:id/available-fields?nodeId=
   * The fields this step received in the last run, as insert buttons (“Guest name” → {{ $json.guestName }}).
   */
  r.get('/:id/available-fields', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    const nodeId = z.string().min(1).max(200).parse(req.query.nodeId);
    const chosen = await latestRunWith(wf.workflowId, nodeId);
    const target = chosen?.steps.find((st) => st.nodeId === nodeId);
    const first = (v: unknown) => (Array.isArray(v) ? (v.find((x) => x && typeof x === 'object') as Record<string, unknown> | undefined) : undefined);
    let item = first(target?.inputData);
    // The step did not run yet: offer what the step before it put out (when there is exactly one).
    if (!item && chosen) {
      const before = wf.draftDefinition.connections.filter((c) => c.target === nodeId).map((c) => c.source);
      const prev = before.length === 1 ? chosen.steps.find((st) => st.nodeId === before[0] && st.status === 'success') : undefined;
      const out = prev?.outputData as Record<string, unknown> | undefined;
      item = first(out && !Array.isArray(out) ? out.main ?? Object.values(out).find(Array.isArray) : out);
    }
    res.json({ fromRun: !!item, executionId: chosen?.id ?? null, fields: dataChips(item) });
  }));

  /**
   * GET /api/workflows/:id/publish-check
   * What the publish checklist needs from the server: the newest test run and when the draft's schedules run next.
   */
  r.get('/:id/publish-check', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    const recent = (await repos.executions.list({ workflowId: wf.workflowId }, 50)).items;
    const test = recent.filter((e) => e.isTestRun).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
    const now = Date.now();
    const schedules = wf.draftDefinition.nodes
      .filter((n) => n.type === 'trigger.schedule' && !n.disabled)
      .map((n): { nodeId: string; nodeName: string; description: string | null; timezone: string | null; nextRunAt: string | null } => {
        const cfg = scheduleTriggerSchema.safeParse(n.config ?? {});
        if (!cfg.success) return { nodeId: n.id, nodeName: n.name, description: null, timezone: null, nextRunAt: null };
        let at: number | null = null;
        try {
          at = nextRun(cfg.data, now);
        } catch {
          at = null;
        }
        return { nodeId: n.id, nodeName: n.name, description: describeSchedule(cfg.data), timezone: cfg.data.timezone, nextRunAt: at === null ? null : new Date(at).toISOString() };
      });
    res.json({
      // Only real draft edits count; renaming, sharing or switching on/off do not.
      draftSavedAt: wf.draftUpdatedAt ?? wf.updatedAt,
      status: wf.status,
      publishedVersion: wf.publishedVersion,
      lastTest: test
        ? { executionId: test.executionId, status: test.status, createdAt: test.createdAt, startedAt: test.startedAt, summary: test.summary ?? test.errorSummary ?? null, safeTest: !!test.safeTest }
        : null,
      schedules,
    });
  }));

  /**
   * POST /api/workflows/:id/preview-expression { nodeId, value }
   * Works out a field's {{ formulas }} with the data of this workflow's latest run, so the editor
   * can show “Preview from the last run”. Read-only: nothing runs, nothing is saved.
   */
  r.post('/:id/preview-expression', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    const body = z.object({ nodeId: z.string().max(200), value: z.string().max(20_000) }).parse(req.body ?? {});
    const chosen = await latestRunWith(wf.workflowId, body.nodeId);
    const listOf = (out: unknown): Record<string, unknown>[] => {
      const main = out && typeof out === 'object' && !Array.isArray(out) ? (out as Record<string, unknown>).main ?? Object.values(out as object).find(Array.isArray) : out;
      return Array.isArray(main) ? (main.filter((x) => x && typeof x === 'object') as Record<string, unknown>[]) : [];
    };
    const nodes: Record<string, Record<string, unknown> | undefined> = {};
    const all: Record<string, Record<string, unknown>[]> = {};
    for (const st of chosen?.steps ?? []) {
      if (st.status !== 'success') continue;
      const items = listOf(st.outputData);
      nodes[st.nodeId] = nodes[st.nodeName] = items[0];
      all[st.nodeId] = all[st.nodeName] = items;
    }
    const target = chosen?.steps.find((st) => st.nodeId === body.nodeId);
    const input = Array.isArray(target?.inputData) ? (target!.inputData as Record<string, unknown>[])[0] : undefined;
    const trigger = chosen?.steps[0] ? listOf(chosen.steps[0].outputData)[0] : undefined;
    try {
      const value = resolveValue(body.value, {
        item: { json: (input ?? trigger ?? {}) as Record<string, unknown> },
        itemIndex: 0,
        nodes,
        allItems: (n) => all[n],
        trigger,
        executionId: chosen?.id ?? 'preview',
        workflowId: wf.workflowId,
      });
      res.json({ ok: true, value, executionId: chosen?.id ?? null, fromRun: !!chosen });
    } catch (err) {
      res.json({ ok: false, error: (err as Error).message, executionId: chosen?.id ?? null, fromRun: !!chosen });
    }
  }));

  r.get('/:id/webhooks', ah(async (req, res) => {
    const wf = await load(req, 'edit');
    const list = await repos.webhooks.listByWorkflow(wf.workflowId);
    // Editors see the URL and signing secret (decrypted here). Never token hashes.
    res.json({
      items: list.map((w) => {
        const shown = ctx.webhooks.reveal(w);
        return { webhookId: w.webhookId, nodeId: w.nodeId, status: w.status, createdAt: w.createdAt, url: shown?.url ?? null, signingSecret: shown?.signingSecret ?? null };
      }),
    });
  }));

  r.post('/:id/webhooks/:nodeId/rotate', ah(async (req, res) => {
    const wf = await load(req, 'publish');
    if (!wf.publishedVersionId) throw unprocessable('Publish the workflow first');
    const version = await repos.versions.get(wf.publishedVersionId);
    if (!version?.nodes.some((n) => n.id === req.params.nodeId && n.type === 'trigger.webhook')) {
      throw notFound('No webhook trigger with this id in the published version');
    }
    const issued = await ctx.webhooks.rotate(wf.workflowId, req.params.nodeId);
    await ctx.audit({ actorId: req.user!.uid, action: 'webhook.rotate', resourceType: 'workflow', resourceId: wf.workflowId, metadata: { nodeId: req.params.nodeId } });
    res.json(issued);
  }));

  return r;
}
