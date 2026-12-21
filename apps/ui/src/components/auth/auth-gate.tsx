import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { browserSupportsWebAuthnAutofill, startAuthentication, WebAuthnAbortService } from "@simplewebauthn/browser";
import { Fingerprint, KeyRound, Loader2 } from "lucide-react";
import { authApi, authClient, authLostEventName, clearStoredToken, storeDeviceToken } from "@/api";
import type { AuthState, LoginResult, OpenInvitation, SecondFactorMethod } from "@/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormField } from "@/components/form-field";
import { HarnoldSymbol } from "@/components/harnold-logo";
import { isPasskeyCancel, passkeysSupported, RecoveryCodes, registerPasskey, deviceLabel, TotpSetup } from "./second-factor";
import { t } from "@/lib/i18n";

type AuthContextValue = { state: AuthState; refresh: () => Promise<void>; logout: () => Promise<void> };
const AuthContext = createContext<AuthContextValue | null>(null);

/** Who is signed in (null user = local Core without login, or signed in with the access token). */
export function useAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}

/**
 * What the signed-in person may do in the workspace. `multiUser` = server with accounts (sharing UI shown);
 * `isAdmin` = owner/admin, access token or a local Core without login.
 */
export function usePermissions(): { multiUser: boolean; isAdmin: boolean; userId: string | null } {
  const auth = useAuth();
  const user = auth?.state.via === "user" ? auth.state.user : null;
  return { multiUser: Boolean(auth?.state.authRequired), isAdmin: !user || user.role !== "member", userId: user?.id ?? null };
}

/** Rights on an item from the API; absent = full access (local Core, access token, older Core). */
export const mayManage = (item: { access?: string } | null | undefined) => !item?.access || item.access === "manage";
export const mayUse = (item: { access?: string } | null | undefined) => !item?.access || item.access === "manage" || item.access === "use" || item.access === "write";

/** Invitation / password reset link opened in the browser: /invite/<token>, /reset/<token>. */
const linkMatch = typeof window !== "undefined" ? window.location.pathname.match(/^\/(invite|reset)\/([A-Za-z0-9_-]+)\/?$/) : null;

const errorText = (unknownError: unknown) => (unknownError instanceof Error ? unknownError.message : String(unknownError));

/** After signing in: keep a device token (desktop app with remote Core) and start the app fresh. */
function completeLogin(result: LoginResult): boolean {
  if (!result.ok || !("user" in result)) return false;
  storeDeviceToken(result.deviceToken);
  window.location.replace(linkMatch ? "/" : window.location.href);
  return true;
}

export async function logout(): Promise<void> {
  await authApi.logout().catch(() => undefined);
  clearStoredToken();
  window.location.replace(linkMatch ? "/" : window.location.href.split("#")[0]);
}

