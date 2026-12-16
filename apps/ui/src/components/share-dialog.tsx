import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, User, UserPlus, Users, X } from "lucide-react";
import { mayManage, usePermissions } from "@/components/auth/auth-gate";
import { rightsApi } from "@/api";
import type { AccessLevel, Directory, ResourceShare, ResourceType } from "@/types";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { OptionSelect } from "@/components/option-select";
import { toast } from "@/lib/toast";
import { t } from "@/lib/i18n";

type ShareTarget = { resourceType: ResourceType; resourceId: string; name: string };

let openDialog: ((target: ShareTarget) => void) | null = null;

/** Opens "Freigeben" for a resource. Needs <ShareDialogHost /> mounted once. */
export function openShareDialog(target: ShareTarget): void {
  openDialog?.(target);
}

export const accessLevelLabel = (level: AccessLevel) => ({ view: t("Ansehen"), use: t("Nutzen"), manage: t("Verwalten") })[level];

/** What each level means for this kind of resource. */
function levelHint(resourceType: ResourceType): string {
  switch (resourceType) {
    case "project":
      return t("Ansehen: geteilte Sessions und Dateien lesen · Nutzen: chatten, Dateien ändern · Verwalten: Einstellungen, Freigaben, entfernen");
    case "environment":
      return t("Nutzen: Projekte darin arbeiten mit ihren Konten (Werte bleiben verborgen) · Verwalten: Konten, Variablen und MCP ändern");
    case "agent":
      return t("Nutzen: mit dem Agent chatten und ihn @erwähnen · Verwalten: Anweisungen, Modell und Freigaben ändern");
    case "task":
      return t("Ansehen: Läufe lesen · Nutzen: jetzt ausführen · Verwalten: ändern, freigeben, löschen");
    default:
      return t("Ansehen: sehen · Nutzen: damit arbeiten · Verwalten: ändern, freigeben, löschen");
  }
}

export function ShareDialogHost() {
  const [target, setTarget] = useState<ShareTarget | null>(null);
  const close = useCallback(() => setTarget(null), []);
  useEffect(() => {
    openDialog = setTarget;
    return () => {
      openDialog = null;
    };
  }, []);
  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => !open && setTarget(null)}>
      <DialogContent className="sm:max-w-lg">{target && <ShareEditor key={`${target.resourceType}:${target.resourceId}`} target={target} onClose={close} />}</DialogContent>
    </Dialog>
  );
}

