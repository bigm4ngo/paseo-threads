import { OWN_PROMPT_KEY } from "../shared/cards.ts";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { PaseoWorkspace } from "@getpaseo/client";
import type { RpcInput } from "@getpaseo/plugin";
import type {
  Edge,
  MergeSource,
  SideChat,
  TreeNode,
  branchCreate,
  distill,
  handoffLaunch,
  handoffPreview,
  mergeSend,
} from "../shared/contracts.ts";
import { withAttachmentNote } from "../shared/files.ts";
import {
  HISTORY_NOTE,
  buildHandoffPacket,
  buildManifest,
  formatMessages,
  formatTranscript,
  selectTurns,
  withoutLaunchContext,
} from "../shared/turns.ts";
import {
  LABEL,
  caches,
  cleanupLocalWorktree,
  emitLineageChanged,
  emitSideUpsert,
  errorText,
  fetchTurns,
  gitInfo,
  latestTurnText,
  launchAgent,
  liveHelpers,
  loadAgent,
  modelOf,
  pickReadOnlyMode,
  prepareLocalWorktree,
  run,
  settings,
  store,
  textAttachment,
  type Agent,
  type PaseoApi,
  type PreparedLocalWorktree,
} from "./core.ts";

// ---------- tree ----------

function makeMissingNode(agentId: string, sideChatCount: number): TreeNode {
  return {
    agentId,
    title: "Unavailable agent",
    status: "missing",
    model: "",
    archived: false,
    missing: true,
    workspaceId: null,
    workspaceName: null,
    workspaceKind: null,
    cwd: null,
    sideChatCount,
  };
}

function buildTreeNode(agent: Agent, workspace: PaseoWorkspace | null, sideChatCount: number): TreeNode {
  return {
    agentId: agent.id,
    title: agent.title ?? "Untitled agent",
    status: agent.status,
    model: modelOf(agent),
    archived: Boolean(agent.archivedAt),
    missing: false,
    workspaceId: agent.workspaceId ?? null,
    workspaceName: workspace?.name ?? null,
    workspaceKind: workspace?.workspaceKind ?? null,
    cwd: agent.cwd ?? null,
    sideChatCount,
  };
}

/** The lineage component containing `agentId`, from its root down, using RAM topology + live caches. */
export async function tree(paseo: PaseoApi, agentId: string) {
  const { rootAgentId, agentIds, edges, sideChatCounts } = store.treeTopology(agentId);
  const wsPromises = new Map<string, Promise<PaseoWorkspace | null>>();

  const getWorkspaceCachedOrFetch = (workspaceId: string | undefined): Promise<PaseoWorkspace | null> => {
    if (!workspaceId) return Promise.resolve(null);
    const cached = caches.getWorkspace(workspaceId);
    if (cached) return Promise.resolve(cached);
    let pending = wsPromises.get(workspaceId);
    if (!pending) {
      pending = paseo.workspaces
        .ref(workspaceId)
        .refresh()
        .then((ws) => {
          if (ws) caches.putWorkspace(ws);
          return ws;
        })
        .catch(() => null);
      wsPromises.set(workspaceId, pending);
    }
    return pending;
  };

  const nodes = await Promise.all(
    agentIds.map(async (id) => {
      const sideChatCount = sideChatCounts.get(id) ?? 0;
      let agent = caches.getAgentCached(id) ?? null;
      if (!agent) {
        const refreshed = await paseo.agents.ref(id).refresh().catch(() => null);
        if (!refreshed) return makeMissingNode(id, sideChatCount);
        agent = refreshed.agent;
        caches.putAgent(agent);
      }
      const workspace = await getWorkspaceCachedOrFetch(agent.workspaceId);
      return buildTreeNode(agent, workspace, sideChatCount);
    }),
  );

  return { rootAgentId, nodes, edges };
}

