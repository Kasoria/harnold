import { useEffect, useState } from "react";
import { Fingerprint, KeyRound, Laptop, Loader2, LogOut, Pencil, Smartphone, Trash2 } from "lucide-react";
import { authApi, authClient } from "@/api";
import type { AccountView } from "@/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormField, formatRelativeTime } from "@/components/form-field";
import { SavedCheck, useSavedFlash } from "@/components/save-feedback";
import { confirmAction } from "@/components/confirm-dialog";
import { askForText } from "@/components/text-prompt-dialog";
import { logout } from "@/components/auth/auth-gate";
import { deviceLabel, isPasskeyCancel, passkeysSupported, RecoveryCodes, registerPasskey, TotpSetup } from "@/components/auth/second-factor";
import { toast } from "@/lib/toast";
import { t } from "@/lib/i18n";

const sectionTitle = "text-[12px] font-medium text-muted-foreground uppercase tracking-wide";

/** Short device name from a user agent ("Chrome · Mac"). */
function describeUserAgent(userAgent: string): string {
  const browser = /Edg\//.test(userAgent) ? "Edge" : /Firefox\//.test(userAgent) ? "Firefox" : /Chrome\//.test(userAgent) ? "Chrome" : /Safari\//.test(userAgent) ? "Safari" : "";
  const system = /iPhone/.test(userAgent) ? "iPhone" : /iPad/.test(userAgent) ? "iPad" : /Android/.test(userAgent) ? "Android" : /Mac OS X/.test(userAgent) ? "Mac" : /Windows/.test(userAgent) ? "Windows" : /Linux/.test(userAgent) ? "Linux" : "";
  return [browser, system].filter(Boolean).join(" · ") || t("Unbekanntes Gerät");
}

