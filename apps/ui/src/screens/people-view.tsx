import { useEffect, useState } from "react";
import { Check, Copy, Link2, Loader2, Mail, Plus, ScrollText, Settings2, ShieldCheck, Trash2, UserRound, Users } from "lucide-react";
import { authApi, invitationLink, rightsApi } from "@/api";
import type { AuthSettings, AuthUser, InvitationShare, UserGroup, UserInvitation, UserRole } from "@/types";
import { AuditLogView, GroupDetail, InvitePresets, PersonAccessSummary, SandboxSettingsView } from "./people-rights";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { OptionSelect } from "@/components/option-select";
import { FormField, formatRelativeTime } from "@/components/form-field";
import { ProjectAvatar } from "@/components/project-avatar";
import { confirmAction } from "@/components/confirm-dialog";
import { SavedCheck, useSavedFlash } from "@/components/save-feedback";
import { useAuth } from "@/components/auth/auth-gate";
import { DetailPane, EmptyState, ListRow, MasterDetail } from "./screen-layout";
import { toast } from "@/lib/toast";
import { locale, t } from "@/lib/i18n";

export const roleLabel = (role: UserRole) => ({ owner: t("Owner"), admin: t("Admin"), member: t("Mitglied") })[role];

const validityOptions = [
  { value: "24", label: t("1 Tag") },
  { value: "72", label: t("3 Tage") },
  { value: "168", label: t("7 Tage") },
  { value: "336", label: t("14 Tage") },
  { value: "720", label: t("30 Tage") },
  { value: "2160", label: t("90 Tage") },
];
/** The configured value, even if it is not one of the presets. */
const validityOptionsWith = (hours: number) =>
  validityOptions.some((option) => option.value === String(hours)) ? validityOptions : [...validityOptions, { value: String(hours), label: t("{0} Stunden", hours) }];

const formatDate = (timestamp: number) => new Date(timestamp).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });

/** Created link with copy button (shown once – only the hash is stored). */
function CreatedLink(props: { url: string; expiresAt: number }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="grid animate-in gap-2 rounded-lg border bg-muted/40 p-3 fade-in duration-200">
      <div className="flex items-center gap-2">
        <Input readOnly value={props.url} className="font-mono text-[12px]" onFocus={(focusEvent) => focusEvent.target.select()} />
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            void navigator.clipboard.writeText(props.url);
            setCopied(true);
          }}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {t("Kopieren")}
        </Button>
      </div>
      <p className="text-[12px] text-muted-foreground">{t("Gültig bis {0}. Der Link wird nur jetzt angezeigt.", formatDate(props.expiresAt))}</p>
    </div>
  );
}

function InviteForm(props: { settings: AuthSettings; canInviteAdmins: boolean; onCreated: () => void; onError: (unknownError: unknown) => void }) {
  const [note, setNote] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const [validityHours, setValidityHours] = useState(String(props.settings.invitationValidityHours));
  const [created, setCreated] = useState<{ url: string; expiresAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [presets, setPresets] = useState<{ shares: InvitationShare[]; groupIds: string[] }>({ shares: [], groupIds: [] });

  const create = async () => {
    setBusy(true);
    try {
      // Admins see everything anyway: presets only matter for members.
      const grants = role === "member" ? presets : { shares: [], groupIds: [] };
      const { token, invitation } = await authApi.createInvitation({ role, note, validityHours: Number(validityHours), ...grants });
      setCreated({ url: invitationLink("invite", token), expiresAt: invitation.expiresAt });
      props.onCreated();
    } catch (createError) {
      props.onError(createError);
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    return (
      <div className="grid gap-4">
        <CreatedLink url={created.url} expiresAt={created.expiresAt} />
        <Button
          size="sm"
          variant="ghost"
          className="justify-self-start"
          onClick={() => {
            setCreated(null);
            setNote("");
            setPresets({ shares: [], groupIds: [] });
          }}
        >
          <Plus className="size-3.5" /> {t("Weitere Einladung")}
        </Button>
      </div>
    );
  }
  return (
    <form
      className="grid gap-4"
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void create();
      }}
    >
      <FormField label={t("Für")} htmlFor="invite-note">
        <Input id="invite-note" autoFocus placeholder={t("z. B. Anna, Design")} value={note} onChange={(changeEvent) => setNote(changeEvent.target.value)} />
      </FormField>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FormField label={t("Rolle")}>
          <OptionSelect
            className="w-full"
            options={[{ value: "member", label: roleLabel("member") }, ...(props.canInviteAdmins ? [{ value: "admin" as const, label: roleLabel("admin") }] : [])]}
            value={role}
            onValueChange={setRole}
          />
        </FormField>
        <FormField label={t("Link gültig")}>
          <OptionSelect className="w-full" options={validityOptionsWith(props.settings.invitationValidityHours)} value={validityHours} onValueChange={setValidityHours} />
        </FormField>
      </div>
      {role === "member" && <InvitePresets shares={presets.shares} groupIds={presets.groupIds} onChange={setPresets} />}
      <Button type="submit" size="sm" className="justify-self-start" disabled={busy}>
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Link2 className="size-3.5" />} {t("Link erstellen")}
      </Button>
    </form>
  );
}

