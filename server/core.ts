import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { CreationSnapshot } from "@getpaseo/protocol/messages";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  threadsSettings,
  type Edge,
  type SideChat,
  type ThreadsEvent,
  type ThreadsSettings,
} from "../shared/contracts.ts";
import { FORK_OF_KEY } from "../shared/cards.ts";
import { perf } from "../shared/perf.ts";
import { sameForkOf, type ForkOfMeta } from "../shared/sidebarTree.ts";
import type { Turn, WorkspaceMode } from "../shared/turns.ts";
import { ServerCaches } from "./cache.ts";
import { fastBaseCommit, fastGitInfo, fastNearbyRepos, readHeadFast, run } from "./git.ts";
import { SideAgentPool } from "./pool.ts";
import { ThreadsStore } from "./store.ts";
import { WorktreePool } from "./worktree-pool.ts";

export type PaseoApi = PluginHandlerContext["paseo"];
export type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type Agent = NonNullable<ReturnType<AgentHandle["current"]>>;
export type Attachment = { type: "text"; mimeType: "text/plain"; title: string; text: string };

export const LABEL = "paseo-threads.role";
/** AI Distill helpers still running in this process, so the orphan reaper leaves them alone. */
export const liveHelpers = new Set<string>();
export const store = new ThreadsStore();
export const caches = new ServerCaches();
export const sidePool = new SideAgentPool({ labelKey: LABEL });
export const worktreePool = new WorktreePool();

perf.setReadyCounters(() => ({
  sideReady: sidePool.readyCount(),
  worktreeReady: worktreePool.readyCount(),
}));

let currentSettings: ThreadsSettings = threadsSettings.schema.parse({});
export const settings = () => currentSettings;
export function setSettings(values: ThreadsSettings) {
  currentSettings = values;
}

let callerAgentIdSupported = true;
export function supportsCallerAgentId(): boolean {
  return callerAgentIdSupported;
}
export function markCallerAgentIdUnsupported(): void {
  callerAgentIdSupported = false;
}
export function isCallerIdUnsupported(error: unknown): boolean {
  return /caller-selected creation IDs/i.test(errorText(error));
}

// ---------- typed delta events (pushed to open panels) ----------

