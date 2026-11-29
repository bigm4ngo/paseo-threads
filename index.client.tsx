import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { branchCreate, sideCreate, threadsDisplay, type SideMode } from "./shared/contracts";
import { FORK_PROMPT } from "./client/ForkTree";
import { requestIntent, type ThreadsTab } from "./client/intent";
import { threadsMark } from "./client/logo";
import { ThreadsPanel } from "./client/Panel";
import { SettingsScreen } from "./client/Settings";
import { setNativeForkHidden } from "./client/web";

const PANEL = "threads";
const explorer = { location: "explorer" as const };
const modelOf = (agent: Pick<PluginAgentSnapshot, "provider" | "model">) =>
  agent.model ? `${agent.provider}/${agent.model}` : agent.provider;

export default function contribute(client: PluginClientContext) {
  const removers: Array<() => void> = [];

  removers.push(
    client.addAgentPanel({ id: PANEL, title: "Threads", icon: { svg: threadsMark }, locations: ["explorer"], Component: ThreadsPanel }),
    client.addSettingsScreen({ id: "settings", title: "Threads", icon: { svg: threadsMark }, Component: SettingsScreen }),
  );

  // ---------- slash commands ----------

  const sideCommand = (name: string, mode: SideMode, description: string) =>
    client.addSlashCommand({
      name,
      description,
      argumentHint: "[question]",
      context: "agent",
      async onSubmit({ args, agent, rpc, openPanel }) {
        const question = args.trim();
        const chat = question ? (await rpc(sideCreate, { parentAgentId: agent.id, mode, question })).chat : null;
        requestIntent({ agentId: agent.id, tab: "side", sideChatId: chat?.id });
        openPanel(PANEL, explorer);
      },
    });
  removers.push(
    sideCommand("btw", "advice", "Ask a read-only side question in Threads"),
    sideCommand("side", "work", "Start a side chat that can make changes"),
    client.addSlashCommand({
      name: "fork",
      description: "Fork this agent with its full history (Threads)",
      argumentHint: "[first prompt]",
      context: "agent",
      async onSubmit({ args, agent, rpc, openPanel }) {
        await rpc(branchCreate, {
          sourceAgentId: agent.id,
          kind: "fork",
          historyTurns: 100_000,
          prompt: args.trim() || FORK_PROMPT,
          model: modelOf(agent),
          thinkingOptionId: agent.thinkingOptionId,
          workspaceMode: "same",
          allowWhileRunning: false,
        });
        requestIntent({ agentId: agent.id, tab: "tree" });
        openPanel(PANEL, explorer);
      },
    }),
    client.addSlashCommand({
      name: "handoff",
      description: "Hand this task to another model or workspace (Threads)",
      argumentHint: "[next instruction]",
      context: "agent",
      onSubmit({ args, agent, openPanel }) {
        requestIntent({ agentId: agent.id, tab: "handoff", handoffInstruction: args.trim() });
        openPanel(PANEL, explorer);
      },
    }),
  );

  // ---------- Command Center ----------

  const open = (id: string, title: string, icon: string, tab: ThreadsTab, keywords: string[]) =>
    client.addCommandCenterItem({
      id,
      title,
      icon,
      keywords,
      context: "agent",
      onSelect({ agent, openPanel }) {
        requestIntent({ agentId: agent.id, tab });
        openPanel(PANEL, explorer);
      },
    });
  removers.push(
    open("open-side", "Threads: Side chats", "MessageCircleQuestion", "side", ["btw", "side", "ask", "question"]),
    open("open-tree", "Threads: Fork tree", "GitFork", "tree", ["fork", "branch", "lineage", "merge"]),
    open("open-turns", "Threads: Edit & retry a turn", "ListOrdered", "turns", ["retry", "edit", "branch", "turn"]),
    open("open-handoff", "Threads: Hand off", "ArrowRightLeft", "handoff", ["handoff", "provider", "model", "transfer"]),
    client.addCommandCenterItem({
      id: "settings",
      title: "Threads: Settings",
      icon: "Settings2",
      keywords: ["threads", "side chat", "distill"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("settings");
      },
    }),
  );

  // ---------- composer pill on every visible agent ----------

  const pills = new Map<string, PluginButtonRegistration>();
  const lifetime = new AbortController();
  const register = (agent: { id: string; workspaceId?: string | null; background?: boolean }) => {
    if (lifetime.signal.aborted || !agent.workspaceId || agent.background) return;
    const { id: agentId, workspaceId } = agent;
    pills.get(agentId)?.remove();
    pills.set(
      agentId,
      client.addComposerPill({
        id: "threads",
        workspaceId,
        agentId,
        button: {
          title: "Open Threads: side chats, forks, turns and handoff",
          icon: { svg: threadsMark },
          label: "Threads",
          behavior: { kind: "action", onPress: () => client.openPanel(PANEL, { workspaceId, agentId, location: "explorer" }) },
        },
      }),
    );
  };
  const removeAll = () => {
    for (const pill of pills.values()) pill.remove();
    pills.clear();
  };
  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          removeAll();
          for (const { agent } of entries) register(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") return register(update.agent);
          pills.get(update.agentId)?.remove();
          pills.delete(update.agentId);
        },
      });
      lifetime.signal.addEventListener("abort", () => void subscription.release(), { once: true });
    })
    .catch((error) => {
      if (!lifetime.signal.aborted) console.error("[paseo-threads] agent observation failed", error);
    });

  // ---------- optional: hide Paseo's own fork button (desktop and web only) ----------

  const display = client.subscribe(threadsDisplay, {}, ({ hideNativeFork }) => setNativeForkHidden(hideNativeFork));

  return () => {
    display();
    setNativeForkHidden(false);
    lifetime.abort();
    removeAll();
    for (const remove of removers) remove();
  };
}
