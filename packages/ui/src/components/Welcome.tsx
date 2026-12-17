import type { AgentStatus, BlenderInstallInfo, BlenderSetup } from "@arcue/protocol";
import type { CSSProperties, ReactNode, Ref, RefObject } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { agentInfo, COMING_AGENTS, isConnected, planName } from "../agents";
import { burstConfetti } from "../confetti";
import { useSelect } from "../store/observable";
import type { WorkspaceStore } from "../store/workspace-store";
import { Icon } from "./Icon";

/** What the host gives the first-run setup. */
export interface WelcomeHost {
  /** Arcue's logo, by its address. */
  logo: string;
  /** Shows the system's file picker for Blender's program or app; the path picked, or null when the person cancelled. */
  locateBlender(): Promise<string | null>;
}

/** How long the agent's finished steps stay open before the card folds. */
const SHOW_DONE_MS = 1400;
/** How long a step takes to fold, which the Continue button waits for before it lights up. */
const FOLD_MS = 260;
const HINT = "Two steps, then the fun begins";

/**
 * The first-run setup: Blender and an agent, one card each, and a wide button that says what is left and lights up once
 * both are ready. Nothing downloads before the person clicks. Blender may download while the agent is set up.
 */
export function Welcome({
  store,
  host,
  leaving,
  onStart,
}: {
  store: WorkspaceStore;
  host: WelcomeHost;
  /** True while the page fades out after the person started. */
  leaving: boolean;
  onStart: () => void;
}) {
  const setup = useSelect(store.blender.state, (view) => view.setup);
  const status = useSelect(store.agents.state, (view) => view.providers?.[0] ?? null);
  const settings = useSelect(store.state, (state) => state.settings);
  const connected = status ? isConnected(settings, status.provider) : false;
  const page = useRef<HTMLDivElement>(null);
  const go = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState(false);
  const agent = useAgentStage(status, connected, opened, store);
  const provider = status?.provider ?? null;

  const agentState = status?.state ?? null;
  const agentBusy = useSelect(store.agents.state, (view) => view.busy);
  useEffect(() => {
    if (provider && agentState === "stopped" && !agentBusy) void store.agents.check(provider);
  }, [store, provider, agentState, agentBusy]);

  const blenderDone = setup?.state === "found";
  const agentDone = agent.stage === "done";
  const ready = blenderDone && agentDone;
  const lit = useLightUp(ready, page, go);

  if (!setup || !status) {
    return (
      <div className={leaving ? "welcome is-leaving" : "welcome"}>
        <div className="welcome-drag" />
        <div className="welcome-scroll">
          <main className="welcome-col" aria-label="Set up Arcue">
            <header className="welcome-brand">
              <img className="welcome-logo" src={host.logo} alt="" draggable={false} />
              <h1>Welcome to Arcue</h1>
            </header>
            <div className="welcome-wait is-page" role="status">
              <span className="welcome-spin" />
              Connecting…
            </div>
          </main>
        </div>
      </div>
    );
  }
  return (
    <div className={leaving ? "welcome is-leaving" : "welcome"} ref={page}>
      <div className="welcome-drag" />
      <div className="welcome-scroll">
        <main className="welcome-col" aria-label="Set up Arcue">
          <header className="welcome-brand">
            <img className="welcome-logo" src={host.logo} alt="" draggable={false} />
            <h1>Welcome to Arcue</h1>
            <p>Models, rigs and animation, edited by an agent.</p>
          </header>
          <div className="welcome-steps">
            <BlenderStep store={store} setup={setup} host={host} />
            <AgentStep
              store={store}
              status={status}
              stage={agent.stage}
              earlier={agent.earlier}
              downloaded={agent.downloaded}
              onOpen={() => setOpened(true)}
              onClose={() => setOpened(false)}
            />
          </div>
          <GoButton
            ref={go}
            setup={setup}
            status={status}
            stage={agent.stage}
            lit={lit}
            onStart={() => {
              if (lit) onStart();
            }}
          />
        </main>
      </div>
    </div>
  );
}

