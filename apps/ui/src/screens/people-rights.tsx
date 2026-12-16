import { useEffect, useState } from "react";
import { Loader2, Trash2, X } from "lucide-react";
import { api, rightsApi } from "@/api";
import type { AccessLevel, AuditEntry, SandboxStatus, AuthUser, InvitationShare, Project, ResourceType, UserGroup } from "@/types";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Combobox } from "@/components/ui/combobox";
import { OptionSelect } from "@/components/option-select";
import { FormField } from "@/components/form-field";
import { confirmAction } from "@/components/confirm-dialog";
import { SavedCheck, useSavedFlash } from "@/components/save-feedback";
import { accessLevelLabel } from "@/components/share-dialog";
import { DetailPane } from "./screen-layout";
import { locale, t } from "@/lib/i18n";

const levelOptions = (["view", "use", "manage"] as const).map((level) => ({ value: level, label: accessLevelLabel(level) }));

export const resourceTypeLabel = (resourceType: ResourceType) =>
  ({ project: t("Projekt"), environment: t("Umgebung"), agent: t("Agent"), design_system: t("Design System"), channel: t("Channel"), mail_inbox: t("Postfach"), task: t("Task") })[resourceType];

// ---------------------------------------------------------------- groups

/** A group: name and members; shares to it apply to every member. */
export function GroupDetail(props: { group: UserGroup | null; people: AuthUser[]; onSaved: (group: UserGroup) => void; onRemoved: () => void; onError: (unknownError: unknown) => void }) {
  const [name, setName] = useState(props.group?.name ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(props.group?.memberIds ?? []);
  const [saving, setSaving] = useState(false);
  const { saved, flashSaved } = useSavedFlash();

  const save = async () => {
    setSaving(true);
    try {
      const savedGroup = props.group ? await rightsApi.updateGroup(props.group.id, { name, memberIds }) : await rightsApi.createGroup({ name, memberIds });
      flashSaved();
      props.onSaved(savedGroup);
    } catch (saveError) {
      props.onError(saveError);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!props.group) return;
    if (!(await confirmAction({ title: t("Gruppe „{0}“ löschen?", props.group.name), description: t("Ihre Freigaben entfallen; die Personen bleiben."), confirmLabel: t("Löschen") }))) return;
    await rightsApi.deleteGroup(props.group.id).then(props.onRemoved).catch(props.onError);
  };

  // Owner and admins see everything anyway; groups are for members.
  const members = props.people.filter((person) => person.role === "member");
  return (
    <DetailPane detailKey={props.group?.id ?? "new-group"} title={props.group ? props.group.name : t("Neue Gruppe")} subtitle={t("Freigaben an eine Gruppe gelten für alle ihre Mitglieder.")}>
      <form
        className="grid gap-5"
        onSubmit={(submitEvent) => {
          submitEvent.preventDefault();
          void save();
        }}
      >
        <FormField label={t("Name")} htmlFor="group-name">
          <Input id="group-name" autoFocus={!props.group} placeholder={t("z. B. Design, Kunde X")} value={name} onChange={(changeEvent) => setName(changeEvent.target.value)} />
        </FormField>
        <FormField label={t("Mitglieder")}>
          <div className="grid gap-0.5 rounded-lg border p-1">
            {members.map((person) => (
              <label key={person.id} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-muted/50">
                <input
                  type="checkbox"
                  className="size-3.5 accent-primary"
                  checked={memberIds.includes(person.id)}
                  onChange={(changeEvent) => setMemberIds((previous) => (changeEvent.target.checked ? [...previous, person.id] : previous.filter((memberId) => memberId !== person.id)))}
                />
                <span className="min-w-0 flex-1 truncate">{person.name}</span>
                <span className="truncate text-[12px] text-muted-foreground">{person.email}</span>
              </label>
            ))}
            {members.length === 0 && <p className="px-2 py-1.5 text-[12.5px] text-muted-foreground">{t("Noch keine Mitglieder eingeladen.")}</p>}
          </div>
        </FormField>
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={saving || !name.trim()}>
            {saving && <Loader2 className="size-3.5 animate-spin" />} {props.group ? t("Speichern") : t("Anlegen")}
            <SavedCheck saved={saved} />
          </Button>
          {props.group && (
            <Button type="button" size="sm" variant="ghost" className="ml-auto text-muted-foreground hover:text-destructive" onClick={() => void remove()}>
              <Trash2 className="size-3.5" /> {t("Löschen")}
            </Button>
          )}
        </div>
      </form>
    </DetailPane>
  );
}

// ---------------------------------------------------------------- what a person may access

type PersonAccess = { groups: { id: string; name: string }[]; entries: { resourceType: ResourceType; resourceId: string; name: string; level: AccessLevel; via: string | null; owner: boolean }[] };

/** Overview for admins: projects, environments, agents … shared with this person (directly, via a group, own). */
export function PersonAccessSummary(props: { person: AuthUser }) {
  const [access, setAccess] = useState<PersonAccess | null>(null);
  useEffect(() => {
    rightsApi.userAccess(props.person.id).then(setAccess).catch(() => setAccess({ groups: [], entries: [] }));
  }, [props.person.id]);
  if (props.person.role !== "member") return <p className="text-[12.5px] text-muted-foreground">{t("Owner und Admins haben Zugriff auf alles (außer private Sessions anderer).")}</p>;
  if (!access) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  return (
    <div className="grid gap-2">
      {access.groups.length > 0 && <p className="text-[12.5px] text-muted-foreground">{t("Gruppen: {0}", access.groups.map((group) => group.name).join(", "))}</p>}
      {access.entries.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">{t("Noch nichts freigegeben. Freigeben geht im Menü eines Projekts, einer Umgebung oder eines Agents.")}</p>
      ) : (
        <div className="grid gap-0.5 rounded-lg border p-1">
          {access.entries.map((entry) => (
            <div key={`${entry.resourceType}:${entry.resourceId}:${entry.via ?? ""}:${entry.owner}`} className="flex items-center gap-2 px-2 py-1 text-[13px]">
              <span className="w-24 shrink-0 text-[12px] text-muted-foreground">{resourceTypeLabel(entry.resourceType)}</span>
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              <span className="shrink-0 text-[12px] text-muted-foreground">
                {entry.owner ? t("Ersteller") : accessLevelLabel(entry.level)}
                {entry.via && ` · ${t("über {0}", entry.via)}`}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- invitation presets

/** Projects (with level) and groups the invited person gets right away. */
export function InvitePresets(props: { shares: InvitationShare[]; groupIds: string[]; onChange: (presets: { shares: InvitationShare[]; groupIds: string[] }) => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [groups, setGroups] = useState<UserGroup[]>([]);
  useEffect(() => {
    api.listProjects().then((loaded) => setProjects(loaded.filter((project) => project.kind === "project"))).catch(() => undefined);
    rightsApi.groups().then(setGroups).catch(() => undefined);
  }, []);
  const projectOptions = projects.filter((project) => !props.shares.some((share) => share.resourceId === project.id)).map((project) => ({ value: project.id, label: project.name }));
  return (
    <div className="grid gap-3">
      <FormField label={t("Projekte")}>
        <div className="grid gap-1">
          {props.shares.map((share) => (
            <div key={share.resourceId} className="flex items-center gap-2 text-[13px]">
              <span className="min-w-0 flex-1 truncate">{projects.find((project) => project.id === share.resourceId)?.name ?? "…"}</span>
              <OptionSelect
                quiet
                ariaLabel={t("Recht")}
                options={levelOptions}
                value={share.level}
                onValueChange={(level) => props.onChange({ groupIds: props.groupIds, shares: props.shares.map((candidate) => (candidate.resourceId === share.resourceId ? { ...candidate, level } : candidate)) })}
              />
              <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={t("Entfernen")} onClick={() => props.onChange({ groupIds: props.groupIds, shares: props.shares.filter((candidate) => candidate.resourceId !== share.resourceId) })}>
                <X className="size-3.5" />
              </Button>
            </div>
          ))}
          {projectOptions.length > 0 && (
            <Combobox
              size="sm"
              value=""
              options={projectOptions}
              placeholder={t("Projekt hinzufügen …")}
              searchPlaceholder={t("Suchen …")}
              onValueChange={(projectId) => props.onChange({ groupIds: props.groupIds, shares: [...props.shares, { resourceType: "project", resourceId: projectId, level: "use" }] })}
            />
          )}
        </div>
      </FormField>
      {groups.length > 0 && (
        <FormField label={t("Gruppen")}>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {groups.map((group) => (
              <label key={group.id} className="flex cursor-pointer items-center gap-2 text-[13px]">
                <input
                  type="checkbox"
                  className="size-3.5 accent-primary"
                  checked={props.groupIds.includes(group.id)}
                  onChange={(changeEvent) => props.onChange({ shares: props.shares, groupIds: changeEvent.target.checked ? [...props.groupIds, group.id] : props.groupIds.filter((groupId) => groupId !== group.id) })}
                />
                {group.name}
              </label>
            ))}
          </div>
        </FormField>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- audit log

const auditActionLabel = (action: string): string =>
  ({
    login: t("Angemeldet"),
    "login.failed": t("Anmeldung fehlgeschlagen"),
    setup: t("Instanz eingerichtet"),
    "invitation.create": t("Einladung erstellt"),
    "invitation.accept": t("Einladung angenommen"),
    "account.password": t("Passwort geändert"),
    "account.password_reset": t("Passwort zurückgesetzt"),
    "account.totp.enable": t("Authenticator-App eingerichtet"),
    "account.totp.disable": t("Authenticator-App entfernt"),
    "user.update": t("Person geändert"),
    "user.delete": t("Person entfernt"),
    "user.reset_link": t("Link für neues Passwort erstellt"),
    "user.reset_second_factors": t("Zweiten Faktor zurückgesetzt"),
    "user.transfer_ownership": t("Owner übertragen"),
    "shares.update": t("Freigaben geändert"),
    "group.create": t("Gruppe angelegt"),
    "group.update": t("Gruppe geändert"),
    "group.delete": t("Gruppe gelöscht"),
    "auth.settings": t("Anmeldung geändert"),
    "sandbox.update": t("Sandbox geändert"),
  })[action] ?? action;

/** Logins and rights changes, newest first (kept for a year). */
export function AuditLogView(props: { onError: (unknownError: unknown) => void }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const { onError } = props;
  useEffect(() => {
    rightsApi.audit().then(setEntries).catch(onError);
  }, [onError]);
  const loadMore = async () => {
    if (!entries?.length) return;
    setLoadingMore(true);
    try {
      const older = await rightsApi.audit(entries[entries.length - 1].at);
      setEntries([...entries, ...older]);
    } catch (loadError) {
      onError(loadError);
    } finally {
      setLoadingMore(false);
    }
  };
  return (
    <DetailPane detailKey="audit" title={t("Protokoll")} subtitle={t("Anmeldungen und Änderungen an Rechten, ein Jahr lang.")}>
      {!entries ? (
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      ) : entries.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{t("Noch keine Einträge.")}</p>
      ) : (
        <div className="grid gap-0.5">
          {entries.map((entry) => (
            <div key={entry.id} className="grid grid-cols-[8.5rem_1fr] gap-3 rounded-md px-2 py-1.5 text-[12.5px] hover:bg-muted/40">
              <span className="text-muted-foreground tabular-nums">{new Date(entry.at).toLocaleString(locale(), { dateStyle: "short", timeStyle: "short" })}</span>
              <div className="min-w-0">
                <div className={entry.action === "login.failed" ? "text-destructive" : undefined}>
                  {auditActionLabel(entry.action)}
                  {entry.target && <span className="text-muted-foreground"> · {entry.target}</span>}
                </div>
                <div className="truncate text-[11.5px] text-muted-foreground">
                  {[entry.actorName, entry.details, entry.ip].filter(Boolean).join(" · ")}
                </div>
              </div>
            </div>
          ))}
          {entries.length % 200 === 0 && (
            <Button size="sm" variant="ghost" className="mt-2 justify-self-start" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore && <Loader2 className="size-3.5 animate-spin" />} {t("Ältere laden")}
            </Button>
          )}
        </div>
      )}
    </DetailPane>
  );
}

/** Sandbox for members: their agents, terminals and git only see their projects and shared folders. */
export function SandboxSettingsView(props: { onError: (unknownError: unknown) => void }) {
  const [status, setStatus] = useState<SandboxStatus | null>(null);
  const { onError } = props;
  useEffect(() => {
    rightsApi.sandbox().then(setStatus).catch(onError);
  }, [onError]);
  const toggle = (enabled: boolean) => rightsApi.setSandbox(enabled).then(setStatus).catch(onError);
  return (
    <DetailPane detailKey="sandbox" title={t("Sandbox")} subtitle={t("Agents, Terminals und Git von Mitgliedern sehen nur ihre Projekte und freigegebenen Ordner.")}>
      {!status ? (
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      ) : (
        <div className="grid gap-4 text-[13px]">
          <label className="flex items-center justify-between gap-4">
            <span>
              {t("Sandbox für Mitglieder")}
              <span className="block text-[11.5px] text-muted-foreground">
                {t("Kein Zugriff auf Harnolds Daten, andere Projekte, fremde Chats oder Docker. Owner und Admins arbeiten ohne Sandbox.")}
              </span>
            </span>
            <Switch checked={status.enabled} onCheckedChange={(enabled) => void toggle(enabled)} />
          </label>
          {!status.available && status.enabled && (
            <p className="rounded-md border border-destructive/40 px-3 py-2 text-[12.5px] text-destructive">
              {t("Dieser Server bietet keine Sandbox (Linux mit Landlock nötig). Mitglieder können darum keine Agents, Terminals oder Git nutzen, solange sie eingeschaltet ist.")}
            </p>
          )}
          {!status.enabled && <p className="text-[12.5px] text-muted-foreground">{t("Ausgeschaltet: Die Agents von Mitgliedern können alles auf dem Server lesen. Nur für ein vertrautes Team.")}</p>}
        </div>
      )}
    </DetailPane>
  );
}