/**
 * Server mode: login (password, authenticator app, passkey), first setup with the access token, invitation and reset links,
 * and the mandatory 2FA setup. A local Core without access token renders the app directly.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState | null>(null);
  const [unreachable, setUnreachable] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setState(await authApi.state());
      setUnreachable(false);
    } catch {
      // Core unreachable: let the app show its own connection error.
      setUnreachable(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onAuthLost = () => void refresh();
    window.addEventListener(authLostEventName, onAuthLost);
    return () => window.removeEventListener(authLostEventName, onAuthLost);
  }, [refresh]);

  if (unreachable) return <>{children}</>;
  if (!state) return null;
  const signedIn = !state.authRequired || state.via === "token" || state.via === "user";

  let screen: ReactNode = null;
  if (linkMatch && state.authRequired) screen = <LinkScreen kind={linkMatch[1] as "invite" | "reset"} token={linkMatch[2]} />;
  else if (state.setupRequired && state.via !== "token") screen = <SetupScreen />;
  else if (!signedIn) screen = <LoginScreen />;
  else if (state.secondFactorSetupRequired) screen = <ForcedSecondFactorScreen onDone={() => window.location.reload()} />;

  if (screen) return <AuthFrame>{screen}</AuthFrame>;
  return <AuthContext.Provider value={{ state, refresh, logout }}>{children}</AuthContext.Provider>;
}

function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-10">
      <div className="grid w-full max-w-sm animate-in gap-6 fade-in duration-200">
        <HarnoldSymbol className="size-10" />
        {children}
      </div>
    </div>
  );
}

function ErrorLine({ message }: { message: string }) {
  return message ? <p className="text-[13px] text-destructive">{message}</p> : null;
}

// ------------------------------------------------------------------ login

function LoginScreen() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [secondFactor, setSecondFactor] = useState<{ loginId: string; methods: SecondFactorMethod[] } | null>(null);
  const [tokenMode, setTokenMode] = useState(false);
  // Bumped after a passkey button flow ended, so the autofill offer is set up again.
  const [autofillRound, setAutofillRound] = useState(0);
  const offersPasskeys = authClient === "browser" && passkeysSupported();

  /**
   * Passkeys in the autofill of the e-mail field ("conditional UI"). On iOS this is the reliable way to reach
   * passkeys of third-party apps (Bitwarden, 1Password …): they show up above the keyboard, no QR-code sheet.
   * The request stays open in the background; it is renewed before the server forgets its challenge.
   */
  useEffect(() => {
    if (!offersPasskeys || tokenMode || secondFactor) return;
    let stopped = false;
    let renewTimer: ReturnType<typeof setTimeout> | undefined;
    const offerPasskeys = async () => {
      if (stopped || !(await browserSupportsWebAuthnAutofill().catch(() => false))) return;
      renewTimer = setTimeout(() => void offerPasskeys(), 4 * 60_000);
      try {
        const { ceremonyId, options } = await authApi.passkeyLoginOptions();
        if (stopped) return;
        const credential = await startAuthentication({ optionsJSON: options, useBrowserAutofill: true });
        clearTimeout(renewTimer);
        setBusy(true);
        completeLogin(await authApi.passkeyLogin(ceremonyId, credential));
      } catch (autofillError) {
        // Aborted = renewed, the button took over, or the screen changed – nothing to show.
        if (!stopped && !isPasskeyCancel(autofillError)) {
          clearTimeout(renewTimer);
          setBusy(false);
          setError(errorText(autofillError));
        }
      }
    };
    void offerPasskeys();
    return () => {
      stopped = true;
      clearTimeout(renewTimer);
      WebAuthnAbortService.cancelCeremony();
    };
  }, [offersPasskeys, tokenMode, secondFactor, autofillRound]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (actionError) {
      if (!isPasskeyCancel(actionError)) setError(errorText(actionError));
    } finally {
      setBusy(false);
    }
  };

  const signIn = () =>
    run(async () => {
      const result = await authApi.login(email, password);
      if (!result.ok && "secondFactor" in result) setSecondFactor(result.secondFactor);
      else completeLogin(result);
    });

  // The button's request replaces the autofill one (one WebAuthn request at a time); afterwards autofill is offered again.
  const signInWithPasskey = () =>
    run(async () => {
      try {
        const { ceremonyId, options } = await authApi.passkeyLoginOptions();
        completeLogin(await authApi.passkeyLogin(ceremonyId, await startAuthentication({ optionsJSON: options })));
      } finally {
        setAutofillRound((round) => round + 1);
      }
    });

  if (tokenMode) return <TokenLogin onBack={() => setTokenMode(false)} />;
  if (secondFactor) return <SecondFactorStep loginId={secondFactor.loginId} methods={secondFactor.methods} onBack={() => setSecondFactor(null)} />;

  return (
    <form
      className="grid gap-4"
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void signIn();
      }}
    >
      <h1 className="text-lg font-semibold">{t("Bei Harnold anmelden")}</h1>
      <FormField label={t("E-Mail")} htmlFor="login-email">
        <Input id="login-email" type="email" autoComplete="username webauthn" autoFocus value={email} onChange={(changeEvent) => setEmail(changeEvent.target.value)} />
      </FormField>
      <FormField label={t("Passwort")} htmlFor="login-password">
        <Input id="login-password" type="password" autoComplete="current-password" value={password} onChange={(changeEvent) => setPassword(changeEvent.target.value)} />
      </FormField>
      <ErrorLine message={error} />
      <Button type="submit" disabled={!email.trim() || !password || busy}>
        {busy && <Loader2 className="size-3.5 animate-spin" />} {t("Anmelden")}
      </Button>
      {offersPasskeys && (
        <Button type="button" variant="secondary" disabled={busy} onClick={() => void signInWithPasskey()}>
          <Fingerprint className="size-4" /> {t("Mit Passkey anmelden")}
        </Button>
      )}
      <button type="button" className="justify-self-start text-[12px] text-muted-foreground underline-offset-2 hover:underline" onClick={() => setTokenMode(true)}>
        {t("Mit Zugriffs-Token anmelden")}
      </button>
    </form>
  );
}