/* Blender */

function BlenderStep({ store, setup, host }: { store: WorkspaceStore; setup: BlenderSetup; host: WelcomeHost }) {
  const error = useSelect(store.blender.state, (view) => view.error);
  const [picking, setPicking] = useState(false);
  const done = setup.state === "found";
  const share = shareOf(setup);
  const locate = async () => {
    if (picking) return;
    setPicking(true);
    try {
      const path = await host.locateBlender();
      if (path) await store.blender.locate(path);
    } finally {
      setPicking(false);
    }
  };
  const mark: MarkKind =
    setup.state === "downloading"
      ? { kind: "ring", share }
      : setup.state === "unpacking" || setup.state === "checking"
        ? { kind: "spin" }
        : { kind: done ? "done" : "number" };
  const offer = setup.download;
  const version = offer ? versionName(offer.version) : null;
  const errorLine = error ? <Alert>{error}</Alert> : null;

  let body: ReactNode;
  if (setup.state === "checking") {
    body = <Head title="Blender" end={<span className="welcome-faint">Looking on this computer…</span>} />;
  } else if (done) {
    body = <FoundBlender setup={setup} picking={picking} onChange={() => void locate()} errorLine={errorLine} />;
  } else if (setup.state === "downloading") {
    const total = offer?.bytes ?? 0;
    body = (
      <>
        <Head
          title="Blender"
          detail={version}
          end={
            <button
              type="button"
              className="welcome-btn is-quiet is-sm"
              onClick={() => void store.blender.cancelDownload()}
            >
              Cancel
            </button>
          }
        />
        <div className="welcome-progress">
          <div className="welcome-progress-line">
            <span className="welcome-muted">Getting Blender from blender.org</span>
            <span className="welcome-faint welcome-num">
              {megabytes(setup.received ?? 0)} of {megabytes(total)} MB
            </span>
          </div>
          <Bar share={share} label="Blender download" />
        </div>
      </>
    );
  } else if (setup.state === "unpacking") {
    body = <Head title="Blender" detail={version} end={<span className="welcome-faint">Setting it up…</span>} />;
  } else if (setup.state === "failed") {
    const received = setup.received ?? 0;
    body = (
      <>
        <Head title="Blender" detail={version} />
        <Alert>{setup.problem ?? "The download stopped. Check your connection."}</Alert>
        <div className="welcome-actions">
          <button type="button" className="welcome-btn" onClick={() => void store.blender.download()}>
            <Icon name="refresh" />
            Try again
          </button>
          {received > 0 && offer ? (
            <span className="welcome-note">
              Picks up at {megabytes(received)} of {megabytes(offer.bytes)} MB
            </span>
          ) : null}
        </div>
      </>
    );
  } else if (!offer) {
    body = (
      <>
        <Head title="Blender" />
        <p className="welcome-text">
          {setup.problem ?? "Blender has no download for this computer."} If you built it yourself, show Arcue where it
          is.
        </p>
        <div className="welcome-actions">
          <button type="button" className="welcome-btn is-white" disabled={picking} onClick={() => void locate()}>
            <Icon name="folder" />
            Locate Blender…
          </button>
        </div>
        {errorLine}
      </>
    );
  } else {
    body = (
      <>
        <Head title="Blender" />
        <p className="welcome-text">Your agent makes its edits here. Free and open source.</p>
        <div className="welcome-actions">
          <button type="button" className="welcome-btn is-white" onClick={() => void store.blender.download()}>
            <Icon name="download" />
            Get Blender
          </button>
          <button type="button" className="welcome-btn is-quiet" disabled={picking} onClick={() => void locate()}>
            I already have it…
          </button>
        </div>
        {errorLine}
        <p className="welcome-text welcome-small">From blender.org · {megabytes(offer.bytes)} MB</p>
      </>
    );
  }
  return (
    <Step label="Blender" n={1} done={done} mark={mark}>
      {body}
    </Step>
  );
}