function PeopleSettings(props: { settings: AuthSettings; onChange: (settings: AuthSettings) => void; onError: (unknownError: unknown) => void }) {
  const { saved, flashSaved } = useSavedFlash();
  const save = async (changes: Partial<AuthSettings>) => {
    try {
      props.onChange(await authApi.updateAuthSettings(changes));
      flashSaved();
    } catch (saveError) {
      props.onError(saveError);
    }
  };
  return (
    <div className="grid gap-5">
      <label className="flex items-center justify-between gap-4 text-[13px]">
        <span>
          {t("Zwei-Faktor-Anmeldung für alle")}
          <span className="block text-[11.5px] text-muted-foreground">{t("Ohne Authenticator-App oder Passkey kommt niemand mehr rein.")}</span>
        </span>
        <Switch checked={props.settings.requireSecondFactor} onCheckedChange={(requireSecondFactor) => void save({ requireSecondFactor })} />
      </label>
      <div className="flex items-center justify-between gap-4 text-[13px]">
        <span>{t("Einladungen gültig")}</span>
        <div className="flex items-center gap-2">
          <SavedCheck saved={saved} />
          <OptionSelect
            className="w-36"
            options={validityOptionsWith(props.settings.invitationValidityHours)}
            value={String(props.settings.invitationValidityHours)}
            onValueChange={(value) => void save({ invitationValidityHours: Number(value) })}
          />
        </div>
      </div>
    </div>
  );
}

function PersonDetail(props: { person: AuthUser; actingUser: AuthUser | null; onChanged: () => void; onRemoved: () => void; onError: (unknownError: unknown) => void }) {
  const { person, actingUser } = props;
  const [resetLink, setResetLink] = useState<{ url: string; expiresAt: number } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const isSelf = actingUser?.id === person.id;
  const actingIsOwner = !actingUser || actingUser.role === "owner";
  const manageable = !isSelf && person.role !== "owner";

  const run = async (actionKey: string, action: () => Promise<void>) => {
    setBusyAction(actionKey);
    try {
      await action();
      props.onChanged();
    } catch (actionError) {
      props.onError(actionError);
    } finally {
      setBusyAction(null);
    }
  };

  const secondFactorText = [person.totpEnabled && t("Authenticator-App"), person.passkeyCount > 0 && t("{0} Passkeys", person.passkeyCount)].filter(Boolean).join(" · ") || t("keine");

  return (
    <DetailPane detailKey={person.id} title={person.name} subtitle={`${person.email} · ${roleLabel(person.role)}${person.disabled ? ` · ${t("deaktiviert")}` : ""}`}>
      <div className="grid gap-6">
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-[13px]">
          <dt className="text-muted-foreground">{t("Zweiter Faktor")}</dt>
          <dd>{secondFactorText}</dd>
          <dt className="text-muted-foreground">{t("Zuletzt angemeldet")}</dt>
          <dd>{person.lastLoginAt ? formatRelativeTime(person.lastLoginAt) : t("noch nie")}</dd>
          <dt className="text-muted-foreground">{t("Dabei seit")}</dt>
          <dd>{formatDate(person.createdAt)}</dd>
        </dl>

        {isSelf && <p className="text-[12.5px] text-muted-foreground">{t("Das eigene Konto bitte unter „Konto“ ändern.")}</p>}

        {manageable && (
          <>
            <FormField label={t("Rolle")}>
              <OptionSelect
                className="w-48"
                options={[
                  { value: "member", label: roleLabel("member") },
                  { value: "admin", label: roleLabel("admin") },
                ]}
                value={person.role as "admin" | "member"}
                onValueChange={(role) => void run("role", async () => void (await authApi.updateUser(person.id, { role })))}
              />
            </FormField>

            <section className="grid gap-2">
              <h3 className="text-[12px] font-medium tracking-wide text-muted-foreground uppercase">{t("Freigaben")}</h3>
              <PersonAccessSummary person={person} />
            </section>

            <section className="grid gap-2">
              <h3 className="text-[12px] font-medium tracking-wide text-muted-foreground uppercase">{t("Zugang")}</h3>
              {resetLink ? (
                <CreatedLink url={resetLink.url} expiresAt={resetLink.expiresAt} />
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyAction === "reset"}
                    onClick={() =>
                      void run("reset", async () => {
                        const { token, expiresAt } = await authApi.createResetLink(person.id, 24);
                        setResetLink({ url: invitationLink("reset", token), expiresAt });
                      })
                    }
                  >
                    <Link2 className="size-3.5" /> {t("Link für neues Passwort")}
                  </Button>
                  {(person.totpEnabled || person.passkeyCount > 0) && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        void run("second-factor", async () => {
                          if (
                            !(await confirmAction({
                              title: t("Zweiten Faktor von {0} zurücksetzen?", person.name),
                              description: t("Authenticator-App, Passkeys und Wiederherstellungscodes werden entfernt und alle Geräte abgemeldet."),
                              confirmLabel: t("Zurücksetzen"),
                            }))
                          )
                            return;
                          await authApi.resetSecondFactors(person.id);
                          toast.success(t("Zweiter Faktor zurückgesetzt"));
                        })
                      }
                    >
                      <ShieldCheck className="size-3.5" /> {t("Zweiten Faktor zurücksetzen")}
                    </Button>
                  )}
                </div>
              )}
            </section>

            <div className="flex flex-wrap items-center gap-2 border-t pt-4">
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  void run("disable", async () => {
                    if (!person.disabled && !(await confirmAction({ title: t("{0} deaktivieren?", person.name), description: t("Alle Geräte werden abgemeldet."), confirmLabel: t("Deaktivieren") }))) return;
                    await authApi.updateUser(person.id, { disabled: !person.disabled });
                  })
                }
              >
                {person.disabled ? t("Aktivieren") : t("Deaktivieren")}
              </Button>
              {actingIsOwner && !person.disabled && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void run("owner", async () => {
                      if (!(await confirmAction({ title: t("{0} zum Owner machen?", person.name), description: t("Du wirst Admin."), confirmLabel: t("Übertragen") }))) return;
                      await authApi.transferOwnership(person.id);
                      toast.success(t("{0} ist jetzt Owner", person.name));
                    })
                  }
                >
                  {t("Owner übertragen")}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto gap-1.5 text-muted-foreground hover:text-destructive"
                onClick={async () => {
                  if (!(await confirmAction({ title: t("{0} entfernen?", person.name), description: t("Das Konto wird gelöscht und alle Geräte abgemeldet."), confirmLabel: t("Entfernen") }))) return;
                  try {
                    await authApi.deleteUser(person.id);
                    toast.success(t("{0} entfernt", person.name));
                    props.onRemoved();
                  } catch (removeError) {
                    props.onError(removeError);
                  }
                }}
              >
                <Trash2 className="size-3.5" /> {t("Entfernen")}
              </Button>
            </div>
          </>
        )}
      </div>
    </DetailPane>
  );
}

