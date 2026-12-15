import type { AgentModel, AgentStatus, AgentUsageWindow, Settings } from "@arcue/protocol";
import { DropdownMenu } from "radix-ui";
import { useEffect, useState } from "react";
import { agentInfo, COMING_AGENTS, currentChoice, percent, planName, resetTime, windowName } from "../agents";
import type { AgentsStore } from "../store/chat";
import type { WorkspaceStore } from "../store/workspace-store";
import { Tip, useInstantSubmenus, useQuietFocusReturn } from "./controls";
import { Icon } from "./Icon";

/**
 * The model and its effort in the box to write in. Its menu holds the agent's account, model, effort and usage, the
 * agents that are coming, and the agent settings.
 */
export function AgentPicker({
  store,
  status,
  settings,
}: {
  store: WorkspaceStore;
  status: AgentStatus;
  settings: Settings | null;
}) {
  const quietReturn = useQuietFocusReturn();
  const { model, effort } = currentChoice(status, settings);
  const submenus = useInstantSubmenus<"model" | "effort">();
  return (
    <DropdownMenu.Root modal={false} onOpenChange={(open) => open || submenus.reset()}>
      <Tip label="Agent, account and usage">
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="chat-pill chat-picker"
            aria-label={`${status.name}${model ? `, ${model.name}` : ""}${effort ? `, ${effort.name} effort` : ""}`}
            onFocus={quietReturn.onFocus}
          >
            {model ? (
              <span className="chat-picker-model">{model.name}</span>
            ) : status.models.length === 0 && status.problem === null ? (
              <span className="chat-skel" />
            ) : (
              <span className="chat-picker-model">{status.name}</span>
            )}
            {effort ? <span className="chat-picker-effort">{effort.name}</span> : null}
            <Icon name="chevronDown" />
          </button>
        </DropdownMenu.Trigger>
      </Tip>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="menu agent-menu"
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          onCloseAutoFocus={quietReturn.onCloseAutoFocus}
        >
          <div className="am-block">
            <AgentHead status={status} check />
            <AccountLine status={status} />
            <DropdownMenu.Sub {...submenus.sub("model")}>
              <DropdownMenu.SubTrigger
                className="am-row am-model"
                disabled={status.models.length === 0}
                {...submenus.trigger("model")}
              >
                <span className="am-g" />
                <span className="am-l">Model</span>
                <span className="am-r am-val">
                  {model?.name ?? "Default"}
                  <Icon name="chevronRight" />
                </span>
              </DropdownMenu.SubTrigger>
              <DropdownMenu.Portal>
                <DropdownMenu.SubContent className="menu" sideOffset={6} collisionPadding={8}>
                  <ModelChoices agents={store.agents} status={status} current={model?.id ?? null} />
                </DropdownMenu.SubContent>
              </DropdownMenu.Portal>
            </DropdownMenu.Sub>
            {model && model.efforts.length > 0 ? (
              <DropdownMenu.Sub {...submenus.sub("effort")}>
                <DropdownMenu.SubTrigger className="am-row am-model" {...submenus.trigger("effort")}>
                  <span className="am-g" />
                  <span className="am-l">Effort</span>
                  <span className="am-r am-val">
                    {effort?.name ?? "Default"}
                    <Icon name="chevronRight" />
                  </span>
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent className="menu" sideOffset={6} collisionPadding={8}>
                    <EffortChoices agents={store.agents} status={status} model={model} current={effort?.id ?? null} />
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            ) : null}
            <Usage status={status} />
            <div className="am-row am-actions">
              <span className="am-g" />
              <span className="am-l am-acts">
                <DropdownMenu.Item
                  className="am-link"
                  onSelect={() => store.agents.open(status.provider, agentInfo(status.provider).usageUrl)}
                >
                  Manage usage
                  <Icon name="external" />
                </DropdownMenu.Item>
                {status.account ? (
                  <DropdownMenu.Item className="am-link" onSelect={() => void store.agents.signOut(status.provider)}>
                    Sign out
                  </DropdownMenu.Item>
                ) : null}
              </span>
            </div>
          </div>
          {COMING_AGENTS.map((agent) => (
            <DropdownMenu.Item key={agent.name} className="am-row am-item" disabled>
              <span className="am-g" />
              <span className="am-l am-dim">{agent.name}</span>
              <span className="am-r">
                <span className="chat-tag">Coming soon</span>
              </span>
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Separator className="menu-sep" />
          <DropdownMenu.Item className="am-row am-item" onSelect={() => store.openSettings("agents")}>
            <span className="am-g" />
            <span className="am-l">Agent settings…</span>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function ModelChoices({
  agents,
  status,
  current,
}: {
  agents: AgentsStore;
  status: AgentStatus;
  current: string | null;
}) {
  return (
    <DropdownMenu.RadioGroup
      value={current ?? ""}
      onValueChange={(id) => {
        const model = status.models.find((candidate) => candidate.id === id);
        if (model) void agents.configure(status.provider, { model: model.isDefault ? null : model.id });
      }}
    >
      {status.models.map((model) => (
        <DropdownMenu.RadioItem key={model.id} className="menu-item" value={model.id}>
          <span className="mi-check">
            <DropdownMenu.ItemIndicator>
              <Icon name="check" />
            </DropdownMenu.ItemIndicator>
          </span>
          <span className="mi-label">{model.name}</span>
        </DropdownMenu.RadioItem>
      ))}
    </DropdownMenu.RadioGroup>
  );
}

/** The efforts the model offers; choosing the model's default follows it to other models. */
function EffortChoices({
  agents,
  status,
  model,
  current,
}: {
  agents: AgentsStore;
  status: AgentStatus;
  model: AgentModel;
  current: string | null;
}) {
  return (
    <DropdownMenu.RadioGroup
      value={current ?? ""}
      onValueChange={(id) => {
        if (model.efforts.some((effort) => effort.id === id)) {
          void agents.configure(status.provider, { effort: id === model.defaultEffort ? null : id });
        }
      }}
    >
      {model.efforts.map((effort) => (
        <DropdownMenu.RadioItem key={effort.id} className="menu-item" value={effort.id}>
          <span className="mi-check">
            <DropdownMenu.ItemIndicator>
              <Icon name="check" />
            </DropdownMenu.ItemIndicator>
          </span>
          <span className="mi-label">{effort.name}</span>
        </DropdownMenu.RadioItem>
      ))}
    </DropdownMenu.RadioGroup>
  );
}

/** The agent's name, with its plan at the right. */
export function AgentHead({ status, check }: { status: AgentStatus; check?: boolean }) {
  const plan = planName(status);
  return (
    <div className="am-row am-head">
      <span className="am-g">{check ? <Icon name="check" /> : null}</span>
      <span className="am-l">
        <b>{status.name}</b>
      </span>
      <span className="am-r">{plan ? <span className="am-faint">{plan}</span> : null}</span>
    </div>
  );
}

export function AccountLine({ status }: { status: AgentStatus }) {
  const label = status.account?.label;
  if (!label) return null;
  return (
    <div className="am-row am-email">
      <span className="am-g" />
      <span className="am-l am-faint">{label}</span>
    </div>
  );
}

/** Each usage window: its name and reset, the share used at the right, and a bar under it. */
export function Usage({ status }: { status: AgentStatus }) {
  const now = useMinute();
  const windows = status.usage?.windows ?? [];
  return (
    <>
      {windows.map((window) => (
        <UsageWindow key={window.minutes ?? "usage"} window={window} now={now} />
      ))}
    </>
  );
}

function UsageWindow({ window, now }: { window: AgentUsageWindow; now: number }) {
  const used = percent(window);
  return (
    <>
      <div className="am-row am-ulabel">
        <span className="am-g" />
        <span className="am-l">
          {windowName(window)}
          {window.resetsAt ? <span className="am-faint"> · resets {resetTime(window.resetsAt, now)}</span> : null}
        </span>
        <span className="am-r">{used}%</span>
      </div>
      <div className="am-row am-ubar">
        <span className="am-g" />
        <span className="chat-bar" aria-hidden="true">
          <span className="chat-bar-fill" style={{ width: `${used}%` }} />
        </span>
      </div>
    </>
  );
}

/** The time, updated each minute, for labels that say when something resets. */
export function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