function FoundBlender({
  setup,
  picking,
  onChange,
  errorLine,
}: {
  setup: BlenderSetup;
  picking: boolean;
  onChange: () => void;
  errorLine: ReactNode;
}) {
  const installs = setup.installs;
  const names = versionNames(installs);
  const [only] = installs;
  if (only && names.length === 1 && only.source === "located") {
    return (
      <>
        <Head
          title="Blender"
          detail={names[0]}
          end={
            <button type="button" className="welcome-btn is-quiet is-sm" disabled={picking} onClick={onChange}>
              Change…
            </button>
          }
        />
        <p className="welcome-text">
          <span className="welcome-path">{only.path}</span>
        </p>
        {errorLine}
      </>
    );
  }
  const downloaded = names.length === 1 && installs.every((install) => install.source === "downloaded");
  return (
    <>
      <Head
        title="Blender"
        detail={joinNames(names)}
        end={<span className="welcome-faint">{downloaded ? "Ready" : "Found on this computer"}</span>}
      />
      {names.length > 1 ? <p className="welcome-text">Each file opens in the version that last saved it.</p> : null}
    </>
  );
}

/* The agent */

type AgentStage =
  /** Each agent with its Connect button. */
  | "choose"
  /** The agent set up earlier starts, which tells whether it is still signed in. */
  | "starting"
  /** Arcue gets the agent's program ready, downloading it when needed. */
  | "getting"
  /** Getting it failed. */
  | "failed"
  /** The program is there; the person signs in with a click. */
  | "signin"
  /** The sign-in waits for the browser. */
  | "signing"
  /** Windows asks once to allow the agent's sandbox. */
  | "windows"
  /** Signed in, shown for a moment with each step done before the card folds. */
  | "signed-in"
  | "done";

/**
 * Where setting the agent up stands, from what the core reports and whether the person started here. Once the agent
 * gets ready after the person started, its finished steps show a moment before the card folds.
 */
export function agentStageOf(
  status: AgentStatus,
  connected: boolean,
  opened: boolean,
  error: string | null,
  /** Whether the agent's program is known to be on this computer, as once it reported being signed out. */
  present = false,
): Exclude<AgentStage, "signed-in"> | "adopting" {
  const { state } = status;
  const between = state === "stopped" || state === "starting";
  if (state === "installing") return "getting";
  if (state === "signing-in") return "signing";
  if (connected && state === "ready") return status.windowsSandbox === null ? "done" : "windows";
  if (connected && between) return "starting";
  if (!opened) return "choose";
  if (error !== null) return state === "signed-out" || (present && between) ? "signin" : "failed";
  if ((state === "missing" || state === "outdated" || state === "failed") && status.problem) return "failed";
  if (state === "signed-out") return "signin";
  if (state === "ready") return "adopting";
  // The agent starts again on its way to a sign-in, which keeps showing the sign-in step.
  if (present && between) return "signin";
  return "getting";
}

/** Whether the agent's program is known to be on this computer, from what the agent reported since the page showed. */
function usePresent(status: AgentStatus | null): boolean {
  const [present, setPresent] = useState(false);
  const state = status?.state ?? null;
  useEffect(() => {
    if (state === "signed-out" || state === "signing-in" || state === "ready") setPresent(true);
    else if (state === "missing" || state === "outdated" || state === "installing") setPresent(false);
  }, [state]);
  return present;
}

