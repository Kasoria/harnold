import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { t } from "@/lib/i18n";

type ErrorBoundaryProps = {
  children: ReactNode;
  /** A change (e.g. other screen/session) clears the error and renders the children again. */
  resetKey?: string;
  /** Short name of the area for the message, e.g. "Chat". */
  area?: string;
  /** Whole app: centered on a full page. */
  fullPage?: boolean;
};

type ErrorBoundaryState = { error: Error | null; resetKey?: string };

/** Catches render errors of one area so the rest of Harnold stays usable (instead of a blank app). */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: ErrorBoundaryProps, state: ErrorBoundaryState): Partial<ErrorBoundaryState> | null {
    return props.resetKey !== state.resetKey ? { error: null, resetKey: props.resetKey } : null;
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error(`[Harnold] ${this.props.area ?? "UI"}:`, error, errorInfo.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" className={this.props.fullPage ? "flex h-dvh items-center justify-center p-6" : "flex h-full items-center justify-center p-6"}>
        <div className="grid max-w-md gap-3 text-center">
          <AlertTriangle className="mx-auto size-6 text-destructive" />
          <h2 className="text-[15px] font-semibold">{this.props.area ? t("{0}: Anzeige fehlgeschlagen", this.props.area) : t("Anzeige fehlgeschlagen")}</h2>
          <p className="text-[12.5px] text-muted-foreground">{t("Ein Fehler in diesem Bereich. Der Rest von Harnold läuft weiter.")}</p>
          <pre className="max-h-32 overflow-auto rounded-md bg-muted px-3 py-2 text-left font-mono text-[11.5px] whitespace-pre-wrap">{error.message}</pre>
          <div className="flex justify-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => this.setState({ error: null })}>
              <RotateCcw className="size-3.5" /> {t("Erneut versuchen")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => window.location.reload()}>
              <RefreshCw className="size-3.5" /> {t("Neu laden")}
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
