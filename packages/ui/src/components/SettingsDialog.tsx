import type { AgentStatus, CoordinateConvention, Settings } from "@arcue/protocol";
import { DEFAULT_VERSIONS_KEPT, DEFAULT_VERSIONS_LIMIT_MB } from "@arcue/protocol";
import { Dialog, DropdownMenu } from "radix-ui";
import { agentInfo, COMING_AGENTS, currentChoice, isConnected } from "../agents";
import { useSelect } from "../store/observable";
import type { SettingsPage, WorkspaceStore } from "../store/workspace-store";
import { AccountLine, AgentHead, Usage } from "./AgentMenu";
import type { IconName } from "./Icon";
import { Icon } from "./Icon";

const PAGES: readonly { page: SettingsPage; label: string; icon: IconName }[] = [
  { page: "general", label: "General", icon: "sliders" },
  { page: "agents", label: "Agents", icon: "spark" },
];

const CONVENTIONS: readonly { value: CoordinateConvention; label: string }[] = [
  { value: "y-up", label: "Y up, meters, right-handed" },
  { value: "z-up-blender", label: "Z up, as in Blender" },
];

const KEPT_CHOICES: readonly number[] = [10, 25, 50, 100, 250];
const SPACE_CHOICES_MB: readonly number[] = [500, 1024, 2048, 5120, 10240, 20480];

function spaceName(megabytes: number): string {
  return megabytes < 1024 ? `${megabytes} MB` : `${Math.round((megabytes / 1024) * 10) / 10} GB`;
}

/** The choices, with the one in effect among them when it is none of them. */
function withCurrent(choices: readonly number[], current: number): readonly number[] {
  return choices.includes(current) ? choices : [...choices, current].sort((a, b) => a - b);
}