export async function link(paseo: PaseoApi, parentAgentId: string, childAgentId: string) {
  if (parentAgentId === childAgentId) throw new Error("An agent cannot be its own child.");
  const [parent, child] = await Promise.all([loadAgent(paseo, parentAgentId), loadAgent(paseo, childAgentId)]);
  if (store.getEdgeByChildSync(childAgentId)) throw new Error("That agent already has a parent in the tree.");
  for (let at: string | undefined = parentAgentId; at; at = store.getEdgeByChildSync(at)?.parentAgentId) {
    if (at === childAgentId) throw new Error("That link would make a cycle.");
  }
  store.insertEdge({
    kind: "link",
    parentAgentId,
    childAgentId,
    historyTurns: null,
    workspaceMode: null,
    fromModel: modelOf(parent),
    toModel: modelOf(child),
    sourceSideChatId: null,
  });
  emitLineageChanged(parentAgentId, childAgentId);
}

export async function unlink(edgeId: string) {
  const edge = store.removeEdge(edgeId);
  if (edge) emitLineageChanged(edge.parentAgentId, edge.childAgentId);
}

// ---------- isolated copies ----------

function worktreeEdge(edgeId: string) {
  const edge = store.getEdgeSync(edgeId);
  if (!edge?.worktree) throw new Error("This fork has no isolated copy.");
  if (edge.worktreeRemovedAt) throw new Error("This fork's isolated copy was already deleted.");
  return { edge, worktree: edge.worktree };
}

/** Uncommitted files and commits on the fork's branch that no other branch contains. */
export async function worktreeStatus(edgeId: string) {
  const { worktree } = worktreeEdge(edgeId);
  const git = (...args: string[]) => run("git", ["-C", worktree.path, ...args], { timeout: 10_000 }).then((r) => r.stdout);
  const exists = await stat(worktree.path).then(() => true, () => false);
  if (!exists) return { exists, changedFiles: 0, unmergedCommits: 0, path: worktree.path };
  const [statusOut, revCountOut] = await Promise.all([
    git("status", "--porcelain"),
    git("rev-list", "--count", "HEAD", "--not", `--exclude=${worktree.branch}`, "--branches"),
  ]);
  const changedFiles = statusOut.split("\n").filter(Boolean).length;
  const unmergedCommits = Number(revCountOut.trim()) || 0;
  return { exists, changedFiles, unmergedCommits, path: worktree.path };
}

/** Archives the fork and deletes its isolated copy and branch. */
export async function deleteWorktree(paseo: PaseoApi, edgeId: string, force: boolean) {
  const { edge, worktree } = worktreeEdge(edgeId);
  const status = await worktreeStatus(edgeId);
  if (!force && (status.changedFiles || status.unmergedCommits)) {
    throw new Error("The isolated copy has unsaved work. Confirm to delete it anyway.");
  }
  await paseo.agents.ref(edge.childAgentId).archive().catch(() => undefined);
  caches.removeAgent(edge.childAgentId);
  if (worktree.kind === "workspace") {
    const child = caches.getAgentCached(edge.childAgentId)
      ? { agent: caches.getAgentCached(edge.childAgentId)! }
      : await paseo.agents.ref(edge.childAgentId).refresh().catch(() => null);
    if (child?.agent.workspaceId) {
      await paseo.workspaces.archive(child.agent.workspaceId).catch(() => undefined);
      caches.removeWorkspace(child.agent.workspaceId);
    }
  } else if (status.exists) {
    await run("git", ["-C", worktree.repo, "worktree", "remove", ...(force ? ["--force"] : []), worktree.path], { timeout: 60_000 });
  }
  await run("git", ["-C", worktree.repo, "worktree", "prune"]).catch(() => undefined);
  await run("git", ["-C", worktree.repo, "branch", force ? "-D" : "-d", worktree.branch]).catch(() => undefined);
  store.patchEdge(edgeId, (target) => {
    target.worktreeRemovedAt = Date.now();
  });
  emitLineageChanged(edge.parentAgentId, edge.childAgentId);
}

// ---------- turns, branches, handoff ----------

export async function listTurns(paseo: PaseoApi, agentId: string) {
  const agent = await loadAgent(paseo, agentId);
  const [turns, git] = await Promise.all([fetchTurns(paseo, agentId), gitInfo(agent.cwd)]);
  return { turns, running: agent.status === "running", model: modelOf(agent), git };
}