function useAgentStage(status: AgentStatus | null, connected: boolean, opened: boolean, store: WorkspaceStore) {
  const error = useSelect(store.agents.state, (view) => view.error);
  const present = usePresent(status);
  const base = status ? agentStageOf(status, connected, opened, error, present) : "choose";
  /** Whether the agent was set up before the page showed, which skips its steps. */
  const [atFirst] = useState(() => base === "done");
  /** Whether it got set up without the person starting here, as with a sign-in its other apps share. */
  const [byItself, setByItself] = useState(atFirst);
  const [downloaded, setDownloaded] = useState(false);
  /** How big the agent's download was, which its finished step still shows. */
  const [downloadBytes, setDownloadBytes] = useState<number | null>(null);
  const [holding, setHolding] = useState(false);
  const before = useRef(base);
  const openedNow = useRef(opened);
  openedNow.current = opened;
  useEffect(() => {
    if (status?.state === "installing") setDownloaded(true);
  }, [status?.state]);
  useEffect(() => {
    if (status?.downloadBytes) setDownloadBytes(status.downloadBytes);
  }, [status?.downloadBytes]);
  useEffect(() => {
    const was = before.current;
    before.current = base;
    if (base !== "done" || was === "done" || atFirst) return;
    setByItself(!openedNow.current);
    setHolding(true);
    const timer = setTimeout(() => setHolding(false), SHOW_DONE_MS);
    return () => {
      clearTimeout(timer);
      setHolding(false);
    };
  }, [base, atFirst]);
  const stage: AgentStage = base === "adopting" || (base === "done" && holding) ? "signed-in" : base;
  return { stage, earlier: byItself, downloaded: downloaded ? (downloadBytes ?? 0) : null };
}

function AgentStep({
  store,
  status,
  stage,
  earlier,
  downloaded,
  onOpen,
  onClose,
}: {
  store: WorkspaceStore;
  status: AgentStatus;
  stage: AgentStage;
  earlier: boolean;
  /** How many bytes Arcue downloaded for the agent here, 0 when it doesn't know, or null when it downloaded none. */
  downloaded: number | null;
  onOpen: () => void;
  onClose: () => void;
}) {
  const busy = useSelect(store.agents.state, (view) => view.busy);
  const { provider, name } = status;
  const info = agentInfo(provider);
  const done = stage === "done";
  const account = accountLine(status);

  const coming = COMING_AGENTS.map((agent) => (
    <div key={agent.name} className="welcome-agent is-later">
      <div className="welcome-agent-head">
        <b>{agent.name}</b>
        <span className="welcome-faint">{agent.company}</span>
        <span className="welcome-end">
          <span className="welcome-tag">Coming soon</span>
        </span>
      </div>
    </div>
  ));

  const connect = () => {
    store.agents.clearError();
    onOpen();
    void store.agents.connect(provider, { signIn: false });
  };
  const cancel = () => {
    onClose();
    store.agents.clearError();
    if (stage === "getting") void store.agents.cancelInstall(provider);
    if (stage === "signing" || (stage === "signin" && busy)) void store.agents.cancelSignIn(provider);
  };

  let body: ReactNode;
  if (stage === "starting") {
    body = <Head title={name} end={<span className="welcome-faint">Starting…</span>} />;
  } else if (done) {
    body = (
      <>
        <Head title={name} end={account ? <span className="welcome-faint">{account}</span> : null} />
        {earlier ? <p className="welcome-text">Signed in already on this computer. Change it in Settings.</p> : null}
      </>
    );
  } else if (stage === "choose") {
    body = (
      <>
        <Head title="Bring your existing subscription" />
        <div className="welcome-agents">
          <div className="welcome-agent">
            <div className="welcome-agent-head">
              <b>{name}</b>
              <span className="welcome-faint">{info.company}</span>
              <span className="welcome-end">
                <button type="button" className="welcome-btn is-white is-sm" disabled={busy} onClick={connect}>
                  Connect
                </button>
              </span>
            </div>
          </div>
          {coming}
        </div>
      </>
    );
  } else {
    body = (
      <>
        <Head title="Bring your existing subscription" />
        <div className="welcome-agents">
          <div className="welcome-agent is-open">
            <div className="welcome-agent-head">
              <b>{name}</b>
              <span className="welcome-faint">{info.company}</span>
              <span className="welcome-end">
                {stage === "signed-in" || stage === "windows" ? null : (
                  <button type="button" className="welcome-btn is-quiet is-sm" onClick={cancel}>
                    Cancel
                  </button>
                )}
              </span>
            </div>
            <Grow>
              <AgentSubs store={store} status={status} stage={stage} downloaded={downloaded} account={account} />
            </Grow>
          </div>
          {coming}
        </div>
      </>
    );
  }
  return (
    <Step label={name} n={2} done={done} mark={{ kind: done ? "done" : stage === "starting" ? "spin" : "number" }}>
      {body}
    </Step>
  );
}

