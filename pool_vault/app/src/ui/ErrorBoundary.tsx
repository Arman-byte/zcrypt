// What the page shows when a part of it throws while rendering, instead of a blank screen.

import { Component, ErrorInfo, ReactNode } from "react";
import { Notice } from "./components";

interface Props {
  children: ReactNode;
  resetKey?: unknown;
  whole?: boolean;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // The browser console only, for whoever is looking at this machine.
    console.error("the page failed to render", error, info.componentStack);
  }

  componentDidUpdate(previous: Props): void {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className={this.props.whole ? "page narrow" : undefined}>
        <Notice tone="bad" title={this.props.whole ? "The app stopped working" : "This page stopped working"}>
          <p>
            Your funds aren't affected: nothing is held by this page. Your notes are on chain and come back when your
            wallet signs again, and a spend already sent to the relayer goes ahead without it.
          </p>
          <p>
            What went wrong: <code>{error.message || error.name}</code>. This stays on your screen — nothing about it is
            sent anywhere.
          </p>
          <div className="actions">
            {!this.props.whole && (
              <button className="btn secondary small" onClick={() => this.setState({ error: null })}>
                Try again
              </button>
            )}
            <button className="btn small" onClick={() => window.location.reload()}>
              Reload the page
            </button>
          </div>
        </Notice>
      </div>
    );
  }
}