const KIND_TITLE = { fork: "Fork", branch: "Branch", "edit-retry": "Retry" } as const;

export async function createBranch(paseo: PaseoApi, input: RpcInput<typeof branchCreate>) {
  const source = await loadAgent(paseo, input.sourceAgentId);
  const history = input.historyTurns === 0 ? [] : (await fetchTurns(paseo, source.id)).slice(0, input.historyTurns);
  const sourceTitle = source.title ?? "agent";
  const transcript = history.length ? formatTranscript(history, `Conversation from "${sourceTitle}"`) : "";
  const turnsLabel = history.length === 1 ? "turn 1" : `turns 1-${history.length}`;

  let body: string | null = null;
  let preparedLocal: PreparedLocalWorktree | undefined;
  const localWorktree = input.workspaceMode === "worktree" && Boolean(input.repoPath?.trim());

  if (history.length && input.distillHistory && localWorktree) {
    const repo = input.repoPath!.trim();
    const [distillRes, prepRes] = await Promise.allSettled([
      runDistill(paseo, { workspaceAgentId: source.id, purpose: "history", text: transcript }),
      prepareLocalWorktree(source.cwd, repo, input.kind),
    ]);
    if (distillRes.status === "rejected") {
      if (prepRes.status === "fulfilled") await cleanupLocalWorktree(prepRes.value.worktree);
      throw distillRes.reason;
    }
    if (prepRes.status === "rejected") throw prepRes.reason;
    preparedLocal = prepRes.value;
    body = `# AI-distilled summary of ${turnsLabel} of "${sourceTitle}"\n\n${distillRes.value.text}`;
  } else if (history.length) {
    body = input.distillHistory
      ? `# AI-distilled summary of ${turnsLabel} of "${sourceTitle}"\n\n${(await runDistill(paseo, { workspaceAgentId: source.id, purpose: "history", text: transcript })).text}`
      : transcript;
  }

  const attachments = body
    ? [textAttachment(`History${input.distillHistory ? " (AI distilled)" : ""}: ${turnsLabel} of "${sourceTitle}"`, `${HISTORY_NOTE}\n\n${body}`)]
    : [];
  const at = input.kind === "fork" ? "" : ` at turn ${input.historyTurns + 1}`;
  const { worktree, ...launched } = await launchAgent(paseo, {
    source,
    model: input.model,
    thinkingOptionId: input.thinkingOptionId,
    workspaceMode: input.workspaceMode,
    allowWhileRunning: input.allowWhileRunning,
    repoPath: input.repoPath,
    preparedLocal,
    title: `${KIND_TITLE[input.kind]}${at}: ${sourceTitle}`.slice(0, 120),
    prompt: input.prompt,
    attachments,
    branchHint: input.kind,
    onFinalized: ({ agentId, worktree: finalWt }) => {
      if (!finalWt) return;
      const existing = store.getEdgeByChildSync(agentId);
      if (existing && (!existing.worktree || !existing.worktree.baseCommit)) {
        store.patchEdge(existing.id, (e) => {
          e.worktree = finalWt;
        });
        emitLineageChanged(source.id, agentId);
      }
    },
    onFailedAfterReady: (agentId) => {
      const existing = store.getEdgeByChildSync(agentId);
      if (existing) {
        if (existing.worktree?.kind === "local") void cleanupLocalWorktree(existing.worktree);
        store.removeEdge(existing.id);
        emitLineageChanged(source.id, agentId);
      }
    },
  });

  store.insertEdge({
    kind: input.kind,
    parentAgentId: source.id,
    childAgentId: launched.agentId,
    historyTurns: history.length,
    workspaceMode: input.workspaceMode,
    fromModel: modelOf(source),
    toModel: input.model,
    sourceSideChatId: null,
    prompt: input.prompt,
    worktree,
  });
  emitLineageChanged(source.id, launched.agentId);
  return launched;
}