function AgentSubs({
  store,
  status,
  stage,
  downloaded,
  account,
}: {
  store: WorkspaceStore;
  status: AgentStatus;
  stage: AgentStage;
  downloaded: number | null;
  account: string | null;
}) {
  const error = useSelect(store.agents.state, (view) => view.error);
  const busy = useSelect(store.agents.state, (view) => view.busy);
  const { provider, name } = status;
  const added =
    downloaded !== null ? (
      <Sub done title={`${name} added`} end={downloaded > 0 ? `${megabytes(downloaded)} MB` : null} />
    ) : (
      <Sub done title={`${name} is already on this computer`} />
    );
  const later = (n: number, title: string) => <Sub n={n} later title={title} />;

  if (stage === "getting") {
    const share = status.progress;
    const total = status.downloadBytes;
    return (
      <div className="welcome-subs">
        <Sub
          n={1}
          now
          title={`Adding ${name} to Arcue`}
          end={
            share !== null && total ? (
              `${megabytes(share * total)} of ${megabytes(total)} MB`
            ) : (
              <span className="welcome-spin" />
            )
          }
        >
          {share !== null ? <Bar share={share} label={`${name} download`} /> : null}
        </Sub>
        {later(2, `Sign in to ${name}`)}
      </div>
    );
  }
  if (stage === "failed") {
    return (
      <div className="welcome-subs">
        <Sub n={1} now title={`Adding ${name} to Arcue`}>
          <Alert>{failureText(status, error)}</Alert>
          <div className="welcome-actions">
            <button
              type="button"
              className="welcome-btn is-sm"
              disabled={busy}
              onClick={() => {
                store.agents.clearError();
                void store.agents.connect(provider, { signIn: false });
              }}
            >
              <Icon name="refresh" />
              Try again
            </button>
          </div>
        </Sub>
        {later(2, `Sign in to ${name}`)}
      </div>
    );
  }
  if (stage === "signin") {
    return (
      <div className="welcome-subs">
        {added}
        <Sub n={2} now title={`Sign in to ${name}`}>
          <p className="welcome-text is-tight">Opens chatgpt.com in your browser, then comes back here.</p>
          {error ? <Alert>{error}</Alert> : null}
          <div className="welcome-actions">
            <button
              type="button"
              className="welcome-btn is-white is-sm"
              disabled={busy}
              onClick={() => {
                store.agents.clearError();
                void store.agents.connect(provider);
              }}
            >
              Sign in with {agentInfo(provider).account}
              <Icon name="external" />
            </button>
          </div>
        </Sub>
      </div>
    );
  }
  if (stage === "signing") {
    return (
      <div className="welcome-subs">
        {added}
        <Sub n={2} now title={`Sign in to ${name}`}>
          <SignInWait store={store} status={status} />
        </Sub>
      </div>
    );
  }
  if (stage === "windows") {
    return (
      <div className="welcome-subs">
        {added}
        <Sub done title="Signed in" end={status.account?.label ?? null} />
        <Sub n={3} now title="Allow in Windows">
          <WindowsAllow store={store} status={status} />
        </Sub>
      </div>
    );
  }
  return (
    <div className="welcome-subs">
      {added}
      <Sub done title="Signed in" end={account} />
    </div>
  );
}