/** Human users of this server: list, invitations, roles, access help. Only for owner/admin. */
export function PeopleView(props: {
  /** "invite", "settings", a user id or null. */
  selection: string | null;
  onSelect: (selection: string | null) => void;
  onError: (unknownError: unknown) => void;
}) {
  const auth = useAuth();
  const actingUser = auth?.state.user ?? null;
  const [people, setPeople] = useState<AuthUser[]>([]);
  const [invitations, setInvitations] = useState<UserInvitation[]>([]);
  const [settings, setSettings] = useState<AuthSettings | null>(null);
  const [groups, setGroups] = useState<UserGroup[]>([]);
  const { onError } = props;
  const reloadGroups = () => rightsApi.groups().then(setGroups).catch(onError);

  const reload = () =>
    authApi
      .listUsers()
      .then(({ users, invitations: openInvitations }) => {
        setPeople(users);
        setInvitations(openInvitations);
      })
      .catch(onError);
  useEffect(() => {
    void reload();
    void reloadGroups();
    authApi.authSettings().then(setSettings).catch(onError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedPerson = people.find((person) => person.id === props.selection) ?? null;
  const selectedGroupId = props.selection?.startsWith("group/") ? props.selection.slice("group/".length) : null;
  const selectedGroup = groups.find((group) => group.id === selectedGroupId) ?? null;
  const revokeInvitation = async (invitation: UserInvitation) => {
    if (!(await confirmAction({ title: t("Einladung zurückziehen?"), description: invitation.note || undefined, confirmLabel: t("Zurückziehen") }))) return;
    await authApi.deleteInvitation(invitation.id).then(reload).catch(onError);
  };

  const detail =
    props.selection === "invite" && settings ? (
      <DetailPane detailKey="invite" title={t("Jemanden einladen")} subtitle={t("Erstellt einen Link, mit dem die Person ihr Konto anlegt.")}>
        <InviteForm settings={settings} canInviteAdmins={!actingUser || actingUser.role !== "member"} onCreated={() => void reload()} onError={onError} />
      </DetailPane>
    ) : props.selection === "settings" && settings ? (
      <DetailPane detailKey="settings" title={t("Anmeldung")}>
        <PeopleSettings settings={settings} onChange={setSettings} onError={onError} />
      </DetailPane>
    ) : props.selection === "audit" ? (
      <AuditLogView onError={onError} />
    ) : props.selection === "sandbox" ? (
      <SandboxSettingsView onError={onError} />
    ) : selectedGroupId === "new" || selectedGroup ? (
      <GroupDetail
        key={selectedGroup?.id ?? "new"}
        group={selectedGroup}
        people={people}
        onSaved={(savedGroup) => {
          void reloadGroups();
          props.onSelect(`group/${savedGroup.id}`);
        }}
        onRemoved={() => {
          void reloadGroups();
          props.onSelect(null);
        }}
        onError={onError}
      />
    ) : selectedPerson ? (
      <PersonDetail key={selectedPerson.id} person={selectedPerson} actingUser={actingUser} onChanged={() => void reload()} onRemoved={() => (props.onSelect(null), void reload())} onError={onError} />
    ) : (
      <EmptyState
        title={t("Menschen im Workspace")}
        description={t("Lade Personen per Link ein. Jede meldet sich mit eigenem Konto an.")}
        action={
          <Button size="sm" onClick={() => props.onSelect("invite")}>
            <Plus className="size-3.5" /> {t("Jemanden einladen")}
          </Button>
        }
      />
    );

  return (
    <MasterDetail
      detailOpen={Boolean(props.selection)}
      onBack={() => props.onSelect(null)}
      list={
        <>
          {people.map((person) => (
            <ListRow key={person.id} selected={person.id === props.selection} onSelect={() => props.onSelect(person.id)} leading={<ProjectAvatar name={person.name} icon={null} />}>
              <div className="flex items-center gap-2">
                <span className={person.disabled ? "truncate text-[13px] font-medium text-muted-foreground line-through" : "truncate text-[13px] font-medium"}>{person.name}</span>
                {person.id === actingUser?.id && <span className="text-[11px] text-muted-foreground">{t("du")}</span>}
              </div>
              <div className="truncate text-[11.5px] text-muted-foreground">
                {roleLabel(person.role)} · {person.email}
              </div>
            </ListRow>
          ))}
          {invitations.length > 0 && (
            <div className="mt-4 grid gap-0.5">
              <div className="px-2 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{t("Offene Einladungen")}</div>
              {invitations.map((invitation) => (
                <div key={invitation.id} className="group flex items-center gap-2 rounded-md px-2 py-1.5 text-[12.5px]">
                  <Mail className="size-3.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate">{invitation.note || roleLabel(invitation.role)}</div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {roleLabel(invitation.role)} · {t("bis {0}", formatDate(invitation.expiresAt))}
                    </div>
                  </div>
                  <Button size="icon" variant="ghost" className="size-7 text-muted-foreground hover:text-destructive" aria-label={t("Zurückziehen")} onClick={() => void revokeInvitation(invitation)}>
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div className="mt-4 grid gap-0.5">
            <div className="flex items-center justify-between px-2 pb-1">
              <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{t("Gruppen")}</span>
              <Button size="icon" variant="ghost" className="size-6 text-muted-foreground" aria-label={t("Neue Gruppe")} title={t("Neue Gruppe")} onClick={() => props.onSelect("group/new")}>
                <Plus className="size-3.5" />
              </Button>
            </div>
            {groups.map((group) => (
              <ListRow key={group.id} selected={selectedGroupId === group.id} onSelect={() => props.onSelect(`group/${group.id}`)} leading={<Users className="size-4 text-muted-foreground" />}>
                <div className="truncate text-[13px]">{group.name}</div>
                <div className="truncate text-[11.5px] text-muted-foreground">{t("{0} Personen", group.memberIds.length)}</div>
              </ListRow>
            ))}
          </div>
          <div className="mt-4 grid gap-0.5 border-t pt-2">
            <ListRow selected={props.selection === "settings"} onSelect={() => props.onSelect("settings")} leading={<Settings2 className="size-4 text-muted-foreground" />}>
              <div className="text-[13px]">{t("Anmeldung")}</div>
            </ListRow>
            <ListRow selected={props.selection === "audit"} onSelect={() => props.onSelect("audit")} leading={<ScrollText className="size-4 text-muted-foreground" />}>
              <div className="text-[13px]">{t("Protokoll")}</div>
            </ListRow>
            <ListRow selected={props.selection === "sandbox"} onSelect={() => props.onSelect("sandbox")} leading={<ShieldCheck className="size-4 text-muted-foreground" />}>
              <div className="text-[13px]">{t("Sandbox")}</div>
            </ListRow>
          </div>
          {people.length === 0 && (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-[12.5px] text-muted-foreground">
              <UserRound className="size-5" />
            </div>
          )}
        </>
      }
      detail={detail}
    />
  );
}
