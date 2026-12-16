import type { AgentStatus } from "@arcue/protocol";
import { useEffect, useRef, useState } from "react";
import { agentInfo, COMING_AGENTS } from "../agents";
import type { AgentsStore } from "../store/chat";
import { useSelect } from "../store/observable";
import { Icon } from "./Icon";

/**
 * What the chat shows until an agent is set up: what it does, and a card to connect each agent. While `adopting`, the
 * core takes a sign-in the agent's other apps share by itself once the agent reports one. Once `connected`, the card
 * asks for what Windows needs to allow, if anything.
 */
export function AgentSetup({
  agents,
  status,
  connected,
  adopting,
}: {
  agents: AgentsStore;
  status: AgentStatus | null;
  connected: boolean;
  adopting: boolean;
}) {
  return (
    <div className="panel-body chat-body">
      <div className="chat-setup">
        <h2 className="chat-setup-title">Chat with an agent about this model</h2>
        <p className="chat-setup-sub">It sees your comments, the frame and the camera, and can save new versions.</p>
        {status ? (
          asksWindows(status, connected) ? (
            <WindowsSandbox agents={agents} status={status} />
          ) : (
            <SetupCard agents={agents} status={status} adopting={adopting} />
          )
        ) : null}
        {COMING_AGENTS.map((agent) => (
          <div key={agent.name} className="chat-card chat-later">
            <div className="chat-card-head">
              <b>{agent.name}</b>
              <span className="chat-faint">{agent.company}</span>
              <span className="chat-tag">Coming soon</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function SetupCard({ agents, status, adopting }: { agents: AgentsStore; status: AgentStatus; adopting: boolean }) {
  const busy = useSelect(agents.state, (view) => view.busy);
  const error = useSelect(agents.state, (view) => view.error);
  const { provider, name } = status;
  const info = agentInfo(provider);
  const head = (
    <div className="chat-card-head">
      <b>{name}</b>
      <span className="chat-faint">{info.company}</span>
    </div>
  );
  const planLine = <p className="chat-card-text">Uses your {info.account} plan.</p>;

  if (status.state === "installing") {
    return (
      <section className="chat-card" aria-label={name}>
        {head}
        {planLine}
        <DownloadButton name={name} progress={status.progress} wide />
        <p className="chat-card-text chat-faint">One download, {info.download}. Nothing else to install.</p>
      </section>
    );
  }
  if (status.state === "signing-in") {
    return (
      <section className="chat-card" aria-label={name}>
        {head}
        <SigningIn agents={agents} status={status} />
      </section>
    );
  }
  const failure = error ?? (status.state === "ready" ? null : status.problem ? problemText(status) : null);
  if (failure) {
    return (
      <section className="chat-card" aria-label={name}>
        {head}
        <p className="chat-alert-line" role="alert">
          <Icon name="alert" />
          <span>{failure}</span>
        </p>
        <div className="chat-btns">
          <button type="button" className="chat-btn" disabled={busy} onClick={() => void agents.connect(provider)}>
            <Icon name="refresh" />
            Try again
          </button>
        </div>
      </section>
    );
  }
  const checking = status.state === "starting" || status.state === "stopped" || (adopting && status.state === "ready");
  return (
    <section className="chat-card" aria-label={name} aria-busy={checking}>
      {head}
      {planLine}
      <button
        type="button"
        className="chat-primary is-wide"
        disabled={busy || checking}
        onClick={() => void agents.connect(provider)}
      >
        Continue with {info.account}
      </button>
    </section>
  );
}

/**
 * Whether the chat waits for the agent's one-time Windows sandbox setup: once the agent is connected and can run, so
 * that a failed or missing agent still shows what fixes it.
 */
export function asksWindows(status: AgentStatus, connected: boolean): boolean {
  const runs = status.state === "ready" || status.state === "stopped" || status.state === "starting";
  return connected && runs && status.windowsSandbox !== null;
}

/** The agent's one-time Windows sandbox setup, in which Windows asks the person to allow it. */
function WindowsSandbox({ agents, status }: { agents: AgentsStore; status: AgentStatus }) {
  const error = useSelect(agents.state, (view) => view.error);
  const card = useRef<HTMLElement>(null);
  const { provider, name, windowsSandbox } = status;
  const info = agentInfo(provider);
  useEffect(() => {
    const section = card.current;
    if (!windowsSandbox || !section || section.contains(document.activeElement)) return;
    if (document.activeElement === document.body) section.querySelector<HTMLButtonElement>("button")?.focus();
  }, [windowsSandbox]);
  const why = (
    <p className="chat-card-text chat-faint">
      Windows asks once, so {name} can change files only in your model's folder.
    </p>
  );
  const notNow = (
    <button type="button" className="chat-btn is-quiet" onClick={() => void agents.skipWindowsSandbox(provider)}>
      Not now
    </button>
  );
  const failure = windowsSandbox === "failed" ? (error ?? "Windows didn't finish the setup.") : null;
  return (
    <section className="chat-card" aria-label={name} ref={card}>
      <div className="chat-card-head">
        <b>{name}</b>
        <span className="chat-faint">{info.company}</span>
      </div>
      {windowsSandbox === "running" ? (
        <>
          <div className="chat-wait" role="status">
            <span className="chat-spin" />
            Allow it in the Windows prompt
          </div>
          {why}
          <div className="chat-btns">{notNow}</div>
        </>
      ) : failure ? (
        <>
          <p className="chat-alert-line" role="alert">
            <Icon name="alert" />
            <span>{failure}</span>
          </p>
          {why}
          <div className="chat-btns">
            <button type="button" className="chat-btn" onClick={() => void agents.setUpWindowsSandbox(provider)}>
              <Icon name="refresh" />
              Try again
            </button>
            {notNow}
          </div>
        </>
      ) : (
        <>
          {why}
          <button
            type="button"
            className="chat-primary is-wide"
            onClick={() => void agents.setUpWindowsSandbox(provider)}
          >
            Allow in Windows
          </button>
          <div className="chat-btns">{notNow}</div>
        </>
      )}
    </section>
  );
}

/**
 * The wait for the browser to finish a sign-in, with the address to copy and a way out. Where the browser blocked the
 * sign-in page, a button opens it.
 */
export function SigningIn({ agents, status }: { agents: AgentsStore; status: AgentStatus }) {
  const url = useSelect(agents.state, (view) => view.signInUrl);
  const opened = useSelect(agents.state, (view) => view.signInOpened);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <>
      <div className="chat-wait" role="status">
        <span className="chat-spin" />
        {url && !opened ? "Open the sign-in page to continue" : "Finish signing in in your browser"}
      </div>
      <div className="chat-btns">
        {url && !opened ? (
          <button type="button" className="chat-btn is-white" onClick={() => agents.openSignIn(status.provider)}>
            Open sign-in page
            <Icon name="external" />
          </button>
        ) : null}
        {url ? (
          <button type="button" className="chat-btn" onClick={() => void copy(url)}>
            <Icon name={copied ? "check" : "copy"} />
            <span aria-live="polite">{copied ? "Copied" : "Copy link"}</span>
          </button>
        ) : null}
        <button type="button" className="chat-btn is-quiet" onClick={() => void agents.cancelSignIn(status.provider)}>
          Cancel
        </button>
      </div>
    </>
  );
}

/** The button that shows a download's progress while Arcue gets the agent's program. */
export function DownloadButton({ name, progress, wide }: { name: string; progress: number | null; wide?: boolean }) {
  const shown = progress === null ? null : Math.round(progress * 100);
  return (
    <button type="button" className={`chat-primary is-busy${wide ? " is-wide" : ""}`} disabled aria-busy="true">
      <span className="chat-progress" style={{ width: `${shown ?? 0}%` }} />
      <span className="chat-progress-label">
        Getting {name}
        {shown === null ? "…" : ` · ${shown}%`}
      </span>
    </button>
  );
}

function problemText(status: AgentStatus): string | null {
  const problem = status.problem;
  if (!problem) return null;
  if (problem.code === "network" && status.state === "missing") {
    return `Couldn't download ${status.name}. Check your connection.`;
  }
  return problem.message;
}