/** The wait for the browser to finish the sign-in, with the link to copy, and to open where the browser blocked it. */
function SignInWait({ store, status }: { store: WorkspaceStore; status: AgentStatus }) {
  const url = useSelect(store.agents.state, (view) => view.signInUrl);
  const opened = useSelect(store.agents.state, (view) => view.signInOpened);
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
  const blocked = url !== null && !opened;
  return (
    <>
      <div className="welcome-wait" role="status">
        <span className="welcome-spin" />
        {blocked ? "Open the sign-in page to continue" : "Finish signing in in your browser"}
      </div>
      {url ? (
        <div className="welcome-actions">
          {blocked ? (
            <button
              type="button"
              className="welcome-btn is-white is-sm"
              onClick={() => store.agents.openSignIn(status.provider)}
            >
              Open sign-in page
              <Icon name="external" />
            </button>
          ) : null}
          <button type="button" className="welcome-btn is-sm" onClick={() => void copy(url)}>
            <Icon name={copied ? "check" : "copy"} />
            <span aria-live="polite">{copied ? "Copied" : "Copy link"}</span>
          </button>
        </div>
      ) : null}
    </>
  );
}

function WindowsAllow({ store, status }: { store: WorkspaceStore; status: AgentStatus }) {
  const error = useSelect(store.agents.state, (view) => view.error);
  const { provider, name, windowsSandbox } = status;
  return (
    <>
      {windowsSandbox === "running" ? (
        <div className="welcome-wait" role="status">
          <span className="welcome-spin" />
          Allow it in the Windows prompt
        </div>
      ) : windowsSandbox === "failed" ? (
        <Alert>{error ?? "Windows didn't finish the setup."}</Alert>
      ) : null}
      <p className="welcome-text is-tight">
        Windows asks once, so {name} can change files only in your model's folder.
      </p>
      <div className="welcome-actions">
        {windowsSandbox === "running" ? null : (
          <button
            type="button"
            className="welcome-btn is-white is-sm"
            onClick={() => void store.agents.setUpWindowsSandbox(provider)}
          >
            {windowsSandbox === "failed" ? <Icon name="refresh" /> : null}
            {windowsSandbox === "failed" ? "Try again" : "Allow in Windows"}
          </button>
        )}
        <button
          type="button"
          className="welcome-btn is-quiet is-sm"
          onClick={() => void store.agents.skipWindowsSandbox(provider)}
        >
          Not now
        </button>
      </div>
    </>
  );
}

/* Continue */

interface GoLabel {
  text: string;
  /** Whether a sparkle follows the text, which screen readers skip. */
  sparkle?: boolean;
  /** How much of the button fills, while it waits for Blender alone. */
  fill?: number;
  /** Whether a spinner shows before the text. */
  spin?: boolean;
}

/** What the wide button says: what is left to do, until both are ready. */
export function goLabel(setup: BlenderSetup, status: AgentStatus, stage: AgentStage): GoLabel {
  const blenderDone = setup.state === "found";
  const agentDone = stage === "done";
  /** Whether the agent is set up, counting the moment its step shows it signed in before it folds. */
  const agentReady = agentDone || stage === "signed-in";
  const blenderBusy = setup.state === "downloading" || setup.state === "unpacking";
  const agentBusy = !agentDone && stage !== "choose";
  const name = status.name;
  if (blenderDone && agentDone) return { text: "Start creating" };
  if (agentReady && blenderBusy) {
    const unpacking = setup.state === "unpacking";
    const share = unpacking ? 1 : shareOf(setup);
    return {
      text: `Waiting for Blender · ${unpacking ? "setting up" : `${Math.round(share * 100)}%`}`,
      fill: share,
      spin: true,
    };
  }
  if (stage === "signin") {
    return { text: blenderBusy ? `Sign in to ${name} while Blender downloads` : `Sign in to ${name} to continue` };
  }
  if (stage === "failed") return { text: `Try adding ${name} again to continue` };
  if (stage === "windows") return { text: `Allow ${name} in Windows to continue` };
  if (agentBusy) {
    return {
      text: blenderBusy
        ? `Waiting for Blender and ${name}`
        : blenderDone
          ? `Waiting for ${name}`
          : "Get Blender to continue",
    };
  }
  if (blenderDone) return { text: "Connect an agent to continue" };
  if (blenderBusy) return { text: "Connect an agent while Blender downloads" };
  if (agentDone) return { text: "Get Blender to continue" };
  return { text: HINT, sparkle: true };
}