function ShareEditor({ target, onClose }: { target: ShareTarget; onClose: () => void }) {
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [owner, setOwner] = useState<{ id: string; name: string } | null>(null);
  const [shares, setShares] = useState<ResourceShare[] | null>(null);
  const [newSubject, setNewSubject] = useState("");
  const [newLevel, setNewLevel] = useState<AccessLevel>("use");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    Promise.all([rightsApi.directory(), rightsApi.shares(target.resourceType, target.resourceId)])
      .then(([loadedDirectory, loadedShares]) => {
        setDirectory(loadedDirectory);
        setOwner(loadedShares.owner);
        setShares(loadedShares.shares);
      })
      .catch((loadError) => {
        toast.error(loadError instanceof Error ? loadError.message : String(loadError));
        onClose();
      });
  }, [target, onClose]);

  const subjectKey = (share: Pick<ResourceShare, "subjectType" | "subjectId">) => `${share.subjectType}:${share.subjectId}`;
  const nameOf = (share: ResourceShare) =>
    share.name ?? (share.subjectType === "user" ? directory?.users.find((user) => user.id === share.subjectId)?.name : directory?.groups.find((group) => group.id === share.subjectId)?.name) ?? "?";

  // Owner and admins always have full access; members and groups are the ones to share with.
  const candidateOptions = useMemo(() => {
    if (!directory || !shares) return [];
    const taken = new Set(shares.map(subjectKey));
    return [
      ...directory.groups.map((group) => ({ value: `group:${group.id}`, label: group.name, description: t("Gruppe · {0} Personen", group.memberCount) })),
      ...directory.users.filter((user) => user.role === "member" && user.id !== owner?.id).map((user) => ({ value: `user:${user.id}`, label: user.name, description: user.email })),
    ].filter((option) => !taken.has(option.value));
  }, [directory, shares, owner]);

  const addShare = (subjectValue: string) => {
    const [subjectType, subjectId] = subjectValue.split(":") as ["user" | "group", string];
    setShares((previous) => [...(previous ?? []), { subjectType, subjectId, level: newLevel }]);
    setNewSubject("");
  };

  const save = async () => {
    if (!shares) return;
    setSaving(true);
    try {
      await rightsApi.saveShares(target.resourceType, target.resourceId, shares);
      toast.success(t("Freigaben gespeichert"));
      onClose();
    } catch (saveError) {
      toast.error(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const levelOptions = (["view", "use", "manage"] as const).map((level) => ({ value: level, label: accessLevelLabel(level) }));

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-[15px]">{t("„{0}“ freigeben", target.name)}</DialogTitle>
        <DialogDescription className="text-[12px]">{levelHint(target.resourceType)}</DialogDescription>
      </DialogHeader>
      {!shares ? (
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      ) : (
        <div className="grid gap-3">
          <div className="grid gap-1">
            {owner && (
              <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px]">
                <User className="size-4 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{owner.name}</span>
                <span className="text-[12px] text-muted-foreground">{t("Ersteller · Verwalten")}</span>
              </div>
            )}
            {shares.map((share) => (
              <div key={subjectKey(share)} className="flex items-center gap-2 rounded-md px-2 py-1 text-[13px] hover:bg-muted/50">
                {share.subjectType === "group" ? <Users className="size-4 text-muted-foreground" /> : <User className="size-4 text-muted-foreground" />}
                <span className="min-w-0 flex-1 truncate">{nameOf(share)}</span>
                <OptionSelect
                  quiet
                  ariaLabel={t("Recht")}
                  options={levelOptions}
                  value={share.level}
                  onValueChange={(level) => setShares((previous) => (previous ?? []).map((candidate) => (subjectKey(candidate) === subjectKey(share) ? { ...candidate, level } : candidate)))}
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  aria-label={t("Entfernen")}
                  onClick={() => setShares((previous) => (previous ?? []).filter((candidate) => subjectKey(candidate) !== subjectKey(share)))}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
            ))}
            {!owner && shares.length === 0 && <p className="px-2 text-[13px] text-muted-foreground">{t("Noch mit niemandem geteilt.")}</p>}
          </div>
          {candidateOptions.length > 0 ? (
            <div className="flex items-center gap-2">
              <Combobox className="min-w-0 flex-1" size="sm" value={newSubject} options={candidateOptions} placeholder={t("Person oder Gruppe hinzufügen …")} searchPlaceholder={t("Suchen …")} onValueChange={addShare} />
              <OptionSelect ariaLabel={t("Recht")} options={levelOptions} value={newLevel} onValueChange={setNewLevel} />
            </div>
          ) : (
            directory && directory.users.filter((user) => user.role === "member").length === 0 && <p className="text-[12px] text-muted-foreground">{t("Lade zuerst Personen ein (Team → Menschen).")}</p>
          )}
          <p className="text-[12px] text-muted-foreground">{t("Owner und Admins haben immer Zugriff.")}</p>
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("Abbrechen")}
        </Button>
        <Button type="button" disabled={!shares || saving} onClick={() => void save()}>
          {saving && <Loader2 className="size-3.5 animate-spin" />} {t("Speichern")}
        </Button>
      </DialogFooter>
    </>
  );
}

/** "Freigeben" for a resource – only on a server with accounts and for whoever manages it. */
export function ShareButton(props: { resourceType: ResourceType; resourceId: string; name: string; access?: string; variant?: "icon" | "text" }) {
  const { multiUser } = usePermissions();
  if (!multiUser || !mayManage({ access: props.access })) return null;
  const open = () => openShareDialog({ resourceType: props.resourceType, resourceId: props.resourceId, name: props.name });
  if (props.variant === "text")
    return (
      <Button type="button" size="sm" variant="ghost" className="text-muted-foreground" onClick={open}>
        <UserPlus className="size-3.5" /> {t("Freigeben")}
      </Button>
    );
  return (
    <Button type="button" size="icon" variant="ghost" className="size-7 text-muted-foreground" onClick={open} aria-label={t("Freigeben")} title={t("Freigeben")}>
      <UserPlus className="size-3.5" />
    </Button>
  );
}
