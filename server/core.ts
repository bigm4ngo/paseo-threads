import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { threadsSettings, type Edge, type ThreadsSettings } from "../shared/contracts";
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
  repoPath?: string;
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
  // The user may pick another repository when the agent's own folder is not one.
  const repo = input.workspaceMode === "worktree" ? (input.repoPath?.trim() || source.cwd) : source.cwd;
  if (input.workspaceMode === "worktree") {
    if (!path.isAbsolute(repo)) throw new Error(`Repository path must be absolute: ${repo}`);
    if (!(await gitInfo(repo)).isRepo) {
      throw new Error(
        `${repo} is not a git repository, so it cannot get an isolated worktree. Use Same workspace, or choose a repository.`,
      );
    }
  }
  const branch = `threads/${input.branchHint}-${Date.now().toString(36)}`;
  // A repository picked inside the agent's folder: Paseo gives each workspace one folder, so a separate
  // worktree workspace would not open as a tab here. Instead the worktree goes inside this folder and the
  // fork, a tab in this workspace, is told to work only in it.
  const localWorktree = input.workspaceMode === "worktree" && Boolean(input.repoPath?.trim());
  let systemPrompt: string | undefined;
  let worktree: Edge["worktree"] = null;
  if (localWorktree) {
    const dir = path.join(source.cwd, ".threads-worktrees", `${path.basename(repo)}-${branch.split("/")[1]}`);
    const baseCommit = (await run("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim();
    await run("git", ["-C", repo, "worktree", "add", "-b", branch, dir], { timeout: 60_000 });
    worktree = { kind: "local", path: dir, repo, branch, baseCommit };
    systemPrompt =
      `You are working in an isolated git worktree of ${repo} at ${dir} (branch ${branch}). ` +
      `Make every change inside ${dir} and run commands from there. Do not edit files outside it: ` +
      `${repo} and the rest of ${source.cwd} belong to other sessions.`;
  }
  const workspace =
    input.workspaceMode === "same" || localWorktree
      ? paseo.workspaces.ref(source.workspaceId)
      : await paseo.workspaces.create({
          source: { kind: "worktree", cwd: repo, action: "branch-off", branchName: branch },
          title: input.title,
        });
  const sameProvider = input.model.split("/")[0] === source.provider;
  const agent = await workspace.agents.create({
    config: {
      provider: input.model,
      thinkingOptionId: input.thinkingOptionId ?? undefined,
      modeId: sameProvider ? (source.currentModeId ?? undefined) : undefined,
      ...(systemPrompt ? { systemPrompt } : {}),
    },
    title: input.title,
    prompt: input.prompt,
    attachments: input.attachments,
  });
  if (input.workspaceMode === "worktree" && !localWorktree) {
    const dir = (await workspace.refresh())?.workspaceDirectory;
    if (dir) {
      const baseCommit = (await run("git", ["-C", dir, "rev-parse", "HEAD"]).catch(() => ({ stdout: "" }))).stdout.trim();
      worktree = { kind: "workspace", path: dir, repo, branch, baseCommit };
    }
  }
  return { agentId: agent.id, workspaceId: workspace.id, worktree };
}

export const textAttachment = (title: string, text: string): Attachment => ({
  type: "text",
  mimeType: "text/plain",
  title,
  text,
});

// ---------- git ----------

export const run = promisify(execFile);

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

/** Git repositories directly inside `cwd` or one level deeper; skips hidden folders and node_modules. */
export async function nearbyRepos(cwd: string) {
  const found: { path: string; branch: string | null }[] = [];
  const isRepo = (dir: string) => stat(path.join(dir, ".git")).then(() => true, () => false);
  const children = async (dir: string) =>
    (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
      .map((e) => path.join(dir, e.name));
  // shortcut: two levels and 50 results; enough for a folder of projects, widen if users keep repos deeper.
  for (const dir of await children(cwd)) {
    if (found.length >= 50) break;
    if (await isRepo(dir)) found.push({ path: dir, branch: (await gitInfo(dir)).branch });
    else for (const sub of await children(dir)) if (found.length < 50 && (await isRepo(sub))) found.push({ path: sub, branch: (await gitInfo(sub)).branch });
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