function SecondFactorStep(props: { loginId: string; methods: SecondFactorMethod[]; onBack: () => void }) {
  const [code, setCode] = useState("");
  const [recoveryMode, setRecoveryMode] = useState(!props.methods.includes("totp"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canUsePasskey = props.methods.includes("passkey") && authClient === "browser" && passkeysSupported();

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (actionError) {
      if (!isPasskeyCancel(actionError)) setError(errorText(actionError));
    } finally {
      setBusy(false);
    }
  };

  const submitCode = () => run(async () => void completeLogin(await authApi.loginSecondFactor(props.loginId, code)));
  const usePasskey = () =>
    run(async () => {
      const { ceremonyId, options } = await authApi.passkeyLoginOptions(props.loginId);
      completeLogin(await authApi.passkeyLogin(ceremonyId, await startAuthentication({ optionsJSON: options })));
    });

  useEffect(() => {
    // Passkey only (no app): ask for it right away.
    if (canUsePasskey && !props.methods.includes("totp")) void usePasskey();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <form
      className="grid gap-4"
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void submitCode();
      }}
    >
      <h1 className="text-lg font-semibold">{t("Bestätigen")}</h1>
      <FormField label={recoveryMode ? t("Wiederherstellungscode") : t("Code aus der Authenticator-App")} htmlFor="second-factor-code">
        <Input
          id="second-factor-code"
          autoFocus
          autoComplete="one-time-code"
          inputMode={recoveryMode ? "text" : "numeric"}
          className="font-mono tracking-widest"
          placeholder={recoveryMode ? "xxxxx-xxxxx" : "123456"}
          value={code}
          onChange={(changeEvent) => setCode(recoveryMode ? changeEvent.target.value.trim() : changeEvent.target.value.replace(/[^\d]/g, "").slice(0, 6))}
        />
      </FormField>
      <ErrorLine message={error} />
      <Button type="submit" disabled={(recoveryMode ? code.length < 8 : code.length !== 6) || busy}>
        {busy && <Loader2 className="size-3.5 animate-spin" />} {t("Anmelden")}
      </Button>
      {canUsePasskey && (
        <Button type="button" variant="secondary" disabled={busy} onClick={() => void usePasskey()}>
          <Fingerprint className="size-4" /> {t("Passkey verwenden")}
        </Button>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-foreground">
        <button type="button" className="underline-offset-2 hover:underline" onClick={props.onBack}>
          {t("Zurück")}
        </button>
        {props.methods.includes("totp") && (
          <button
            type="button"
            className="underline-offset-2 hover:underline"
            onClick={() => {
              setRecoveryMode((previous) => !previous);
              setCode("");
            }}
          >
            {recoveryMode ? t("Code aus der App verwenden") : t("Wiederherstellungscode verwenden")}
          </button>
        )}
      </div>
    </form>
  );
}

function TokenLogin(props: { onBack: () => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const submit = async () => {
    storeDeviceToken(token.trim());
    try {
      const state = await fetch(`${localStorage.getItem("harnold.coreUrl") ?? ""}/api/auth/state`, { headers: { authorization: `Bearer ${token.trim()}` } }).then((response) => response.json() as Promise<AuthState>);
      if (state.via !== "token") throw new Error();
      window.location.reload();
    } catch {
      clearStoredToken();
      setError(t("Token ungültig."));
    }
  };
  return (
    <form
      className="grid gap-4"
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void submit();
      }}
    >
      <h1 className="text-lg font-semibold">{t("Mit Zugriffs-Token anmelden")}</h1>
      <FormField label={t("Zugriffs-Token")} htmlFor="access-token">
        <Input id="access-token" type="password" autoFocus value={token} onChange={(changeEvent) => setToken(changeEvent.target.value)} />
      </FormField>
      <ErrorLine message={error} />
      <Button type="submit" disabled={!token.trim()}>
        <KeyRound className="size-4" /> {t("Anmelden")}
      </Button>
      <button type="button" className="justify-self-start text-[12px] text-muted-foreground underline-offset-2 hover:underline" onClick={props.onBack}>
        {t("Zurück")}
      </button>
    </form>
  );
}

// ------------------------------------------------------------------ first setup, links

function AccountFields(props: {
  values: { name: string; email: string; password: string };
  onChange: (values: { name: string; email: string; password: string }) => void;
  emailFixed?: string | null;
  passwordOnly?: boolean;
}) {
  const update = (changes: Partial<typeof props.values>) => props.onChange({ ...props.values, ...changes });
  return (
    <>
      {!props.passwordOnly && (
        <>
          <FormField label={t("Name")} htmlFor="account-name">
            <Input id="account-name" autoComplete="name" value={props.values.name} onChange={(changeEvent) => update({ name: changeEvent.target.value })} />
          </FormField>
          <FormField label={t("E-Mail")} htmlFor="account-email">
            <Input id="account-email" type="email" autoComplete="username" value={props.values.email} onChange={(changeEvent) => update({ email: changeEvent.target.value })} />
          </FormField>
        </>
      )}
      {props.emailFixed && <input type="email" autoComplete="username" value={props.emailFixed} readOnly hidden />}
      <FormField label={props.passwordOnly ? t("Neues Passwort") : t("Passwort")} htmlFor="account-password">
        <Input
          id="account-password"
          type="password"
          autoComplete="new-password"
          placeholder={t("mindestens 10 Zeichen")}
          value={props.values.password}
          onChange={(changeEvent) => update({ password: changeEvent.target.value })}
        />
      </FormField>
    </>
  );
}

function SetupScreen() {
  const [accessToken, setAccessToken] = useState("");
  const [values, setValues] = useState({ name: "", email: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      completeLogin(await authApi.setup({ accessToken: accessToken.trim(), ...values }));
    } catch (setupError) {
      setError(errorText(setupError));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="grid gap-4"
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void submit();
      }}
    >
      <div className="grid gap-1">
        <h1 className="text-lg font-semibold">{t("Harnold einrichten")}</h1>
        <p className="text-[13px] text-muted-foreground">{t("Lege das Owner-Konto an. Zur Bestätigung brauchst du das Zugriffs-Token des Servers.")}</p>
      </div>
      <FormField label={t("Zugriffs-Token")} htmlFor="setup-token">
        <Input id="setup-token" type="password" autoFocus value={accessToken} onChange={(changeEvent) => setAccessToken(changeEvent.target.value)} />
      </FormField>
      <AccountFields values={values} onChange={setValues} />
      <ErrorLine message={error} />
      <Button type="submit" disabled={!accessToken.trim() || !values.name.trim() || !values.email.trim() || values.password.length < 10 || busy}>
        {busy && <Loader2 className="size-3.5 animate-spin" />} {t("Konto anlegen")}
      </Button>
    </form>
  );
}