const listeners = new Set<(event: ThreadsEvent) => void>();
export function onEvent(listener: (event: ThreadsEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function emitEvent(event: ThreadsEvent): void {
  for (const listener of listeners) listener(event);
}
export function emitSideUpsert(chat: SideChat, currentTurn?: number | null): void {
  emitEvent({
    type: "side.upsert",
    parentAgentId: chat.parentAgentId,
    chat,
    ...(currentTurn !== undefined ? { currentTurn } : {}),
  });
}
export function emitSideDelete(parentAgentId: string, chatId: string): void {
  emitEvent({ type: "side.delete", parentAgentId, chatId });
}
export function emitTurnsUpdated(agentId: string, turnCount: number): void {
  emitEvent({ type: "turns.updated", agentId, turnCount });
}
export function emitLineageChanged(...agentIds: Array<string | null | undefined>): void {
  const ids = agentIds.filter((id): id is string => Boolean(id));
  emitEvent({ type: "lineage.changed", agentIds: ids });
  for (const id of ids) syncForkOf(id);
}

// The fork tree also lives on each child agent's metadata, so the sidebar view can nest forks from
// Paseo's own agent list without asking the plugin. `paseo` is bound by the first handler.
// Writing metadata bumps the agent's updatedAt (and its displayed age), so skip writes that change nothing.
let lineagePaseo: PaseoApi | null = null;
const forkOfWritten = new Map<string, ForkOfMeta>();
const forkOfInFlight = new Map<string, Promise<void>>();
function syncForkOf(agentId: string): void {
  const paseo = lineagePaseo;
  if (!paseo) return;
  const prev = forkOfInFlight.get(agentId) ?? Promise.resolve();
  const next = prev.then(async () => {
    const edge = store.getEdgeByChildSync(agentId);
    const value: ForkOfMeta = edge ? { parent: edge.parentAgentId, kind: edge.kind, merged: edge.mergedBackAt != null } : null;
    try {
      const current = forkOfWritten.has(agentId)
        ? forkOfWritten.get(agentId)
        : (await loadAgent(paseo, agentId)).metadata?.[FORK_OF_KEY];
      if (sameForkOf(current, value)) {
        forkOfWritten.set(agentId, value);
        return;
      }
      await paseo.agents.ref(agentId).setMetadata({ [FORK_OF_KEY]: value });
      forkOfWritten.set(agentId, value);
    } catch {
      // archived or deleted agents keep whatever they had
    }
  });
  forkOfInFlight.set(agentId, next);
  void next.finally(() => {
    if (forkOfInFlight.get(agentId) === next) forkOfInFlight.delete(agentId);
  });
}

/** Binds the client used for fork metadata and tags every recorded fork once (older forks predate the tag). */
export function bindLineageSync(paseo: PaseoApi): void {
  if (lineagePaseo) return;
  lineagePaseo = paseo;
  void store.read((s) => s.edges.map((e) => e.childAgentId)).then((children) => children.forEach(syncForkOf));
}
export function emitChange(...agentIds: Array<string | null | undefined>) {
  emitLineageChanged(...agentIds);
}

// ---------- agents, timelines, modes ----------

/** `provider/model`; agents created without a model report the one they run on in runtimeInfo. */
export const modelOf = (agent: Pick<Agent, "provider" | "model" | "runtimeInfo">) => {
  const model = agent.model ?? agent.runtimeInfo?.model;
  return model ? `${agent.provider}/${model}` : agent.provider;
};

export async function loadAgent(paseo: PaseoApi, agentId: string): Promise<Agent> {
  return caches.getAgent(paseo, agentId);
}

/** The whole canonical timeline, oldest first (cached in RAM with coalescing). */
export async function fetchTurns(paseo: PaseoApi, agentId: string): Promise<Turn[]> {
  return caches.timeline.getTurns(paseo, agentId);
}

/** Assistant text of the latest turn (or of `turnId`), joined. */
export async function latestTurnText(paseo: PaseoApi, agentId: string, turnId?: string | null): Promise<string> {
  const page = await paseo.agents
    .ref(agentId)
    .timeline.refetch({ projection: "canonical", direction: "tail", limit: 1, wholeTurns: true });
  const entries = page.entries.filter((entry) => !turnId || entry.turnId === turnId);
  return entries
    .filter((entry) => entry.item.type === "assistant_message" && entry.item.text)
    .map((entry) => (entry.item as { text?: string }).text ?? "")
    .filter(Boolean)
    .join("\n\n");
}

/** The provider's read-only mode (cached in RAM). Errors propagate: never fails open. */
export async function pickReadOnlyMode(paseo: PaseoApi, provider: string): Promise<string | undefined> {
  return caches.getReadOnlyMode(paseo, provider);
}

// ---------- local worktree preparation ----------

export interface PreparedLocalWorktree {
  worktree: NonNullable<Edge["worktree"]>;
  branch: string;
  systemPrompt: string;
}

export async function prepareLocalWorktree(
  sourceCwd: string,
  repo: string,
  branchHint: string,
): Promise<PreparedLocalWorktree> {
  if (!path.isAbsolute(repo)) throw new Error(`Repository path must be absolute: ${repo}`);
  if (!(await readHeadFast(repo)).isRepo) {
    throw new Error(`${repo} is not a git repository, so it cannot get an isolated worktree.`);
  }
  const branch = `threads/${branchHint}-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
  const dir = path.join(sourceCwd, ".threads-worktrees", `${path.basename(repo)}-${branch.split("/")[1]}`);
  let claimed = await worktreePool.claim(sourceCwd, repo, dir, branch);
  if (!claimed) {
    await mkdir(path.dirname(dir), { recursive: true });
    const baseCommit = await fastBaseCommit(repo);
    await run("git", ["-C", repo, "worktree", "add", "-b", branch, dir], { timeout: 60_000 });
    claimed = { path: dir, repo, branch, baseCommit };
  }
  const systemPrompt =
    `You are working in an isolated git worktree of ${repo} at ${dir} (branch ${branch}). ` +
    `Make every change inside ${dir} and run commands from there. Do not edit files outside it: ` +
    `${repo} and the rest of ${sourceCwd} belong to other sessions.`;
  return { worktree: { kind: "local", ...claimed }, branch, systemPrompt };
}

export async function cleanupLocalWorktree(worktree: NonNullable<Edge["worktree"]>): Promise<void> {
  await run("git", ["-C", worktree.repo, "worktree", "remove", "--force", worktree.path], { timeout: 30_000 }).catch(
    () => undefined,
  );
  await run("git", ["-C", worktree.repo, "worktree", "prune"]).catch(() => undefined);
  await run("git", ["-C", worktree.repo, "branch", "-D", worktree.branch]).catch(() => undefined);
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
  preparedLocal?: PreparedLocalWorktree;
  onFinalized?: (info: { agentId: string; workspaceId: string; worktree: Edge["worktree"] }) => void;
  onFailedAfterReady?: (agentId: string, error: unknown) => void;
}

/**
 * Starts a full agent in the source's workspace or in a new git worktree.
 * Resolves as soon as `CreationSnapshot.phase === "agent_ready"` so the UI opens the new tab immediately.
 */
export async function launchAgent(paseo: PaseoApi, input: LaunchInput) {
  const { source } = input;
  if (!source.workspaceId) throw new Error("The source agent is not in a workspace.");
  if (input.workspaceMode === "same" && source.status === "running" && !input.allowWhileRunning) {
    throw new Error(
      "The source agent is still running in this directory. Stop it, confirm running both, or use a new worktree.",
    );
  }
  const repo = input.workspaceMode === "worktree" ? (input.repoPath?.trim() || source.cwd) : source.cwd;
  if (input.workspaceMode === "worktree" && !input.preparedLocal) {
    if (!path.isAbsolute(repo)) throw new Error(`Repository path must be absolute: ${repo}`);
    if (!(await readHeadFast(repo)).isRepo) {
      throw new Error(
        `${repo} is not a git repository, so it cannot get an isolated worktree. Use Same workspace, or choose a repository.`,
      );
    }
  }

  const branch = input.preparedLocal?.branch ?? `threads/${input.branchHint}-${Date.now().toString(36)}`;
  const localWorktree = input.workspaceMode === "worktree" && Boolean(input.repoPath?.trim());
  let systemPrompt: string | undefined = input.preparedLocal?.systemPrompt;
  let worktree: Edge["worktree"] = input.preparedLocal?.worktree ?? null;

  if (localWorktree && !input.preparedLocal) {
    const prep = await prepareLocalWorktree(source.cwd, repo, input.branchHint);
    worktree = prep.worktree;
    systemPrompt = prep.systemPrompt;
  }

  const sameProvider = input.model.split("/")[0] === source.provider;
  const modeId = sameProvider ? (source.currentModeId ?? undefined) : undefined;
  const config = {
    provider: input.model,
    thinkingOptionId: input.thinkingOptionId ?? undefined,
    modeId,
    ...(systemPrompt ? { systemPrompt } : {}),
  };

  // Same workspace or local worktree inside the source workspace.
  if (input.workspaceMode === "same" || localWorktree) {
    const wsRef = paseo.workspaces.ref(caches.workspaceArg(source.workspaceId));
    const runCreate = async (usePreId: boolean): Promise<{ agentId: string; workspaceId: string; worktree: Edge["worktree"] }> => {
      const preAgentId = usePreId && callerAgentIdSupported ? randomUUID() : undefined;
      let observedAgentId: string | null = preAgentId ?? null;
      let resolvedEarly = false;
      return new Promise((resolve, reject) => {
        const onEvent = (snap: CreationSnapshot) => {
          if (snap.agent) caches.putAgent(snap.agent as Agent);
          if (snap.workspace) caches.putWorkspace(snap.workspace);
          if (snap.agentId) observedAgentId = snap.agentId;
          if (resolvedEarly) return;
          if (
            (snap.phase === "agent_ready" || snap.phase === "prompt_started" || snap.phase === "completed") &&
            snap.agentId
          ) {
            resolvedEarly = true;
            resolve({
              agentId: snap.agentId,
              workspaceId: snap.workspaceId ?? source.workspaceId!,
              worktree,
            });
          }
        };
        const op = wsRef.agents.create({
          ...(preAgentId ? { agentId: preAgentId } : {}),
          config,
          title: input.title,
          prompt: input.prompt,
          attachments: input.attachments,
          onEvent,
        });
        op.then(
          (agent) => {
            const agentSnapshot = agent.current();
            if (agentSnapshot) caches.putAgent(agentSnapshot);
            observedAgentId = agent.id;
            if (!resolvedEarly) {
              resolvedEarly = true;
              resolve({ agentId: agent.id, workspaceId: agent.workspaceId ?? source.workspaceId!, worktree });
            } else {
              input.onFinalized?.({
                agentId: agent.id,
                workspaceId: agent.workspaceId ?? source.workspaceId!,
                worktree,
              });
            }
          },
          (err) => {
            if (!resolvedEarly) {
              reject(err);
              return;
            }
            if (observedAgentId) input.onFailedAfterReady?.(observedAgentId, err);
          },
        );
      });
    };

    try {
      try {
        return await runCreate(true);
      } catch (error) {
        if (callerAgentIdSupported && isCallerIdUnsupported(error)) {
          markCallerAgentIdUnsupported();
          return await runCreate(false);
        }
        throw error;
      }
    } catch (error) {
      // The agent never started, so nobody will use (or delete) the isolated copy made for it.
      if (worktree?.kind === "local") await cleanupLocalWorktree(worktree);
      throw error;
    }
  }

  // Paseo-owned worktree workspace: ONE atomic workspaces.create({ agent }) with agent_ready early return.
  const baseCommitPromise = fastBaseCommit(repo).catch(() => "");
  const runAtomicWorkspace = async (
    usePreId: boolean,
  ): Promise<{ agentId: string; workspaceId: string; worktree: Edge["worktree"] }> => {
    const preAgentId = usePreId && callerAgentIdSupported ? randomUUID() : undefined;
    let observedAgentId: string | null = preAgentId ?? null;
    let resolvedEarly = false;
    let observedDir: string | undefined;

    return new Promise((resolve, reject) => {
      const onEvent = (snap: CreationSnapshot) => {
        if (snap.workspace) {
          caches.putWorkspace(snap.workspace);
          if (snap.workspace.workspaceDirectory) observedDir = snap.workspace.workspaceDirectory;
        }
        if (snap.agent) caches.putAgent(snap.agent as Agent);
        if (snap.agentId) observedAgentId = snap.agentId;
        if (resolvedEarly) return;
        if (
          (snap.phase === "agent_ready" || snap.phase === "prompt_started" || snap.phase === "completed") &&
          snap.agentId &&
          snap.workspaceId
        ) {
          resolvedEarly = true;
          resolve({
            agentId: snap.agentId,
            workspaceId: snap.workspaceId,
            worktree: observedDir ? { kind: "workspace", path: observedDir, repo, branch, baseCommit: "" } : null,
          });
        }
      };

      const op = paseo.workspaces.create({
        source: { kind: "worktree", cwd: repo, action: "branch-off", branchName: branch },
        title: input.title,
        agent: {
          ...(preAgentId ? { agentId: preAgentId } : {}),
          cwd: repo,
          config,
          title: input.title,
          prompt: input.prompt,
          attachments: input.attachments,
        },
        onEvent,
      });

      op.then(
        async (workspace) => {
          const snap = workspace.current();
          if (snap) caches.putWorkspace(snap);
          const dir = snap?.workspaceDirectory ?? observedDir ?? (await workspace.refresh().catch(() => null))?.workspaceDirectory;
          const baseCommit = (dir ? await fastBaseCommit(dir).catch(() => "") : "") || (await baseCommitPromise);
          const finalWorktree: Edge["worktree"] = dir ? { kind: "workspace", path: dir, repo, branch, baseCommit } : null;

          if (!resolvedEarly) {
            // Fallback if host emitted no creation events (older host); find created agent in workspace.
            const list = await paseo.agents.list({ page: { limit: 20 } }).catch(() => null);
            const createdId =
              observedAgentId ?? list?.entries.find((e) => e.agent.workspaceId === workspace.id)?.agent.id;
            if (!createdId) {
              reject(new Error("The workspace was created without an agent."));
              return;
            }
            observedAgentId = createdId;
            resolvedEarly = true;
            resolve({ agentId: createdId, workspaceId: workspace.id, worktree: finalWorktree });
          } else if (observedAgentId || finalWorktree) {
            const targetAgentId =
              observedAgentId ??
              (await paseo.agents.list({ page: { limit: 20 } }).catch(() => null))?.entries.find(
                (e) => e.agent.workspaceId === workspace.id,
              )?.agent.id;
            if (targetAgentId) {
              input.onFinalized?.({ agentId: targetAgentId, workspaceId: workspace.id, worktree: finalWorktree });
            }
          }
        },
        async (err) => {
          if (resolvedEarly) {
            if (observedAgentId) input.onFailedAfterReady?.(observedAgentId, err);
            return;
          }
          // Legacy hosts without caller-selected creation IDs reject `workspaces.create({ agent })` with `agentId`.
          if (isCallerIdUnsupported(err)) {
            reject(err);
            return;
          }
          reject(err);
        },
      );
    });
  };

  try {
    return await runAtomicWorkspace(true);
  } catch (error) {
    if (!isCallerIdUnsupported(error)) throw error;
    markCallerAgentIdUnsupported();
    // Legacy host 2-step fallback without agentId.
    const workspace = await paseo.workspaces.create({
      source: { kind: "worktree", cwd: repo, action: "branch-off", branchName: branch },
      title: input.title,
    });
    const wsSnap = workspace.current();
    if (wsSnap) caches.putWorkspace(wsSnap);
    const agent = await workspace.agents.create({
      config,
      title: input.title,
      prompt: input.prompt,
      attachments: input.attachments,
    });
    const dir = wsSnap?.workspaceDirectory ?? (await workspace.refresh().catch(() => null))?.workspaceDirectory;
    const baseCommit = dir ? await fastBaseCommit(dir).catch(() => "") : "";
    worktree = dir ? { kind: "workspace", path: dir, repo, branch, baseCommit } : null;
    return { agentId: agent.id, workspaceId: workspace.id, worktree };
  }
}

export const textAttachment = (title: string, text: string): Attachment => ({
  type: "text",
  mimeType: "text/plain",
  title,
  text,
});

// ---------- git ----------

export { run };

export async function gitInfo(cwd: string | null, options?: { checkDirty?: boolean }) {
  return fastGitInfo(cwd, options);
}

export async function nearbyRepos(cwd: string) {
  return fastNearbyRepos(cwd);
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
