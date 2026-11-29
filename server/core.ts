import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { threadsSettings, type ThreadsSettings } from "../shared/contracts";
import { readOnlyModeId } from "../shared/modes";
import { buildTurns, type TimelineEntryLike, type Turn, type WorkspaceMode } from "../shared/turns";
import { ThreadsStore } from "./store";

export type PaseoApi = PluginHandlerContext["paseo"];
export type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type Agent = NonNullable<ReturnType<AgentHandle["current"]>>;
export type Attachment = { type: "text"; mimeType: "text/plain"; title: string; text: string };

export const LABEL = "paseo-threads.role";
/** AI Distill helpers still running in this process, so the orphan reaper leaves them alone. */
export const liveHelpers = new Set<string>();
export const store = new ThreadsStore();

let currentSettings: ThreadsSettings = threadsSettings.schema.parse({});
export const settings = () => currentSettings;
export function setSettings(values: ThreadsSettings) {
  currentSettings = values;
}

// ---------- change events (pushed to every open panel) ----------

const listeners = new Set<(agentIds: string[]) => void>();
export function onChange(listener: (agentIds: string[]) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function emitChange(...agentIds: Array<string | null | undefined>) {
  const ids = agentIds.filter((id): id is string => Boolean(id));
  for (const listener of listeners) listener(ids);
}

// ---------- agents ----------

/** `provider/model`; agents created without a model report the one they run on in runtimeInfo. */
export const modelOf = (agent: Pick<Agent, "provider" | "model" | "runtimeInfo">) => {
  const model = agent.model ?? agent.runtimeInfo?.model;
  return model ? `${agent.provider}/${model}` : agent.provider;
};

export async function loadAgent(paseo: PaseoApi, agentId: string): Promise<Agent> {
  const result = await paseo.agents.ref(agentId).refresh();
  if (!result) throw new Error(`Agent ${agentId} was not found.`);
  return result.agent;
}

/** The whole canonical timeline, oldest first. */
export async function fetchTimeline(paseo: PaseoApi, agentId: string): Promise<TimelineEntryLike[]> {
  const handle = paseo.agents.ref(agentId);
  const pages: TimelineEntryLike[][] = [];
  let page = await handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 500 });
  pages.unshift(page.entries as TimelineEntryLike[]);
  // shortcut: stops after 20 pages (10k entries); raise if real sessions get longer.
  for (let i = 0; page.hasOlder && page.startCursor && i < 20; i++) {
    page = await handle.timeline.refetch({
      projection: "canonical",
      direction: "before",
      cursor: page.startCursor,
      limit: 500,
    });
    pages.unshift(page.entries as TimelineEntryLike[]);
  }
  return pages.flat();
}

export async function fetchTurns(paseo: PaseoApi, agentId: string): Promise<Turn[]> {
  return buildTurns(await fetchTimeline(paseo, agentId));
}

/** Assistant text of the latest turn (or of `turnId`), joined. */
export async function latestTurnText(paseo: PaseoApi, agentId: string, turnId?: string | null): Promise<string> {
  const page = await paseo.agents
    .ref(agentId)
    .timeline.refetch({ projection: "canonical", direction: "tail", limit: 1, wholeTurns: true });
  const entries = (page.entries as TimelineEntryLike[]).filter((entry) => !turnId || entry.turnId === turnId);
  return entries
    .filter((entry) => entry.item.type === "assistant_message" && entry.item.text)
    .map((entry) => entry.item.text)
    .join("\n\n");
}

/** The provider's read-only mode. Errors propagate: failing to list modes must not silently run unrestricted. */
export async function pickReadOnlyMode(paseo: PaseoApi, provider: string): Promise<string | undefined> {
  const { modes } = await paseo.providers.listModes(provider);
  return readOnlyModeId(modes);
}

// ---------- launching ----------

export interface LaunchInput {
  source: Agent;
  model: string;
  thinkingOptionId: string | null;
  workspaceMode: WorkspaceMode;
  allowWhileRunning: boolean;
  title: string;
  prompt: string;
  attachments: Attachment[];
  branchHint: string;
}

/** Starts a full agent in the source's workspace or in a new git worktree. */
export async function launchAgent(paseo: PaseoApi, input: LaunchInput) {
  const { source } = input;
  if (!source.workspaceId) throw new Error("The source agent is not in a workspace.");
  if (input.workspaceMode === "same" && source.status === "running" && !input.allowWhileRunning) {
    throw new Error(
      "The source agent is still running in this directory. Stop it, confirm running both, or use a new worktree.",
    );
  }
  const workspace =
    input.workspaceMode === "same"
      ? paseo.workspaces.ref(source.workspaceId)
      : await paseo.workspaces.create({
          source: {
            kind: "worktree",
            cwd: source.cwd,
            action: "branch-off",
            branchName: `threads/${input.branchHint}-${Date.now().toString(36)}`,
          },
          title: input.title,
        });
  const sameProvider = input.model.split("/")[0] === source.provider;
  const agent = await workspace.agents.create({
    config: {
      provider: input.model,
      thinkingOptionId: input.thinkingOptionId ?? undefined,
      modeId: sameProvider ? (source.currentModeId ?? undefined) : undefined,
    },
    title: input.title,
    prompt: input.prompt,
    attachments: input.attachments,
  });
  return { agentId: agent.id, workspaceId: workspace.id };
}

export const textAttachment = (title: string, text: string): Attachment => ({
  type: "text",
  mimeType: "text/plain",
  title,
  text,
});

// ---------- git ----------

const run = promisify(execFile);

export async function gitInfo(cwd: string | null) {
  if (!cwd) return { isRepo: false, branch: null, dirty: null };
  try {
    const { stdout } = await run("git", ["-C", cwd, "status", "--porcelain=v1", "--branch"], { timeout: 5000 });
    const [head = "", ...changes] = stdout.split("\n").filter(Boolean);
    const branch = head.replace(/^## /, "").split("...")[0] ?? null;
    return { isRepo: true, branch, dirty: changes.length > 0 };
  } catch {
    return { isRepo: false, branch: null, dirty: null };
  }
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