function LinkScreen(props: { kind: "invite" | "reset"; token: string }) {
  const [invitation, setInvitation] = useState<OpenInvitation | null>(null);
  const [loadError, setLoadError] = useState("");
  const [values, setValues] = useState({ name: "", email: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [passwordChanged, setPasswordChanged] = useState(false);

  useEffect(() => {
    authApi
      .openInvitation(props.token)
      .then(setInvitation)
      .catch((openError) => setLoadError(errorText(openError)));
  }, [props.token]);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await authApi.acceptInvitation(props.token, values);
      if (!completeLogin(result)) setPasswordChanged(true);
    } catch (acceptError) {
      setError(errorText(acceptError));
    } finally {
      setBusy(false);
    }
  };

  const toLogin = (
    <Button type="button" variant="secondary" onClick={() => window.location.replace("/")}>
      {t("Zur Anmeldung")}
    </Button>
  );
  if (loadError) {
    return (
      <div className="grid gap-4">
        <h1 className="text-lg font-semibold">{t("Link ungültig oder abgelaufen.")}</h1>
        <p className="text-[13px] text-muted-foreground">{t("Bitte einen Admin um einen neuen Link.")}</p>
        {toLogin}
      </div>
    );
  }
  if (!invitation) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  if (passwordChanged) {
    return (
      <div className="grid gap-4">
        <h1 className="text-lg font-semibold">{t("Passwort geändert")}</h1>
        <p className="text-[13px] text-muted-foreground">{t("Melde dich jetzt mit dem neuen Passwort und deinem zweiten Faktor an.")}</p>
        {toLogin}
      </div>
    );
  }

  const isReset = invitation.kind === "reset";
  const complete = values.password.length >= 10 && (isReset || (values.name.trim() && values.email.trim()));
  return (
    <form
      className="grid gap-4"
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void submit();
      }}
    >
      <div className="grid gap-1">
        <h1 className="text-lg font-semibold">{isReset ? t("Neues Passwort") : t("Willkommen bei Harnold")}</h1>
        <p className="text-[13px] text-muted-foreground">
          {isReset ? (invitation.email ?? "") : invitation.role === "admin" ? t("Du wurdest als Admin eingeladen.") : t("Du wurdest eingeladen. Lege dein Konto an.")}
        </p>
      </div>
      <AccountFields values={values} onChange={setValues} passwordOnly={isReset} emailFixed={invitation.email} />
      <ErrorLine message={error} />
      <Button type="submit" disabled={!complete || busy}>
        {busy && <Loader2 className="size-3.5 animate-spin" />} {isReset ? t("Passwort speichern") : t("Konto anlegen")}
      </Button>
    </form>
  );
}