export async function previewHandoff(paseo: PaseoApi, input: RpcInput<typeof handoffPreview>) {
  const source = await loadAgent(paseo, input.sourceAgentId);
  const repo = input.workspaceMode === "worktree" && input.repoPath?.trim() ? input.repoPath.trim() : source.cwd;
  const [turns, git] = await Promise.all([fetchTurns(paseo, source.id), gitInfo(repo)]);
  const selected = selectTurns(turns, input.range);
  const running = source.status === "running";
  const manifest = buildManifest({
    turns,
    selected,
    workspaceMode: input.workspaceMode,
    fromModel: modelOf(source),
    toModel: input.model,
    sourceRunning: running,
    dirty: git.dirty,
  });
  if (input.workspaceMode === "worktree" && !git.isRepo) {
    manifest.warnings.unshift(`${repo} is not a git repository, so a worktree cannot be created.`);
  }
  const packet = buildHandoffPacket({
    sourceTitle: source.title ?? "agent",
    cwd: source.cwd,
    fromModel: modelOf(source),
    toModel: input.model,
    selected,
    nextInstruction: input.nextInstruction,
    manifest,
  });
  return { packet, manifest, running, includedTurns: selected.length };
}

export async function launchHandoff(paseo: PaseoApi, input: RpcInput<typeof handoffLaunch>) {
  const source = await loadAgent(paseo, input.sourceAgentId);
  const prompt = input.nextInstruction.trim() || "Continue the task described in the attached handoff packet.";
  const { worktree, ...launched } = await launchAgent(paseo, {
    source,
    model: input.model,
    thinkingOptionId: input.thinkingOptionId,
    workspaceMode: input.workspaceMode,
    allowWhileRunning: input.allowWhileRunning,
    repoPath: input.repoPath,
    title: `Handoff: ${source.title ?? "agent"}`.slice(0, 120),
    prompt,
    attachments: [textAttachment(`Handoff packet from "${source.title ?? "agent"}"`, input.packet)],
    branchHint: "handoff",
    onFinalized: ({ agentId, worktree: finalWt }) => {
      if (!finalWt) return;
      const existing = store.getEdgeByChildSync(agentId);
      if (existing && (!existing.worktree || !existing.worktree.baseCommit)) {
        store.patchEdge(existing.id, (e) => {
          e.worktree = finalWt;
        });
        emitLineageChanged(source.id, agentId);
      }
    },
    onFailedAfterReady: (agentId) => {
      const existing = store.getEdgeByChildSync(agentId);
      if (existing) {
        store.removeEdge(existing.id);
        emitLineageChanged(source.id, agentId);
      }
    },
  });
  store.insertEdge({
    kind: "handoff",
    parentAgentId: source.id,
    childAgentId: launched.agentId,
    historyTurns: input.includedTurns,
    workspaceMode: input.workspaceMode,
    fromModel: modelOf(source),
    toModel: input.model,
    sourceSideChatId: null,
    prompt,
    worktree,
  });
  emitLineageChanged(source.id, launched.agentId);
  return launched;
}

// ---------- AI distill ----------

const DISTILL_PROMPT = {
  "merge-back":
    "Condense the attached material into findings for the parent session: decisions, facts learned, changed files, and open questions. " +
    "Use short bullet points. Reply with the findings only. Do not use tools.",
  handoff:
    "Rewrite the attached handoff packet as a compact brief for another coding agent: goal, current state, key decisions, " +
    "files involved, and next steps. Keep exact file paths and commands. Reply with the brief only. Do not use tools.",
  history:
    "Condense the attached conversation into a brief for an agent that will continue it: the goal, what has been done, " +
    "key decisions and their reasons, files involved, open problems and next steps. Keep exact file paths, commands and names. " +
    "Reply with the brief only. Do not use tools.",
};

