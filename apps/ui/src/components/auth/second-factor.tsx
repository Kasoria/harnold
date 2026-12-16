import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
import { Check, Copy, Download, Loader2 } from "lucide-react";
import { authApi } from "@/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormField } from "@/components/form-field";
import { t } from "@/lib/i18n";

export const passkeysSupported = () => typeof window !== "undefined" && window.isSecureContext && browserSupportsWebAuthn();

/** "Mac", "iPhone", "Windows" … as a first name for a new passkey. */
export function deviceLabel(): string {
  const userAgent = navigator.userAgent;
  if (/iPhone/.test(userAgent)) return "iPhone";
  if (/iPad/.test(userAgent)) return "iPad";
  if (/Android/.test(userAgent)) return "Android";
  if (/Mac OS X/.test(userAgent)) return "Mac";
  if (/Windows/.test(userAgent)) return "Windows";
  if (/Linux/.test(userAgent)) return "Linux";
  return "Passkey";
}

/** Registers a passkey for the signed-in user; returns recovery codes when it is the first second factor. */
export async function registerPasskey(name: string): Promise<string[] | null> {
  const { ceremonyId, options } = await authApi.passkeyRegistrationOptions();
  const response = await startRegistration({ optionsJSON: options });
  return (await authApi.addPasskey(ceremonyId, response, name)).recoveryCodes;
}

/** WebAuthn cancellations are not errors worth a red toast. */
export const isPasskeyCancel = (passkeyError: unknown) => passkeyError instanceof Error && (passkeyError.name === "NotAllowedError" || passkeyError.name === "AbortError");

/** Authenticator app: password (optional) → QR code → first code → recovery codes. */
export function TotpSetup(props: { requirePassword: boolean; onDone: (recoveryCodes: string[]) => void; onCancel?: () => void; onError: (unknownError: unknown) => void }) {
  const [password, setPassword] = useState("");
  const [secret, setSecret] = useState<{ secret: string; uri: string } | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);

  const start = async () => {
    setBusy(true);
    try {
      setSecret(await authApi.totpSetup(password));
    } catch (setupError) {
      props.onError(setupError);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!props.requirePassword) void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (secret) QRCode.toDataURL(secret.uri, { margin: 1, width: 200 }).then(setQrDataUrl).catch(props.onError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secret]);

  const confirm = async () => {
    setBusy(true);
    try {
      props.onDone((await authApi.totpEnable(code)).recoveryCodes);
    } catch (enableError) {
      props.onError(enableError);
    } finally {
      setBusy(false);
    }
  };

  if (!secret) {
    if (!props.requirePassword) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
    return (
      <form
        className="grid gap-3"
        onSubmit={(submitEvent) => {
          submitEvent.preventDefault();
          void start();
        }}
      >
        <FormField label={t("Passwort bestätigen")} htmlFor="totp-password">
          <Input id="totp-password" type="password" autoComplete="current-password" autoFocus value={password} onChange={(changeEvent) => setPassword(changeEvent.target.value)} />
        </FormField>
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={!password || busy}>
            {busy && <Loader2 className="size-3.5 animate-spin" />} {t("Weiter")}
          </Button>
          {props.onCancel && (
            <Button type="button" size="sm" variant="ghost" onClick={props.onCancel}>
              {t("Abbrechen")}
            </Button>
          )}
        </div>
      </form>
    );
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void confirm();
      }}
    >
      <p className="text-[13px] text-muted-foreground">{t("QR-Code mit der Authenticator-App scannen (z. B. 1Password, Google Authenticator) und den angezeigten Code eingeben.")}</p>
      <div className="flex flex-wrap items-center gap-4">
        {qrDataUrl ? <img src={qrDataUrl} alt={t("QR-Code")} className="size-40 rounded-lg border bg-white p-1" /> : <div className="size-40 rounded-lg border bg-muted" />}
        <div className="grid min-w-0 gap-1.5">
          <span className="text-[12px] text-muted-foreground">{t("Oder Schlüssel eingeben:")}</span>
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[12px] break-all hover:bg-muted"
            onClick={() => {
              void navigator.clipboard.writeText(secret.secret);
              setSecretCopied(true);
            }}
          >
            {secret.secret.match(/.{1,4}/g)?.join(" ")}
            {secretCopied ? <Check className="size-3.5 shrink-0" /> : <Copy className="size-3.5 shrink-0 text-muted-foreground" />}
          </button>
        </div>
      </div>
      <FormField label={t("Code aus der App")} htmlFor="totp-code">
        <Input
          id="totp-code"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          className="w-40 font-mono tracking-widest"
          placeholder="123456"
          value={code}
          onChange={(changeEvent) => setCode(changeEvent.target.value.replace(/[^\d]/g, "").slice(0, 6))}
        />
      </FormField>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={code.length !== 6 || busy}>
          {busy && <Loader2 className="size-3.5 animate-spin" />} {t("Aktivieren")}
        </Button>
        {props.onCancel && (
          <Button type="button" size="sm" variant="ghost" onClick={props.onCancel}>
            {t("Abbrechen")}
          </Button>
        )}
      </div>
    </form>
  );
}

/** Shown once after they are created. */
export function RecoveryCodes(props: { codes: string[]; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const text = props.codes.join("\n");
  const download = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([`Harnold – ${t("Wiederherstellungscodes")}\n\n${text}\n`], { type: "text/plain" }));
    link.download = "harnold-wiederherstellungscodes.txt";
    link.click();
    URL.revokeObjectURL(link.href);
  };
  return (
    <div className="grid gap-3">
      <p className="text-[13px] text-muted-foreground">{t("Mit diesen Codes kommst du rein, falls du dein Gerät verlierst. Jeder Code geht einmal. Sicher aufbewahren – sie werden nur jetzt angezeigt.")}</p>
      <div className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg border bg-muted/40 p-3 font-mono text-[13px]">
        {props.codes.map((code) => (
          <span key={code}>{code}</span>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => {
            void navigator.clipboard.writeText(text);
            setCopied(true);
          }}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {t("Kopieren")}
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={download}>
          <Download className="size-3.5" /> {t("Herunterladen")}
        </Button>
        <Button type="button" size="sm" className="ml-auto" onClick={props.onClose}>
          {t("Gespeichert")}
        </Button>
      </div>
    </div>
  );
}