// ------------------------------------------------------------------ mandatory 2FA

function ForcedSecondFactorScreen(props: { onDone: () => void }) {
  const [method, setMethod] = useState<"choose" | "totp">("choose");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const addPasskey = async () => {
    setBusy(true);
    setError("");
    try {
      const codes = await registerPasskey(deviceLabel());
      if (codes) setRecoveryCodes(codes);
      else props.onDone();
    } catch (passkeyError) {
      if (!isPasskeyCancel(passkeyError)) setError(errorText(passkeyError));
    } finally {
      setBusy(false);
    }
  };

  if (recoveryCodes) {
    return (
      <div className="grid gap-4">
        <h1 className="text-lg font-semibold">{t("Wiederherstellungscodes")}</h1>
        <RecoveryCodes codes={recoveryCodes} onClose={props.onDone} />
      </div>
    );
  }
  return (
    <div className="grid gap-4">
      <div className="grid gap-1">
        <h1 className="text-lg font-semibold">{t("Zwei-Faktor-Anmeldung einrichten")}</h1>
        <p className="text-[13px] text-muted-foreground">{t("Auf diesem Server ist ein zweiter Faktor Pflicht.")}</p>
      </div>
      {method === "totp" ? (
        <TotpSetup requirePassword={false} onDone={setRecoveryCodes} onCancel={() => setMethod("choose")} onError={(setupError) => setError(errorText(setupError))} />
      ) : (
        <>
          <Button type="button" onClick={() => setMethod("totp")}>
            <KeyRound className="size-4" /> {t("Authenticator-App")}
          </Button>
          {authClient === "browser" && passkeysSupported() && (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void addPasskey()}>
              <Fingerprint className="size-4" /> {t("Passkey")}
            </Button>
          )}
        </>
      )}
      <ErrorLine message={error} />
      <button type="button" className="justify-self-start text-[12px] text-muted-foreground underline-offset-2 hover:underline" onClick={() => void logout()}>
        {t("Abmelden")}
      </button>
    </div>
  );
}
