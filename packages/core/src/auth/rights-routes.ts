import type { Context, Hono } from "hono";
import { z } from "zod";
import { t } from "../i18n.ts";
import { accessLevels, auditLog, fullAccess, groupStore, ownerStore, resourceTypes, shareStore, type Access, type Share } from "./access.ts";
import { userStore } from "./store.ts";
import type { AuthEnv } from "./routes.ts";
import { clientIpOf } from "./routes.ts";
import { database, projectStore } from "../db.ts";
import { environmentStore } from "../environments.ts";
import { teamStore } from "../agents.ts";
import { designSystemStore } from "../design-system.ts";
import { channelStore } from "../channels/store.ts";
import { mailInboxStore } from "../mail/inbox.ts";
import { taskStore } from "../tasks.ts";
import type { ResourceType } from "./access.ts";
import { sandboxSettings } from "../sandbox.ts";

/** Display name of a resource; null when it no longer exists. */
function resourceName(resourceType: ResourceType, resourceId: string): string | null {
  switch (resourceType) {
    case "project":
      return projectStore.get(resourceId)?.name ?? null;
    case "environment":
      return environmentStore.list().find((environment) => environment.id === resourceId)?.name ?? null;
    case "agent":
      return teamStore.get(resourceId)?.name ?? null;
    case "design_system":
      return designSystemStore.list().find((designSystem) => designSystem.id === resourceId)?.name ?? null;
    case "channel":
      return channelStore.get(resourceId)?.name ?? null;
    case "mail_inbox":
      return mailInboxStore.get(resourceId)?.name ?? null;
    case "task":
      return taskStore.get(resourceId)?.name ?? null;
  }
}

/** Shares per resource, groups, the people directory for the share dialog, and the audit log. */
const accessOf = (context: Context<AuthEnv>): Access => context.get("access") ?? fullAccess;
const actorOf = (context: Context<AuthEnv>) => {
  const principal = context.get("principal");
  return principal?.kind === "user" ? { actorId: principal.user.id, actorName: principal.user.name } : { actorId: null, actorName: t("Zugriffs-Token") };
};

const shareSchema = z.object({ subjectType: z.enum(["user", "group"]), subjectId: z.string().min(1), level: z.enum(accessLevels) });
const resourceRefSchema = z.object({ resourceType: z.enum(resourceTypes), resourceId: z.string().min(1) });

const subjectName = (share: Pick<Share, "subjectType" | "subjectId">) =>
  share.subjectType === "user" ? (userStore.get(share.subjectId)?.name ?? null) : (groupStore.get(share.subjectId)?.name ?? null);