/** App settings, a page at a time, in a dialog of one size whose page scrolls. */
export function SettingsDialog({ store }: { store: WorkspaceStore }) {
  const page = useSelect(store.state, (state) => state.settingsPage);
  const settings = useSelect(store.state, (state) => state.settings);
  const title = PAGES.find((entry) => entry.page === page)?.label ?? "Settings";
  return (
    <Dialog.Root open={page !== null} onOpenChange={(open) => (open ? undefined : store.closeSettings())}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-scrim" />
        <Dialog.Content
          className="dialog settings"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            const current = event.currentTarget;
            if (!(current instanceof HTMLElement)) return;
            event.preventDefault();
            const target =
              current.querySelector<HTMLElement>("[aria-current='page']") ??
              current.querySelector<HTMLElement>("button");
            target?.focus({ preventScroll: true });
          }}
        >
          <nav className="settings-nav" aria-label="Settings">
            <div className="settings-nav-title">Settings</div>
            {PAGES.map((entry) => (
              <button
                key={entry.page}
                type="button"
                className={entry.page === page ? "settings-nav-item is-on" : "settings-nav-item"}
                aria-current={entry.page === page ? "page" : undefined}
                onClick={() => store.openSettings(entry.page)}
              >
                <Icon name={entry.icon} />
                {entry.label}
              </button>
            ))}
          </nav>
          <div className="settings-main">
            <div className="settings-head">
              <Dialog.Title className="settings-title">{title}</Dialog.Title>
              <Dialog.Close className="ibtn" aria-label="Close">
                <Icon name="x" />
              </Dialog.Close>
            </div>
            <div className="settings-pane">
              {page === "agents" ? (
                <AgentsPage store={store} settings={settings} />
              ) : (
                <GeneralPage store={store} settings={settings} />
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function GeneralPage({ store, settings }: { store: WorkspaceStore; settings: Settings | null }) {
  if (!settings) return null;
  const current = CONVENTIONS.find((option) => option.value === settings.coordinates) ?? CONVENTIONS[0];
  const kept = settings.versionHistory?.maxVersionsPerModel ?? DEFAULT_VERSIONS_KEPT;
  const space = settings.versionHistory?.maxMegabytesPerModel ?? DEFAULT_VERSIONS_LIMIT_MB;
  return (
    <>
      <section className="settings-sect">
        <div className="am-row am-model">
          <span className="am-l">Coordinates in prompts</span>
          <span className="am-r">
            <Select
              label="Coordinates in prompts"
              value={settings.coordinates}
              shown={current?.label ?? ""}
              options={CONVENTIONS.map((option) => ({ value: option.value, label: option.label }))}
              onChange={(value) => {
                const option = CONVENTIONS.find((candidate) => candidate.value === value);
                if (option) void store.setCoordinates(option.value);
              }}
            />
          </span>
        </div>
      </section>
      <section className="settings-sect" aria-label="Versions">
        <div className="am-row am-model">
          <span className="am-l">Versions to keep</span>
          <span className="am-r">
            <Select
              label="Versions to keep"
              value={String(kept)}
              shown={String(kept)}
              options={withCurrent(KEPT_CHOICES, kept).map((count) => ({ value: String(count), label: String(count) }))}
              onChange={(value) => void store.setVersionHistory({ maxVersionsPerModel: Number(value) })}
            />
          </span>
        </div>
        <div className="am-row am-model">
          <span className="am-l">Space for versions</span>
          <span className="am-r">
            <Select
              label="Space for versions"
              value={String(space)}
              shown={spaceName(space)}
              options={withCurrent(SPACE_CHOICES_MB, space).map((megabytes) => ({
                value: String(megabytes),
                label: spaceName(megabytes),
              }))}
              onChange={(value) => void store.setVersionHistory({ maxMegabytesPerModel: Number(value) })}
            />
          </span>
        </div>
        <p className="settings-note">
          For each model, so you can compare its changes. The oldest go first; the original is always kept.
        </p>
      </section>
    </>
  );
}

function AgentsPage({ store, settings }: { store: WorkspaceStore; settings: Settings | null }) {
  const providers = useSelect(store.agents.state, (state) => state.providers);
  return (
    <>
      <p className="settings-lead">Agents run with your own subscription. Arcue doesn't charge for them.</p>
      {(providers ?? []).map((status) => (
        <AgentSection key={status.provider} store={store} status={status} settings={settings} />
      ))}
      {COMING_AGENTS.map((agent) => (
        <section key={agent.name} className="settings-sect is-later" aria-label={agent.name}>
          <div className="am-row am-head">
            <span className="am-l">
              <b>{agent.name}</b>
            </span>
            <span className="am-r">
              <span className="chat-tag">Coming soon</span>
            </span>
          </div>
        </section>
      ))}
    </>
  );
}

function AgentSection({
  store,
  status,
  settings,
}: {
  store: WorkspaceStore;
  status: AgentStatus;
  settings: Settings | null;
}) {
  const busy = useSelect(store.agents.state, (state) => state.busy);
  const info = agentInfo(status.provider);
  const { model, effort } = currentChoice(status, settings);
  if (!isConnected(settings, status.provider)) {
    const adopting = settings?.agents?.[status.provider]?.connected === undefined && status.state === "ready";
    const checking = status.state === "starting" || status.state === "stopped" || adopting;
    return (
      <section className="settings-sect" aria-label={status.name}>
        <AgentHead status={status} />
        <p className="settings-note">Not set up yet. Uses your {info.account} plan.</p>
        <div className="chat-btns">
          <button
            type="button"
            className="chat-btn"
            disabled={busy || checking}
            onClick={() => void store.agents.connect(status.provider)}
          >
            Continue with {info.account}
          </button>
        </div>
      </section>
    );
  }
  return (
    <section className="settings-sect" aria-label={status.name}>
      <AgentHead status={status} />
      <AccountLine status={status} />
      {status.account ? (
        <div className="am-row am-email">
          <span className="am-g" />
          <span className="am-l am-faint">
            {status.ownSignIn
              ? "Signed in for Arcue only"
              : `Same sign-in as ${agentInfo(status.provider).program} on this computer`}
          </span>
        </div>
      ) : null}
      <div className="am-row am-model">
        <span className="am-l">Model</span>
        <span className="am-r">
          {status.models.length > 0 ? (
            <Select
              label="Model"
              value={model?.id ?? ""}
              shown={model?.name ?? "Default"}
              options={status.models.map((option) => ({ value: option.id, label: option.name }))}
              onChange={(id) => {
                const chosen = status.models.find((option) => option.id === id);
                if (chosen)
                  void store.agents.configure(status.provider, { model: chosen.isDefault ? null : chosen.id });
              }}
            />
          ) : (
            <span className="am-faint">{status.name}'s default</span>
          )}
        </span>
      </div>
      {model && model.efforts.length > 0 ? (
        <div className="am-row am-model">
          <span className="am-l">Effort</span>
          <span className="am-r">
            <Select
              label="Effort"
              value={effort?.id ?? ""}
              shown={effort?.name ?? "Default"}
              options={model.efforts.map((option) => ({ value: option.id, label: option.name }))}
              onChange={(id) => {
                if (!model.efforts.some((option) => option.id === id)) return;
                void store.agents.configure(status.provider, { effort: id === model.defaultEffort ? null : id });
              }}
            />
          </span>
        </div>
      ) : null}
      {status.version ? (
        <div className="am-row am-model">
          <span className="am-l">Version</span>
          <span className="am-r am-faint">
            {agentInfo(status.provider).program} {status.version}
            {status.bundled ? ", comes with Arcue" : ""}
          </span>
        </div>
      ) : null}
      <Usage status={status} />
      <div className="am-row am-actions">
        <span className="am-l am-acts">
          <button type="button" className="am-link" onClick={() => store.agents.open(status.provider, info.usageUrl)}>
            Manage usage
            <Icon name="external" />
          </button>
          {status.account ? (
            <button type="button" className="am-link" onClick={() => void store.agents.signOut(status.provider)}>
              Sign out
            </button>
          ) : null}
        </span>
      </div>
    </section>
  );
}

function Select({
  label,
  value,
  shown,
  options,
  onChange,
}: {
  label: string;
  value: string;
  shown: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button type="button" className="chat-pill settings-select" aria-label={`${label}: ${shown}`}>
          {shown}
          <Icon name="chevronDown" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu settings-menu" align="end" sideOffset={6} collisionPadding={8}>
          <DropdownMenu.RadioGroup value={value} onValueChange={onChange}>
            {options.map((option) => (
              <DropdownMenu.RadioItem key={option.value} className="menu-item" value={option.value}>
                <span className="mi-check">
                  <DropdownMenu.ItemIndicator>
                    <Icon name="check" />
                  </DropdownMenu.ItemIndicator>
                </span>
                <span className="mi-label">{option.label}</span>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