function GoButton({
  ref,
  setup,
  status,
  stage,
  lit,
  onStart,
}: {
  ref: Ref<HTMLButtonElement>;
  setup: BlenderSetup;
  status: AgentStatus;
  stage: AgentStage;
  lit: boolean;
  onStart: () => void;
}) {
  const label = lit ? { text: "Start creating" } : goLabel(setup, status, stage);
  const fill = lit ? 1 : (label.fill ?? 0);
  return (
    <button
      ref={ref}
      type="button"
      className={lit ? "welcome-go is-on" : "welcome-go"}
      aria-disabled={!lit}
      onClick={onStart}
    >
      <span className="welcome-go-fill" style={{ transform: `scaleX(${fill})` }} />
      <span key={lit ? "on" : "off"} className="welcome-go-label">
        {label.spin ? <span className="welcome-spin" /> : null}
        <span className="welcome-num">
          {label.text}
          {label.sparkle ? <span aria-hidden="true"> 💫</span> : null}
        </span>
        {lit ? <Icon name="arrowRight" /> : null}
      </span>
    </button>
  );
}

/**
 * Lights the button up once both steps are ready, after the last step folds, with confetti from the button. Ready when
 * the page shows lights it at once, without confetti.
 */
function useLightUp(
  ready: boolean,
  page: RefObject<HTMLDivElement | null>,
  button: RefObject<HTMLButtonElement | null>,
): boolean {
  const [lit, setLit] = useState(ready);
  const litNow = useRef(ready);
  useEffect(() => {
    if (!ready) {
      litNow.current = false;
      setLit(false);
      return;
    }
    if (litNow.current) return;
    const light = setTimeout(() => {
      litNow.current = true;
      setLit(true);
      const target = button.current;
      const active = document.activeElement;
      if (target && (active === document.body || active === null || !page.current?.contains(active))) {
        target.focus({ preventScroll: true });
      }
      const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      target?.scrollIntoView?.({ block: "nearest", behavior: still ? "auto" : "smooth" });
    }, FOLD_MS);
    let stop: () => void = () => {};
    const burst = setTimeout(() => {
      const host = page.current;
      const target = button.current;
      if (host && target) stop = burstConfetti(host, target);
    }, FOLD_MS + 80);
    return () => {
      clearTimeout(light);
      clearTimeout(burst);
      stop();
    };
  }, [ready, page, button]);
  return lit;
}

/* Shared parts */

/** A step's mark: its number, a ring that fills with its download, a spinner while it waits, or a check once done. */
type MarkKind = { kind: "number" } | { kind: "ring"; share: number } | { kind: "spin" } | { kind: "done" };

/** A step's card. Its mark pops in once the step gets done while the page shows. */
function Step({
  label,
  n,
  done,
  mark,
  children,
}: {
  label: string;
  n: number;
  done: boolean;
  mark: MarkKind;
  children: ReactNode;
}) {
  const [doneAtFirst] = useState(done);
  let shown: ReactNode;
  if (mark.kind === "done") {
    shown = (
      <div className={doneAtFirst ? "welcome-mark is-done" : "welcome-mark is-done is-pop"}>
        <Icon name="check" />
      </div>
    );
  } else if (mark.kind === "ring") {
    shown = (
      <div className="welcome-mark is-ring" style={{ "--share": mark.share } as CSSProperties}>
        {n}
      </div>
    );
  } else if (mark.kind === "spin") {
    shown = (
      <div className="welcome-mark">
        <span className="welcome-spin" />
      </div>
    );
  } else {
    shown = <div className="welcome-mark">{n}</div>;
  }
  return (
    <section className={done ? "welcome-step is-done" : "welcome-step"} aria-label={label}>
      {shown}
      <Grow>{children}</Grow>
    </section>
  );
}

