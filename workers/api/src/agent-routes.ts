/**
 * Phase 5: Shared REST Route Handler for Agent Collaboration endpoints.
 * Mounted under `/v1` in workers/api and under `/api` in workers/console so
 * CLI, local stdio MCP, Remote MCP, external agents, and Console UI all share
 * identical auth, scope enforcement, audit logging, and business logic.
 */

import {
  authenticateRequest, assertScope, authorizeSiteCaller, recordAgentAudit,
  type AuthEnv,
} from './auth';
import {
  mintAgentKey, toPublicAgentKey, AGENT_KEY_PRESETS, type AgentApiKeyRow,
} from '../../../shared/agent-keys';
import { executeReadonlySql, getSchemaCatalog } from './sql-sandbox';
import {
  getSiteDiagnosisBundle,
  listOptimizationItems,
  createOptimizationItem,
  updateOptimizationItem,
  verifyOptimizationItem,
  buildAgentDiagnosisPacket,
  dispatchHandoffWebhook,
  listAlertRules,
  upsertAlertRule,
  sendTestAlert,
  onboardSiteForAgent,
  verifySiteIngestion,
  validateWebhookUrl,
  type OptimizationItemRow,
  type AlertRuleRow,
} from './agent-collab';
import {
  listSiteMemos,
  createSiteMemo,
  updateSiteMemo,
  deleteSiteMemo,
} from './site-memos';
import {
  parseLifecycleTarget,
  setSiteLifecycleStatus,
} from './site-lifecycle';
import {
  getRoadmapsOverview,
  getSiteRoadmap,
  upsertSiteRoadmapProfile,
  createRoadmapStep,
  updateRoadmapStep,
  reorderRoadmapSteps,
  deleteRoadmapStep,
} from './site-roadmaps';
import { ApiError } from './queries';

export interface AgentRouteEnv extends AuthEnv {
  SITE_CONFIG?: KVNamespace;
  ASSETS?: Fetcher;
  INGEST_HOST?: string;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const v = await request.json();
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    throw new ApiError(400, 'bad json');
  }
}

function randId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return `${prefix}_${s}`;
}