export function registerRightsRoutes(app: Hono<AuthEnv>): void {
  /** Names for the share dialog (no rights attached). */
  app.get("/api/directory", (context) =>
    context.json({
      users: userStore.list().filter((user) => !user.disabled).map((user) => ({ id: user.id, name: user.name, email: user.email, role: user.role })),
      groups: groupStore.list().map((group) => ({ id: group.id, name: group.name, memberCount: group.memberIds.length })),
    }),
  );

  app.get("/api/shares", (context) => {
    const { resourceType, resourceId } = resourceRefSchema.parse({ resourceType: context.req.query("resourceType"), resourceId: context.req.query("resourceId") });
    accessOf(context).require(resourceType, resourceId, "manage");
    const ownerId = ownerStore.get(resourceType, resourceId);
    return context.json({
      owner: ownerId ? { id: ownerId, name: userStore.get(ownerId)?.name ?? "" } : null,
      shares: shareStore.list(resourceType, resourceId).flatMap((share) => {
        const name = subjectName(share);
        return name === null ? [] : [{ ...share, name }];
      }),
    });
  });

  app.put("/api/shares", async (context) => {
    const body = resourceRefSchema.extend({ shares: z.array(shareSchema).max(500) }).parse(await context.req.json());
    accessOf(context).require(body.resourceType, body.resourceId, "manage");
    for (const share of body.shares) if (subjectName(share) === null) throw new Error(t("Person oder Gruppe nicht gefunden"));
    const before = shareStore.list(body.resourceType, body.resourceId);
    shareStore.replace(body.resourceType, body.resourceId, body.shares);
    const describe = (shares: Share[]) => shares.map((share) => `${subjectName(share)}: ${share.level}`).join(", ") || "–";
    const resourceLabel = { project: t("Projekt"), environment: t("Umgebung"), agent: t("Agent"), design_system: t("Design System"), channel: t("Channel"), mail_inbox: t("Postfach"), task: t("Task") }[body.resourceType];
    auditLog.record({ ...actorOf(context), action: "shares.update", target: `${resourceLabel} „${resourceName(body.resourceType, body.resourceId) ?? body.resourceId}“`, details: `${describe(before)} → ${describe(body.shares)}`, ip: clientIpOf(context) });
    return context.json({ ok: true });
  });

  const groupInputSchema = z.object({ name: z.string().trim().min(1).max(60), memberIds: z.array(z.string()).max(1000).default([]) });
  app.get("/api/groups", (context) => context.json(groupStore.list()));
  app.post("/api/groups", async (context) => {
    const group = groupStore.save(groupInputSchema.parse(await context.req.json()));
    auditLog.record({ ...actorOf(context), action: "group.create", target: group.name, ip: clientIpOf(context) });
    return context.json(group);
  });
  app.put("/api/groups/:groupId", async (context) => {
    const group = groupStore.save(groupInputSchema.parse(await context.req.json()), context.req.param("groupId"));
    const memberNames = group.memberIds.map((userId) => userStore.get(userId)?.name ?? userId).join(", ");
    auditLog.record({ ...actorOf(context), action: "group.update", target: group.name, details: memberNames, ip: clientIpOf(context) });
    return context.json(group);
  });
  app.delete("/api/groups/:groupId", (context) => {
    const group = groupStore.get(context.req.param("groupId"));
    groupStore.remove(context.req.param("groupId"));
    if (group) auditLog.record({ ...actorOf(context), action: "group.delete", target: group.name, ip: clientIpOf(context) });
    return context.json({ ok: true });
  });

  /** Everything shared with one person: directly, through groups, or created by them. */
  app.get("/api/users/:userId/access", (context) => {
    accessOf(context).requireAdmin();
    const userId = context.req.param("userId");
    const groups = groupStore.list().filter((group) => group.memberIds.includes(userId));
    const rows = database
      .prepare(
        `SELECT resource_type, resource_id, level, subject_type, subject_id FROM resource_shares
         WHERE (subject_type = 'user' AND subject_id = ?) OR (subject_type = 'group' AND subject_id IN (SELECT group_id FROM user_group_members WHERE user_id = ?))
         UNION ALL SELECT resource_type, resource_id, 'manage', 'owner', user_id FROM resource_owners WHERE user_id = ?`,
      )
      .all(userId, userId, userId) as Record<string, unknown>[];
    const entries = rows.flatMap((row) => {
      const resourceType = String(row.resource_type) as ResourceType;
      const name = resourceName(resourceType, String(row.resource_id));
      if (name === null) return [];
      const via = row.subject_type === "group" ? (groups.find((group) => group.id === row.subject_id)?.name ?? null) : null;
      return [{ resourceType, resourceId: String(row.resource_id), name, level: String(row.level), via, owner: row.subject_type === "owner" }];
    });
    return context.json({ groups: groups.map((group) => ({ id: group.id, name: group.name })), entries });
  });

  /** Sandbox for members' agents, terminals and git (admins only – routes without a rule are). */
  app.get("/api/sandbox", (context) => context.json(sandboxSettings.status()));
  app.put("/api/sandbox", async (context) => {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(await context.req.json());
    sandboxSettings.setEnabled(enabled);
    auditLog.record({ ...actorOf(context), action: "sandbox.update", target: t("Sandbox"), details: enabled ? t("aktiviert") : t("deaktiviert"), ip: clientIpOf(context) });
    return context.json(sandboxSettings.status());
  });

  app.get("/api/audit", (context) => {
    const before = Number(context.req.query("before")) || undefined;
    return context.json(auditLog.list(200, before));
  });
}