/** Own account on a server instance: profile, password, 2FA, passkeys, signed-in devices. */
export function AccountSection(props: { onError: (unknownError: unknown) => void }) {
  const [account, setAccount] = useState<AccountView | null>(null);
  const [profile, setProfile] = useState({ name: "", email: "" });
  const [passwords, setPasswords] = useState({ current: "", next: "" });
  const [totpSetupOpen, setTotpSetupOpen] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const profileSaved = useSavedFlash();
  const passwordSaved = useSavedFlash();
  const { onError } = props;

  const reload = () =>
    authApi
      .account()
      .then((loadedAccount) => {
        setAccount(loadedAccount);
        setProfile({ name: loadedAccount.user.name, email: loadedAccount.user.email });
      })
      .catch(onError);
  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runAction = async (actionKey: string, action: () => Promise<void>) => {
    setBusyAction(actionKey);
    try {
      await action();
    } catch (actionError) {
      if (!isPasskeyCancel(actionError)) onError(actionError);
    } finally {
      setBusyAction(null);
    }
  };

  const askPassword = () => askForText({ title: t("Passwort bestätigen"), type: "password", confirmLabel: t("Weiter") });

  if (!account) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  const { user } = account;
  const lastSecondFactor = account.requireSecondFactor && Number(user.totpEnabled) + user.passkeyCount <= 1;

  return (
    <div className="grid gap-8">
      <section className="grid gap-3">
        <h3 className={sectionTitle}>{t("Profil")}</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <FormField label={t("Name")} htmlFor="account-profile-name">
            <Input id="account-profile-name" value={profile.name} onChange={(changeEvent) => setProfile({ ...profile, name: changeEvent.target.value })} />
          </FormField>
          <FormField label={t("E-Mail")} htmlFor="account-profile-email">
            <Input id="account-profile-email" type="email" value={profile.email} onChange={(changeEvent) => setProfile({ ...profile, email: changeEvent.target.value })} />
          </FormField>
        </div>
        <Button
          size="sm"
          className="justify-self-start"
          disabled={busyAction === "profile" || (profile.name === user.name && profile.email === user.email)}
          onClick={() =>
            void runAction("profile", async () => {
              await authApi.updateAccount(profile);
              profileSaved.flashSaved();
              await reload();
            })
          }
        >
          {busyAction === "profile" && <Loader2 className="size-3.5 animate-spin" />} {t("Speichern")}
          <SavedCheck saved={profileSaved.saved} />
        </Button>
      </section>

      <section className="grid gap-3">
        <h3 className={sectionTitle}>{t("Passwort")}</h3>
        <form
          className="grid gap-3"
          onSubmit={(submitEvent) => {
            submitEvent.preventDefault();
            void runAction("password", async () => {
              await authApi.changePassword(passwords.current, passwords.next);
              setPasswords({ current: "", next: "" });
              passwordSaved.flashSaved();
              toast.success(t("Passwort geändert. Andere Geräte wurden abgemeldet."));
              await reload();
            });
          }}
        >
          <input type="email" autoComplete="username" value={user.email} readOnly hidden />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField label={t("Aktuelles Passwort")} htmlFor="account-current-password">
              <Input id="account-current-password" type="password" autoComplete="current-password" value={passwords.current} onChange={(changeEvent) => setPasswords({ ...passwords, current: changeEvent.target.value })} />
            </FormField>
            <FormField label={t("Neues Passwort")} htmlFor="account-new-password">
              <Input
                id="account-new-password"
                type="password"
                autoComplete="new-password"
                placeholder={t("mindestens 10 Zeichen")}
                value={passwords.next}
                onChange={(changeEvent) => setPasswords({ ...passwords, next: changeEvent.target.value })}
              />
            </FormField>
          </div>
          <Button type="submit" size="sm" className="justify-self-start" disabled={!passwords.current || passwords.next.length < 10 || busyAction === "password"}>
            {busyAction === "password" && <Loader2 className="size-3.5 animate-spin" />} {t("Passwort ändern")}
            <SavedCheck saved={passwordSaved.saved} />
          </Button>
        </form>
      </section>

      <section className="grid gap-3">
        <h3 className={sectionTitle}>{t("Zwei-Faktor-Anmeldung")}</h3>
        {recoveryCodes ? (
          <RecoveryCodes codes={recoveryCodes} onClose={() => setRecoveryCodes(null)} />
        ) : totpSetupOpen ? (
          <TotpSetup
            requirePassword
            onDone={(codes) => {
              setTotpSetupOpen(false);
              setRecoveryCodes(codes);
              void reload();
            }}
            onCancel={() => setTotpSetupOpen(false)}
            onError={onError}
          />
        ) : (
          <>
            <div className="flex items-center gap-3 rounded-lg border px-3 py-2.5">
              <KeyRound className="size-4 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium">{t("Authenticator-App")}</div>
                <div className="text-[12px] text-muted-foreground">{user.totpEnabled ? t("Aktiv") : t("Nicht eingerichtet")}</div>
              </div>
              {user.totpEnabled ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground hover:text-destructive"
                  disabled={lastSecondFactor || busyAction === "totp-off"}
                  title={lastSecondFactor ? t("Auf diesem Server ist ein zweiter Faktor Pflicht.") : undefined}
                  onClick={() =>
                    void runAction("totp-off", async () => {
                      const password = await askPassword();
                      if (!password) return;
                      await authApi.totpDisable(password);
                      toast.success(t("Authenticator-App entfernt"));
                      await reload();
                    })
                  }
                >
                  {t("Entfernen")}
                </Button>
              ) : (
                <Button size="sm" variant="secondary" onClick={() => setTotpSetupOpen(true)}>
                  {t("Einrichten")}
                </Button>
              )}
            </div>

            <div className="grid gap-1.5 rounded-lg border px-3 py-2.5">
              <div className="flex items-center gap-3">
                <Fingerprint className="size-4 text-muted-foreground" />
                <div className="min-w-0 flex-1 text-[13px] font-medium">{t("Passkeys")}</div>
                {authClient === "browser" && passkeysSupported() && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyAction === "passkey-add"}
                    onClick={() =>
                      void runAction("passkey-add", async () => {
                        const codes = await registerPasskey(deviceLabel());
                        toast.success(t("Passkey hinzugefügt"));
                        if (codes) setRecoveryCodes(codes);
                        await reload();
                      })
                    }
                  >
                    {busyAction === "passkey-add" && <Loader2 className="size-3.5 animate-spin" />} {t("Hinzufügen")}
                  </Button>
                )}
              </div>
              {account.passkeys.map((passkey) => (
                <div key={passkey.id} className="flex items-center gap-2 pl-7 text-[12.5px]">
                  <span className="min-w-0 flex-1 truncate">
                    {passkey.name}
                    <span className="text-muted-foreground"> · {passkey.lastUsedAt ? t("zuletzt {0}", formatRelativeTime(passkey.lastUsedAt)) : t("noch nicht benutzt")}</span>
                  </span>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7 text-muted-foreground"
                    aria-label={t("Umbenennen")}
                    onClick={() =>
                      void runAction("passkey-rename", async () => {
                        const name = await askForText({ title: t("Passkey umbenennen"), initialValue: passkey.name, confirmLabel: t("Speichern") });
                        if (!name?.trim()) return;
                        await authApi.renamePasskey(passkey.id, name);
                        await reload();
                      })
                    }
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7 text-muted-foreground hover:text-destructive"
                    aria-label={t("Entfernen")}
                    disabled={lastSecondFactor}
                    onClick={() =>
                      void runAction("passkey-remove", async () => {
                        if (!(await confirmAction({ title: t("Passkey „{0}“ entfernen?", passkey.name), confirmLabel: t("Entfernen") }))) return;
                        await authApi.removePasskey(passkey.id);
                        toast.success(t("Passkey entfernt"));
                        await reload();
                      })
                    }
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>

            {(user.totpEnabled || user.passkeyCount > 0) && (
              <div className="flex items-center gap-3 text-[12.5px] text-muted-foreground">
                <span className="flex-1">{t("{0} Wiederherstellungscodes übrig", user.recoveryCodesLeft)}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void runAction("recovery", async () => {
                      const password = await askPassword();
                      if (!password) return;
                      setRecoveryCodes((await authApi.regenerateRecoveryCodes(password)).recoveryCodes);
                      await reload();
                    })
                  }
                >
                  {t("Neue Codes erzeugen")}
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      <section className="grid gap-2">
        <h3 className={sectionTitle}>{t("Angemeldete Geräte")}</h3>
        {account.sessions.map((session) => (
          <div key={session.id} className="flex items-center gap-3 rounded-lg border px-3 py-2">
            {session.kind === "device" || /iPhone|Android/.test(session.userAgent) ? <Smartphone className="size-4 text-muted-foreground" /> : <Laptop className="size-4 text-muted-foreground" />}
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px]">
                {session.kind === "device" ? t("Harnold-App") : describeUserAgent(session.userAgent)}
                {session.current && <span className="text-muted-foreground"> · {t("dieses Gerät")}</span>}
              </div>
              <div className="truncate text-[11.5px] text-muted-foreground">
                {session.ip} · {t("aktiv {0}", formatRelativeTime(session.lastSeenAt))}
              </div>
            </div>
            {!session.current && (
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground"
                onClick={() =>
                  void runAction(`session-${session.id}`, async () => {
                    await authApi.endSession(session.id);
                    await reload();
                  })
                }
              >
                {t("Abmelden")}
              </Button>
            )}
          </div>
        ))}
        <Button size="sm" variant="secondary" className="mt-2 justify-self-start" onClick={() => void logout()}>
          <LogOut className="size-3.5" /> {t("Abmelden")}
        </Button>
      </section>
    </div>
  );
}