/** Runs a hidden helper agent once and archives it asynchronously, whatever happens. */
export async function runDistill(paseo: PaseoApi, input: RpcInput<typeof distill>) {
  const source = await loadAgent(paseo, input.workspaceAgentId);
  if (!source.workspaceId) throw new Error("The source agent is not in a workspace.");
  const configured = settings().distillModel.trim();
  const model = configured || modelOf(source);
  const thinkingOptionId = configured
    ? settings().distillThinkingOptionId || undefined
    : (source.thinkingOptionId ?? undefined);
  const modeId = await pickReadOnlyMode(paseo, model.split("/")[0] ?? model);
  const helper = await paseo.workspaces.ref(caches.workspaceArg(source.workspaceId)).agents.create({
    config: { provider: model, thinkingOptionId, modeId },
    title: "Threads: AI distill",
    background: true,
    labels: { [LABEL]: "distill" },
    metadata: { [OWN_PROMPT_KEY]: "" },
    prompt: DISTILL_PROMPT[input.purpose],
    attachments: [textAttachment("Material to distill", input.text)],
  });
  liveHelpers.add(helper.id);
  try {
    const result = await helper.waitForFinish(5 * 60_000);
    if (result.status !== "idle") throw new Error(result.error ?? `AI distill stopped: ${result.status}.`);
    const text = result.lastMessage?.trim() || (await latestTurnText(paseo, helper.id)).trim();
    if (!text) throw new Error("AI distill returned nothing.");
    return { text, model };
  } finally {
    liveHelpers.delete(helper.id);
    void helper.archive().catch((error) => console.warn(`[paseo-threads] distill archive failed: ${errorText(error)}`));
  }
}

// ---------- merge back ----------

function resolveSource(source: MergeSource): { parentAgentId: string; chat?: SideChat; edge?: Edge } {
  if (source.kind === "side") {
    const chat = store.getChatSync(source.id);
    if (!chat) throw new Error("Side chat not found.");
    return { parentAgentId: chat.parentAgentId, chat };
  }
  const edge = store.getEdgeSync(source.id);
  if (!edge) throw new Error("Branch not found.");
  return { parentAgentId: edge.parentAgentId, edge };
}

export async function prepareMerge(paseo: PaseoApi, source: MergeSource) {
  const { parentAgentId, chat, edge } = resolveSource(source);
  if (chat) {
    const messages = chat.messages
      .filter((m) => m.text.trim() || m.attachments?.length)
      .map((m) => ({ role: m.role, text: withAttachmentNote(m) }));
    return { parentAgentId, text: formatMessages(messages, `Findings from side chat "${chat.title}"`) };
  }

  const child = await loadAgent(paseo, edge!.childAgentId);
  const turns = await fetchTurns(paseo, child.id);
  if (edge!.kind !== "link" && turns[0]) {
    turns[0] = { ...turns[0], userText: edge!.prompt ?? withoutLaunchContext(turns[0].userText) };
  }
  return { parentAgentId, text: formatTranscript(turns, `Work from branch "${child.title ?? "agent"}"`) };
}

function markMerged(source: MergeSource) {
  const at = Date.now();
  if (source.kind === "side") {
    const updated = store.patchChat(source.id, (c) => {
      c.mergedBackAt = at;
    });
    emitSideUpsert(updated, caches.timeline.getCachedTurnCount(updated.parentAgentId));
  } else {
    const updated = store.patchEdge(source.id, (e) => {
      e.mergedBackAt = at;
    });
    if (updated) emitLineageChanged(updated.parentAgentId, updated.childAgentId);
  }
}

export async function mark(source: MergeSource) {
  resolveSource(source);
  markMerged(source);
}

export async function sendMerge(paseo: PaseoApi, input: RpcInput<typeof mergeSend>) {
  const { parentAgentId } = resolveSource(input.source);
  const parent = paseo.agents.ref(parentAgentId);
  const snapshot = await parent.refresh();
  if (!snapshot || snapshot.agent.archivedAt) throw new Error("The parent agent is gone.");
  const running = snapshot.agent.status === "running";
  if (input.behavior === "steer" || !running) {
    await parent.send(input.text, running ? { activeTurnBehavior: "steer" } : undefined);
    markMerged(input.source);
    return { queued: false };
  }
  void (async () => {
    try {
      for (let i = 0; i < 12; i++) {
        const result = await parent.waitForFinish(10 * 60_000);
        if (result.status !== "timeout") break;
      }
      await parent.send(input.text);
      markMerged(input.source);
    } catch (error) {
      console.error(`[paseo-threads] queued merge-back failed: ${errorText(error)}`);
    }
  })();
  return { queued: true };
}