export async function handleAgentRoutes(
  request: Request,
  env: AgentRouteEnv,
  prefix: '/api' | '/v1',
  url: URL,
  now: number = Date.now(),
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith(prefix + '/')) return null;
  const sub = path.slice(prefix.length); // starts with '/'
  const db = env.DB;

  // -------------------------------------------------------------------------
  // 1. Scoped Agent API Keys (`/agent/keys`, `/agent/keys/:id`)
  // -------------------------------------------------------------------------
  const keyMatch = sub.match(/^\/agent\/keys(?:\/([A-Za-z0-9_-]{4,40}))?$/);
  if (keyMatch) {
    const keyId = keyMatch[1];
    const caller = await authenticateRequest(request, env, now);
    assertScope(caller, 'admin');
    const ownerId = caller.ownerId || 'admin';

    if (request.method === 'GET' && !keyId) {
      try {
        const rows = await db
          .prepare(
            `SELECT id, owner_id, name, key_prefix, scopes_json, site_ids_json, last_used_at, expires_at, revoked_at, created_at
             FROM agent_api_keys WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100`,
          )
          .bind(ownerId)
          .all<Omit<AgentApiKeyRow, 'key_hash'>>();
        return json({
          keys: rows.results.map(toPublicAgentKey),
          presets: AGENT_KEY_PRESETS,
        });
      } catch {
        return json({ keys: [], presets: AGENT_KEY_PRESETS });
      }
    }

    if (request.method === 'POST' && !keyId) {
      const body = await readJsonBody(request);
      const scopesInput = body.preset && typeof body.preset === 'string' && AGENT_KEY_PRESETS[body.preset]
        ? AGENT_KEY_PRESETS[body.preset]
        : (body.scopes ?? ['read']);

      // Validate explicit site_ids belong to this owner
      let siteIdsInput: unknown = body.site_ids ?? body.site_id ?? null;
      if (siteIdsInput && siteIdsInput !== '*') {
        const arr = Array.isArray(siteIdsInput) ? siteIdsInput : [siteIdsInput];
        const clean = arr.map((x) => String(x).trim()).filter((x) => x && x !== '*');
        if (clean.length > 0) {
          for (const sid of clean) {
            const own = await db.prepare('SELECT 1 AS ok FROM sites WHERE site_id = ? AND owner_id = ?')
              .bind(sid, ownerId).first<{ ok: number }>();
            if (!own) throw new ApiError(403, `not your site: ${sid}`);
          }
          siteIdsInput = clean;
        } else {
          siteIdsInput = null;
        }
      }

      let expiresAt: number | null = null;
      if (typeof body.expires_in_days === 'number' && body.expires_in_days > 0) {
        expiresAt = now + Math.min(body.expires_in_days, 3650) * 86_400_000;
      } else if (typeof body.expires_at === 'number' && body.expires_at > now) {
        expiresAt = body.expires_at;
      }

      const { plaintext, row, publicView } = await mintAgentKey({
        ownerId,
        name: String(body.name ?? 'Agent Key'),
        scopes: scopesInput,
        siteIds: siteIdsInput,
        expiresAt,
        now,
      });

      await db
        .prepare(
          `INSERT INTO agent_api_keys (
            id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.id, row.owner_id, row.name, row.key_prefix, row.key_hash,
          row.scopes_json, row.site_ids_json, row.expires_at, row.created_at,
        )
        .run();

      await recordAgentAudit(db, caller, 'api:create_agent_key', null, `created key "${row.name}" (${row.key_prefix}…) scopes=${row.scopes_json}`, 'ok', now);
      return json({ key: plaintext, ...publicView }, 201);
    }

    if (request.method === 'DELETE' && keyId) {
      const r = await db
        .prepare('UPDATE agent_api_keys SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL')
        .bind(now, keyId, ownerId)
        .run();
      await recordAgentAudit(db, caller, 'api:revoke_agent_key', null, `revoked key ${keyId}`, 'ok', now);
      return json({ ok: true, revoked: r.meta.changes ?? 0 });
    }

    return json({ error: 'method not allowed' }, 405);
  }

  // -------------------------------------------------------------------------
  // 2. Agent Audit Log (`/agent/audit`)
  // -------------------------------------------------------------------------
  if (sub === '/agent/audit' && request.method === 'GET') {
    const caller = await authenticateRequest(request, env, now);
    assertScope(caller, 'read');
    const siteId = url.searchParams.get('site_id');
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1), 200);
    if (siteId) await authorizeSiteCaller(db, caller, siteId, 'read');
    try {
      const where: string[] = [];
      const binds: unknown[] = [];
      if (siteId) { where.push('site_id = ?'); binds.push(siteId); }
      const sql = `SELECT id, key_id, key_name, action, site_id, summary, status, created_at
                   FROM agent_audit_log${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
                   ORDER BY created_at DESC LIMIT ?`;
      const rows = await db.prepare(sql).bind(...binds, limit).all();
      return json({ entries: rows.results });
    } catch {
      return json({ entries: [] });
    }
  }

  // -------------------------------------------------------------------------
  // 3. Agent Handoff Webhooks (`/agent/handoff-webhooks`)
  // -------------------------------------------------------------------------
  const hwMatch = sub.match(/^\/agent\/handoff-webhooks(?:\/([A-Za-z0-9_-]{4,40}))?$/);
  if (hwMatch) {
    const whId = hwMatch[1];
    const caller = await authenticateRequest(request, env, now);
    const ownerId = caller.ownerId || 'admin';

    if (request.method === 'GET' && !whId) {
      assertScope(caller, 'read');
      try {
        const rows = await db
          .prepare(
            `SELECT id, name, webhook_url, webhook_format, CASE WHEN auth_header IS NOT NULL AND auth_header != '' THEN 1 ELSE 0 END AS has_auth, enabled, created_at, updated_at
             FROM agent_handoff_webhooks WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 30`,
          )
          .bind(ownerId)
          .all();
        return json({ webhooks: rows.results });
      } catch {
        return json({ webhooks: [] });
      }
    }

    if (request.method === 'POST' && !whId) {
      assertScope(caller, 'webhooks');
      const body = await readJsonBody(request);
      const name = String(body.name ?? 'Orca Handoff Webhook').trim().slice(0, 80) || 'Handoff Webhook';
      const webhookUrl = validateWebhookUrl(String(body.webhook_url ?? ''));
      const fmt = ['orca', 'generic', 'slack', 'feishu', 'telegram'].includes(String(body.webhook_format ?? 'orca'))
        ? String(body.webhook_format)
        : 'orca';
      const authHeader = typeof body.auth_header === 'string' && body.auth_header.trim()
        ? body.auth_header.trim().slice(0, 300)
        : null;
      const enabled = body.enabled === false || body.enabled === 0 ? 0 : 1;
      const id = typeof body.id === 'string' && /^hwh_[A-Za-z0-9_-]{4,32}$/.test(body.id)
        ? body.id
        : randId('hwh');

      await db
        .prepare(
          `INSERT INTO agent_handoff_webhooks (id, owner_id, name, webhook_url, webhook_format, auth_header, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             webhook_url = excluded.webhook_url,
             webhook_format = excluded.webhook_format,
             auth_header = COALESCE(excluded.auth_header, agent_handoff_webhooks.auth_header),
             enabled = excluded.enabled,
             updated_at = excluded.updated_at`,
        )
        .bind(id, ownerId, name, webhookUrl, fmt, authHeader, enabled, now, now)
        .run();

      await recordAgentAudit(db, caller, 'api:upsert_handoff_webhook', null, `saved handoff webhook "${name}" (${fmt})`, 'ok', now);
      return json({ id, name, webhook_url: webhookUrl, webhook_format: fmt, enabled: !!enabled, updated_at: now }, 201);
    }

    if (request.method === 'DELETE' && whId) {
      assertScope(caller, 'webhooks');
      await db.prepare('DELETE FROM agent_handoff_webhooks WHERE id = ? AND owner_id = ?').bind(whId, ownerId).run();
      await recordAgentAudit(db, caller, 'api:delete_handoff_webhook', null, `deleted handoff webhook ${whId}`, 'ok', now);
      return json({ ok: true });
    }

    return json({ error: 'method not allowed' }, 405);
  }

  // -------------------------------------------------------------------------
  // 4. Agent Site Onboarding Kit (`/agent/onboard-site`)
  // -------------------------------------------------------------------------
  if (sub === '/agent/onboard-site' && request.method === 'POST') {
    const caller = await authenticateRequest(request, env, now);
    const body = await readJsonBody(request);
    // Allow generating onboarding prompt for an existing site with `read` scope if `site_id` is passed;
    // creating a new site requires `write_sites`.
    const isExistingOnly = typeof body.site_id === 'string' && body.site_id.trim().length > 0;
    if (isExistingOnly) {
      await authorizeSiteCaller(db, caller, String(body.site_id).trim(), 'read');
    } else {
      assertScope(caller, 'write_sites');
    }
    const ownerId = caller.ownerId || 'admin';
    const ingestHost = env.INGEST_HOST || url.hostname.replace(/^(www|console|analytics|api)\./, 'in.');
    const spec = await onboardSiteForAgent(db, ownerId, body, {
      consoleOrigin: url.origin,
      ingestHost,
      siteConfigKv: env.SITE_CONFIG,
    }, now);
    if (spec.created) {
      await recordAgentAudit(db, caller, 'api:onboard_site', spec.site_id, `created site "${spec.name}" (${spec.domains.join(', ')})`, 'ok', now);
    }
    return json(spec, spec.created ? 201 : 200);
  }

  // -------------------------------------------------------------------------
  // 5. Proactive Alert Rules & Deliveries (`/alert-rules`, `/alert-deliveries`)
  // -------------------------------------------------------------------------
  const alertRuleMatch = sub.match(/^\/alert-rules(?:\/([A-Za-z0-9_-]{4,40})(?:\/(test))?)?$/);
  if (alertRuleMatch) {
    const [, ruleId, action] = alertRuleMatch;
    const caller = await authenticateRequest(request, env, now);
    const ownerId = caller.ownerId || 'admin';

    if (request.method === 'GET' && !ruleId) {
      assertScope(caller, 'read');
      return json(await listAlertRules(db, caller.ownerId, caller.siteIds));
    }

    if (request.method === 'POST' && !ruleId) {
      assertScope(caller, 'webhooks');
      const body = await readJsonBody(request);
      const targetSite = String(body.site_id ?? '*').trim() || '*';
      if (targetSite !== '*') {
        await authorizeSiteCaller(db, caller, targetSite, 'webhooks');
      } else if (caller.siteIds !== null) {
        throw new ApiError(403, 'site-restricted key cannot create wildcard (*) alert rules');
      }
      const saved = await upsertAlertRule(db, ownerId, body, now);
      await recordAgentAudit(db, caller, 'api:upsert_alert_rule', saved.site_id === '*' ? null : saved.site_id, `rule "${saved.name}" (${saved.rule_type})`, 'ok', now);
      return json(saved, 201);
    }

    if (request.method === 'DELETE' && ruleId && !action) {
      assertScope(caller, 'webhooks');
      await db.prepare('DELETE FROM alert_rules WHERE id = ? AND owner_id = ?').bind(ruleId, ownerId).run();
      await recordAgentAudit(db, caller, 'api:delete_alert_rule', null, `deleted rule ${ruleId}`, 'ok', now);
      return json({ ok: true });
    }

    if (request.method === 'POST' && ruleId && action === 'test') {
      assertScope(caller, 'webhooks');
      const rule = await db
        .prepare('SELECT * FROM alert_rules WHERE id = ? AND owner_id = ?')
        .bind(ruleId, ownerId)
        .first<AlertRuleRow>();
      if (!rule) throw new ApiError(404, 'alert rule not found');
      const res = await sendTestAlert(db, rule, url.origin, now);
      await recordAgentAudit(db, caller, 'api:test_alert_rule', rule.site_id === '*' ? null : rule.site_id, `test rule ${rule.id} → HTTP ${res.http_status}`, res.ok ? 'ok' : 'error', now);
      return json(res);
    }

    return json({ error: 'method not allowed' }, 405);
  }

  if (sub === '/alert-deliveries' && request.method === 'GET') {
    const caller = await authenticateRequest(request, env, now);
    assertScope(caller, 'read');
    const ruleId = url.searchParams.get('rule_id');
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '40', 10) || 40, 1), 150);
    try {
      const where: string[] = [];
      const binds: unknown[] = [];
      if (ruleId) { where.push('rule_id = ?'); binds.push(ruleId); }
      const rows = await db
        .prepare(
          `SELECT id, rule_id, site_id, rule_type, severity, title, summary, http_status, ok, created_at
           FROM alert_deliveries${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
           ORDER BY created_at DESC LIMIT ?`,
        )
        .bind(...binds, limit)
        .all();
      return json({ deliveries: rows.results });
    } catch {
      return json({ deliveries: [] });
    }
  }

  // -------------------------------------------------------------------------
  // 6. Site-scoped Agent Collaboration Routes
  // -------------------------------------------------------------------------
  // 6a. 1-call Diagnosis Bundle
  const diagMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/diagnosis-bundle$/);
  if (diagMatch && request.method === 'GET') {
    const siteId = diagMatch[1];
    const caller = await authenticateRequest(request, env, now);
    await authorizeSiteCaller(db, caller, siteId, 'read');
    return json(await getSiteDiagnosisBundle(db, siteId, url.searchParams.get('period') ?? '7d', now));
  }

  // 6b. Read-only SQL Sandbox & Schema Catalog
  const sqlSchemaMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/sql-schema$/);
  if (sqlSchemaMatch && request.method === 'GET') {
    const siteId = sqlSchemaMatch[1];
    const caller = await authenticateRequest(request, env, now);
    await authorizeSiteCaller(db, caller, siteId, 'read');
    return json(await getSchemaCatalog(db, siteId));
  }

  const sqlQueryMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/query-sql$/);
  if (sqlQueryMatch && request.method === 'POST') {
    const siteId = sqlQueryMatch[1];
    const caller = await authenticateRequest(request, env, now);
    try {
      await authorizeSiteCaller(db, caller, siteId, 'sql');
    } catch (err) {
      await recordAgentAudit(db, caller, 'api:query_sql', siteId, `denied: ${err instanceof Error ? err.message : 'forbidden'}`, 'denied', now);
      throw err;
    }
    const body = await readJsonBody(request);
    const sql = String(body.sql ?? '');
    const limit = typeof body.limit === 'number' ? body.limit : undefined;
    try {
      const res = await executeReadonlySql(db, siteId, sql, limit);
      await recordAgentAudit(db, caller, 'api:query_sql', siteId, `${res.row_count} rows (${res.elapsed_ms}ms): ${sql.slice(0, 200)}`, 'ok', now);
      return json(res);
    } catch (err) {
      await recordAgentAudit(db, caller, 'api:query_sql', siteId, `rejected: ${err instanceof Error ? err.message : String(err)} | ${sql.slice(0, 140)}`, 'error', now);
      throw err;
    }
  }

  // 6c. Ingestion Self-Verification
  const verifyIngMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/verify-ingestion$/);
  if (verifyIngMatch && (request.method === 'POST' || request.method === 'GET')) {
    const siteId = verifyIngMatch[1];
    const caller = await authenticateRequest(request, env, now);
    await authorizeSiteCaller(db, caller, siteId, 'read');
    const body = request.method === 'POST' ? await readJsonBody(request).catch(() => ({} as Record<string, unknown>)) : {};
    const minutes = Number(body.minutes ?? url.searchParams.get('minutes') ?? 60);
    const pathFilter = (body.path ?? url.searchParams.get('path')) as string | null;
    const eventFilter = (body.event_name ?? url.searchParams.get('event_name')) as string | null;
    const tagFilter = (body.test_tag ?? url.searchParams.get('test_tag')) as string | null;
    const sdkFetcher = env.ASSETS
      ? (input: string | URL | Request, init?: RequestInit) => env.ASSETS!.fetch(new Request(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input, init))
      : fetch;
    return json(await verifySiteIngestion(db, siteId, {
      minutes,
      path: pathFilter,
      event_name: eventFilter,
      test_tag: tagFilter,
      consoleOrigin: url.origin,
      checkSdk: body.check_sdk === true,
    }, now, sdkFetcher));
  }

  // 6d. Optimization Ledger + Handoff + Verification Loop
  const optMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/optimizations(?:\/([A-Za-z0-9_-]{4,40})(?:\/(handoff|verify))?)?$/);
  if (optMatch) {
    const [, siteId, optId, action] = optMatch;
    const caller = await authenticateRequest(request, env, now);

    if (request.method === 'GET' && !optId) {
      await authorizeSiteCaller(db, caller, siteId, 'read');
      return json(await listOptimizationItems(db, siteId, {
        status: url.searchParams.get('status'),
        limit: parseInt(url.searchParams.get('limit') ?? '50', 10) || 50,
      }));
    }

    if (request.method === 'POST' && !optId) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const item = await createOptimizationItem(db, siteId, body, now);
      await recordAgentAudit(db, caller, 'api:create_optimization', siteId, `${item.id}: ${item.title}`, 'ok', now);
      const packet = body.include_packet ? await buildAgentDiagnosisPacket(db, siteId, item, url.origin, now) : undefined;
      return json(packet ? { item, packet } : item, 201);
    }

    if ((request.method === 'PATCH' || request.method === 'PUT') && optId && !action) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const updated = await updateOptimizationItem(db, siteId, optId, body, now);
      await recordAgentAudit(db, caller, 'api:update_optimization', siteId, `${optId} → ${updated.status}`, 'ok', now);
      return json(updated);
    }

    if (request.method === 'DELETE' && optId && !action) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      await db.prepare('DELETE FROM optimization_items WHERE id = ? AND site_id = ?').bind(optId, siteId).run();
      await recordAgentAudit(db, caller, 'api:delete_optimization', siteId, `deleted ${optId}`, 'ok', now);
      return json({ ok: true });
    }

    if (request.method === 'POST' && optId && action === 'handoff') {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request).catch(() => ({} as Record<string, unknown>));
      const item = await db
        .prepare('SELECT * FROM optimization_items WHERE id = ? AND site_id = ?')
        .bind(optId, siteId)
        .first<OptimizationItemRow>();
      if (!item) throw new ApiError(404, 'optimization item not found');

      if (body.dispatch_webhook) {
        const res = await dispatchHandoffWebhook(
          db, caller.ownerId || 'admin', siteId, item, url.origin,
          typeof body.webhook_id === 'string' ? body.webhook_id : null,
          now,
        );
        await recordAgentAudit(db, caller, 'api:handoff_webhook', siteId, `dispatched ${optId} → ${res.webhook_name} (HTTP ${res.http_status})`, res.ok ? 'ok' : 'error', now);
        return json(res);
      }
      const packet = await buildAgentDiagnosisPacket(db, siteId, item, url.origin, now);
      return json(packet);
    }

    if (request.method === 'POST' && optId && action === 'verify') {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const item = await db
        .prepare('SELECT * FROM optimization_items WHERE id = ? AND site_id = ?')
        .bind(optId, siteId)
        .first<OptimizationItemRow>();
      if (!item) throw new ApiError(404, 'optimization item not found');
      const updated = await verifyOptimizationItem(db, item, now, fetch, false);
      await recordAgentAudit(db, caller, 'api:verify_optimization', siteId, `${optId} → ${updated.status} (${updated.delta_pct ?? 0}%)`, 'ok', now);
      return json(updated);
    }

    return json({ error: 'method not allowed' }, 405);
  }

  // 6e. Site Memos (per-site changelog, AI release logs & owner manual notes)
  const memoMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/memos(?:\/([A-Za-z0-9_-]{4,48}))?$/);
  if (memoMatch) {
    const [, siteId, memoId] = memoMatch;
    const caller = await authenticateRequest(request, env, now);

    if (request.method === 'GET' && !memoId) {
      await authorizeSiteCaller(db, caller, siteId, 'read');
      const limitRaw = url.searchParams.get('limit');
      const offsetRaw = url.searchParams.get('offset');
      return json(await listSiteMemos(db, siteId, {
        entry_type: url.searchParams.get('entry_type'),
        category: url.searchParams.get('category'),
        author_type: url.searchParams.get('author_type'),
        q: url.searchParams.get('q'),
        limit: limitRaw !== null ? parseInt(limitRaw, 10) : 50,
        offset: offsetRaw !== null ? parseInt(offsetRaw, 10) : 0,
      }));
    }

    if (request.method === 'POST' && !memoId) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const isHumanCaller = caller.kind === 'session';
      const created = await createSiteMemo(db, siteId, body, {
        entry_type: 'log',
        category: 'note',
        author_type: isHumanCaller ? 'human' : 'ai',
        author_name: isHumanCaller ? '' : caller.keyName,
        also_annotate: false,
      }, now);
      await recordAgentAudit(
        db,
        caller,
        'api:create_site_memo',
        siteId,
        `${created.id} [${created.entry_type}/${created.category}/${created.author_type}] ${created.title}`,
        'ok',
        now,
      );
      return json(created, 201);
    }

    if ((request.method === 'PATCH' || request.method === 'PUT') && memoId) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const updated = await updateSiteMemo(db, siteId, memoId, body, now);
      await recordAgentAudit(
        db,
        caller,
        'api:update_site_memo',
        siteId,
        `${memoId} [${updated.entry_type}/${updated.category}] ${updated.title}`,
        'ok',
        now,
      );
      return json(updated);
    }

    if (request.method === 'DELETE' && memoId) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const deleted = await deleteSiteMemo(db, siteId, memoId);
      await recordAgentAudit(db, caller, 'api:delete_site_memo', siteId, `deleted ${memoId}`, 'ok', now);
      return json(deleted);
    }

    return json({ error: 'method not allowed' }, 405);
  }

  // 6g. Site Roadmaps (portfolio overview + single-site strategy, milestone steps, reorder & revisions)
  if (sub === '/roadmaps/overview') {
    if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
    const caller = await authenticateRequest(request, env, now);
    assertScope(caller, 'read');
    return json(
      await getRoadmapsOverview(
        db,
        caller,
        {
          lifecycle_status: url.searchParams.get('lifecycle_status'),
          only_overdue: url.searchParams.get('only_overdue'),
        },
        now,
      ),
    );
  }

  const roadmapMatch = sub.match(
    /^\/sites\/([A-Za-z0-9_-]{3,24})\/roadmap(?:\/(profile|steps|reorder)(?:\/([A-Za-z0-9_-]{4,48}))?)?$/,
  );
  if (roadmapMatch) {
    const [, siteId, subRes, stepId] = roadmapMatch;
    const caller = await authenticateRequest(request, env, now);
    const isHumanCaller = caller.kind === 'session';
    const actorDefaults = {
      actor_type: (isHumanCaller ? 'human' : 'ai') as 'human' | 'ai',
      actor_name: isHumanCaller ? 'Owner' : caller.keyName || 'AI Agent',
    };

    if (!subRes && request.method === 'GET') {
      await authorizeSiteCaller(db, caller, siteId, 'read');
      const incRevRaw = url.searchParams.get('include_revisions');
      const includeRevisions = incRevRaw === null ? true : !(incRevRaw === '0' || incRevRaw.toLowerCase() === 'false');
      return json(await getSiteRoadmap(db, siteId, { include_revisions: includeRevisions }, now));
    }

    if (subRes === 'profile' && !stepId && (request.method === 'PUT' || request.method === 'PATCH')) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const res = await upsertSiteRoadmapProfile(db, siteId, body, actorDefaults, now);
      await recordAgentAudit(
        db,
        caller,
        'api:upsert_roadmap_profile',
        siteId,
        `Plan v${res.profile.plan_version} ${res.revision.reason || res.revision.summary}`.slice(0, 240),
        'ok',
        now,
      );
      return json(res);
    }

    if (subRes === 'steps' && !stepId && request.method === 'POST') {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const res = await createRoadmapStep(db, siteId, body, actorDefaults, now);
      await recordAgentAudit(
        db,
        caller,
        'api:create_roadmap_step',
        siteId,
        `${res.step.id} #${res.step.step_order} ${res.step.title}`.slice(0, 240),
        'ok',
        now,
      );
      return json(res, 201);
    }

    if (subRes === 'steps' && stepId && (request.method === 'PATCH' || request.method === 'PUT')) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const res = await updateRoadmapStep(db, siteId, stepId, body, actorDefaults, now);
      await recordAgentAudit(
        db,
        caller,
        'api:update_roadmap_step',
        siteId,
        `${stepId} [${res.step.status}] ${res.revision.summary}`.slice(0, 240),
        'ok',
        now,
      );
      return json(res);
    }

    if (subRes === 'steps' && stepId && request.method === 'DELETE') {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request).catch(() => ({} as Record<string, unknown>));
      const input: Record<string, unknown> = {
        ...body,
        ...(body.reason === undefined && url.searchParams.has('reason') ? { reason: url.searchParams.get('reason') } : {}),
        ...(body.actor_type === undefined && url.searchParams.has('actor_type') ? { actor_type: url.searchParams.get('actor_type') } : {}),
        ...(body.actor_name === undefined && url.searchParams.has('actor_name') ? { actor_name: url.searchParams.get('actor_name') } : {}),
      };
      const res = await deleteRoadmapStep(db, siteId, stepId, input, actorDefaults, now);
      await recordAgentAudit(
        db,
        caller,
        'api:delete_roadmap_step',
        siteId,
        `deleted ${stepId}: ${res.revision.reason || res.revision.summary}`.slice(0, 240),
        'ok',
        now,
      );
      return json(res);
    }

    if (subRes === 'reorder' && !stepId && request.method === 'POST') {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const res = await reorderRoadmapSteps(db, siteId, body, actorDefaults, now);
      await recordAgentAudit(
        db,
        caller,
        'api:reorder_roadmap_steps',
        siteId,
        res.revision.summary.slice(0, 240),
        'ok',
        now,
      );
      return json(res);
    }

    return json({ error: 'method not allowed' }, 405);
  }

  // 6f. Site Lifecycle Status (active | sandbox | parked; orthogonal to recycle bin)
  const lifecycleMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})(?:\/(status|park|unpark|sandbox))?$/);
  if (lifecycleMatch) {
    const [, siteId, action] = lifecycleMatch;
    const isPatchRoot = !action && request.method === 'PATCH';
    const isStatusAction = action === 'status' && (request.method === 'PATCH' || request.method === 'POST');
    const isParkAction = action === 'park' && request.method === 'POST';
    const isUnparkAction = action === 'unpark' && request.method === 'POST';
    const isSandboxAction = action === 'sandbox' && request.method === 'POST';

    if (isPatchRoot || isStatusAction || isParkAction || isUnparkAction || isSandboxAction) {
      const caller = await authenticateRequest(request, env, now);
      try {
        await authorizeSiteCaller(db, caller, siteId, 'write_sites');
      } catch (err) {
        await recordAgentAudit(
          db,
          caller,
          'api:set_site_status',
          siteId,
          `denied: ${err instanceof Error ? err.message : 'forbidden'}`,
          'denied',
          now,
        );
        throw err;
      }

      const body = (isParkAction || isUnparkAction || isSandboxAction)
        ? await readJsonBody(request).catch(() => ({} as Record<string, unknown>))
        : await readJsonBody(request);
      const targetStatus = isUnparkAction
        ? 'active'
        : parseLifecycleTarget(body, isParkAction ? 'parked' : isSandboxAction ? 'sandbox' : undefined);

      const updated = await setSiteLifecycleStatus(db, siteId, targetStatus, now);
      await recordAgentAudit(
        db,
        caller,
        'api:set_site_status',
        siteId,
        `${updated.name} (${updated.previous_status} -> ${updated.lifecycle_status})`,
        'ok',
        now,
      );
      return json(updated);
    }
  }

  return null;
}