function Head({ title, detail, end }: { title: string; detail?: string | null; end?: ReactNode }) {
  return (
    <div className="welcome-head">
      <b>{title}</b>
      {detail ? <span className="welcome-faint">{detail}</span> : null}
      {end ? <span className="welcome-end">{end}</span> : null}
    </div>
  );
}

function Sub({
  n,
  done,
  now,
  later,
  title,
  end,
  children,
}: {
  n?: number;
  done?: boolean;
  now?: boolean;
  later?: boolean;
  title: string;
  end?: ReactNode;
  children?: ReactNode;
}) {
  const markClass = done ? "welcome-sub-mark is-done" : now ? "welcome-sub-mark is-now" : "welcome-sub-mark";
  return (
    <div className={later ? "welcome-sub is-later" : "welcome-sub"}>
      <div className={markClass}>{done ? <Icon name="check" /> : n}</div>
      <div>
        <div className="welcome-sub-title">
          <span>{title}</span>
          {end ? <span className="welcome-end welcome-faint welcome-num">{end}</span> : null}
        </div>
        {children}
      </div>
    </div>
  );
}

function Bar({ share, label }: { share: number; label: string }) {
  const percent = Math.round(Math.min(1, Math.max(0, share)) * 100);
  return (
    <div
      className="welcome-bar"
      role="progressbar"
      aria-label={label}
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <i style={{ transform: `scaleX(${Math.min(1, Math.max(0, share))})` }} />
    </div>
  );
}

function Alert({ children }: { children: ReactNode }) {
  return (
    <p className="welcome-alert" role="alert">
      <Icon name="alert" />
      <span>{children}</span>
    </p>
  );
}

/** Animates its height as what it holds grows and shrinks, so steps fold and unfold. */
function Grow({ children }: { children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [moving, setMoving] = useState(false);
  useLayoutEffect(() => {
    const element = inner.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let first = true;
    const observer = new ResizeObserver(() => {
      setHeight(element.offsetHeight);
      if (first) {
        first = false;
        requestAnimationFrame(() => setMoving(true));
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      className={moving ? "welcome-grow is-moving" : "welcome-grow"}
      style={height === null ? undefined : { height }}
    >
      <div ref={inner}>{children}</div>
    </div>
  );
}

/* Words */

/** How much of the offered download arrived, from 0 to 1. */
function shareOf(setup: BlenderSetup): number {
  const total = setup.download?.bytes ?? 0;
  return total > 0 ? Math.min(1, (setup.received ?? 0) / total) : 0;
}

function megabytes(bytes: number): number {
  return Math.round(bytes / 1_000_000);
}

/** Blender's long-term support series, by major and minor version. */
const LTS = new Set(["2.83", "2.93", "3.3", "3.6", "4.2", "4.5", "5.2"]);

/** A Blender version as people know it: its major and minor version, such as "4.2 LTS" or "5.3". */
export function versionName(version: string): string {
  const short = /^\d+\.\d+/.exec(version)?.[0] ?? version;
  return LTS.has(short) ? `${short} LTS` : short;
}

/** Each version once, newest first, as the core lists them. */
function versionNames(installs: readonly BlenderInstallInfo[]): string[] {
  return [...new Set(installs.map((install) => versionName(install.version)))];
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Who is signed in and the plan, such as "maya@example.com · Plus". */
function accountLine(status: AgentStatus): string | null {
  const label = status.account?.label ?? null;
  const account = agentInfo(status.provider).account;
  const plan = planName(status)?.replace(new RegExp(`^${account} `), "") ?? null;
  const parts = [label, plan].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : null;
}

function failureText(status: AgentStatus, error: string | null): string {
  const problem = status.problem;
  if (problem?.code === "network" || (error === null && problem === null)) {
    return `Couldn't add ${status.name}. Check your connection.`;
  }
  if (error === null && problem?.code === "outdated")
    return `Arcue needs a newer ${status.name}. Try again to update it.`;
  return error ?? problem?.message ?? `Couldn't add ${status.name}.`;
}
