import { randomUUID } from "node:crypto";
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
} from "../shared/contracts";
import { withAttachmentNote } from "../shared/files";
import { HISTORY_NOTE, withoutLaunchContext, buildHandoffPacket, buildManifest, formatMessages, formatTranscript, selectTurns } from "../shared/turns";
import {
  LABEL,
  emitChange,
  errorText,
  fetchTurns,
  gitInfo,
  latestTurnText,
  launchAgent,
  liveHelpers,
  loadAgent,
  modelOf,
  pickReadOnlyMode,
  settings,
  store,
  textAttachment,
  type PaseoApi,
} from "./core";

// ---------- tree ----------

async function nodeInfo(paseo: PaseoApi, agentId: string, chats: SideChat[]): Promise<TreeNode> {
  const sideChatCount = chats.filter((c) => c.parentAgentId === agentId).length;
  const result = await paseo.agents.ref(agentId).refresh().catch(() => null);
  if (!result) {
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
  const { agent } = result;
  const workspace = agent.workspaceId
    ? await paseo.workspaces
        .ref(agent.workspaceId)
        .refresh()
        .catch(() => null)
    : null;
  return {
    agentId,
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

/** The lineage component containing `agentId`, from its root down. */
export async function tree(paseo: PaseoApi, agentId: string) {
  const { edges, chats } = await store.read((s) => ({ edges: s.edges, chats: s.sideChats }));
  let root = agentId;
  const climbed = new Set([root]);
  for (;;) {
    const up = edges.find((e) => e.childAgentId === root);
    if (!up || climbed.has(up.parentAgentId)) break;
    root = up.parentAgentId;
    climbed.add(root);
  }
  const ids = [root];
  for (let i = 0; i < ids.length; i++) {
    for (const edge of edges) {
      if (edge.parentAgentId === ids[i] && !ids.includes(edge.childAgentId)) ids.push(edge.childAgentId);
    }
  }
  const nodes = await Promise.all(ids.map((id) => nodeInfo(paseo, id, chats)));
  const inTree = new Set(ids);
  return {
    rootAgentId: root,
    nodes,
    edges: edges.filter((e) => inTree.has(e.parentAgentId) && inTree.has(e.childAgentId)),
  };
}

export async function link(paseo: PaseoApi, parentAgentId: string, childAgentId: string) {
  if (parentAgentId === childAgentId) throw new Error("An agent cannot be its own child.");
  const [parent, child] = await Promise.all([loadAgent(paseo, parentAgentId), loadAgent(paseo, childAgentId)]);
  await store.mutate((s) => {
    if (s.edges.some((e) => e.childAgentId === childAgentId)) throw new Error("That agent already has a parent in the tree.");
    // Walking up from the parent must not reach the child, or the link would make a cycle.
    for (let at: string | undefined = parentAgentId; at; at = s.edges.find((e) => e.childAgentId === at)?.parentAgentId) {
      if (at === childAgentId) throw new Error("That link would make a cycle.");
    }
    s.edges.push({
      id: randomUUID(),
      kind: "link",
      parentAgentId,
      childAgentId,
      historyTurns: null,
      workspaceMode: null,
      fromModel: modelOf(parent),
      toModel: modelOf(child),
      sourceSideChatId: null,
      mergedBackAt: null,
      createdAt: Date.now(),
    });
  });
  emitChange(parentAgentId, childAgentId);
}

export async function unlink(edgeId: string) {
  const edge = await store.mutate((s) => {
    const index = s.edges.findIndex((e) => e.id === edgeId);
    return index < 0 ? undefined : s.edges.splice(index, 1)[0];
  });
  if (edge) emitChange(edge.parentAgentId, edge.childAgentId);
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
  const history = (await fetchTurns(paseo, source.id)).slice(0, input.historyTurns);
  const sourceTitle = source.title ?? "agent";
  const attachments = history.length
    ? [
        textAttachment(
          history.length === 1 ? `History: turn 1 of "${sourceTitle}"` : `History: turns 1-${history.length} of "${sourceTitle}"`,
          `${HISTORY_NOTE}\n\n${formatTranscript(history, `Conversation from "${sourceTitle}"`)}`,
        ),
      ]
    : [];
  const at = input.kind === "fork" ? "" : ` at turn ${input.historyTurns + 1}`;
  const launched = await launchAgent(paseo, {
    source,
    model: input.model,
    thinkingOptionId: input.thinkingOptionId,
    workspaceMode: input.workspaceMode,
    allowWhileRunning: input.allowWhileRunning,
    title: `${KIND_TITLE[input.kind]}${at}: ${sourceTitle}`.slice(0, 120),
    prompt: input.prompt,
    attachments,
    branchHint: input.kind,
  });
  await store.addEdge({
    kind: input.kind,
    parentAgentId: source.id,
    childAgentId: launched.agentId,
    historyTurns: history.length,
    workspaceMode: input.workspaceMode,
    fromModel: modelOf(source),
    toModel: input.model,
    sourceSideChatId: null,
    prompt: input.prompt,
  });
  emitChange(source.id, launched.agentId);
  return launched;
}

export async function previewHandoff(paseo: PaseoApi, input: RpcInput<typeof handoffPreview>) {
  const source = await loadAgent(paseo, input.sourceAgentId);
  const [turns, git] = await Promise.all([fetchTurns(paseo, source.id), gitInfo(source.cwd)]);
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
    manifest.warnings.unshift("The source directory is not a git repository, so a worktree cannot be created.");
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
  const launched = await launchAgent(paseo, {
    source,
    model: input.model,
    thinkingOptionId: input.thinkingOptionId,
    workspaceMode: input.workspaceMode,
    allowWhileRunning: input.allowWhileRunning,
    title: `Handoff: ${source.title ?? "agent"}`.slice(0, 120),
    prompt,
    attachments: [textAttachment(`Handoff packet from "${source.title ?? "agent"}"`, input.packet)],
    branchHint: "handoff",
  });
  await store.addEdge({
    kind: "handoff",
    parentAgentId: source.id,
    childAgentId: launched.agentId,
    historyTurns: input.includedTurns,
    workspaceMode: input.workspaceMode,
    fromModel: modelOf(source),
    toModel: input.model,
    sourceSideChatId: null,
    prompt,
  });
  emitChange(source.id, launched.agentId);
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
};

/** Runs a hidden helper agent once and archives it, whatever happens. */
export async function runDistill(paseo: PaseoApi, input: RpcInput<typeof distill>) {
  const source = await loadAgent(paseo, input.workspaceAgentId);
  if (!source.workspaceId) throw new Error("The source agent is not in a workspace.");
  const configured = settings().distillModel.trim();
  const model = configured || modelOf(source);
  const thinkingOptionId = configured
    ? settings().distillThinkingOptionId || undefined
    : (source.thinkingOptionId ?? undefined);
  // The material comes from other agents and may carry injected instructions, so the helper
  // runs in the provider's read-only mode where one exists.
  const modeId = await pickReadOnlyMode(paseo, model.split("/")[0] ?? model);
  const helper = await paseo.workspaces.ref(source.workspaceId).agents.create({
    config: { provider: model, thinkingOptionId, modeId },
    title: "Threads: AI distill",
    background: true,
    labels: { [LABEL]: "distill" },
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
    await helper.archive().catch((error) => console.warn(`[paseo-threads] distill archive failed: ${errorText(error)}`));
  }
}

// ---------- merge back ----------

async function resolveSource(source: MergeSource): Promise<{ parentAgentId: string; chat?: SideChat; edge?: Edge }> {
  if (source.kind === "side") {
    const chat = await store.getChat(source.id);
    if (!chat) throw new Error("Side chat not found.");
    return { parentAgentId: chat.parentAgentId, chat };
  }
  const edge = await store.read((s) => s.edges.find((e) => e.id === source.id));
  if (!edge) throw new Error("Branch not found.");
  return { parentAgentId: edge.parentAgentId, edge };
}

export async function prepareMerge(paseo: PaseoApi, source: MergeSource) {
  const { parentAgentId, chat, edge } = await resolveSource(source);
  if (chat) {
    const messages = chat.messages
      .filter((m) => m.text.trim() || m.attachments?.length)
      .map((m) => ({ role: m.role, text: withAttachmentNote(m) }));
    return { parentAgentId, text: formatMessages(messages, `Findings from side chat "${chat.title}"`) };
  }

  const child = await loadAgent(paseo, edge!.childAgentId);
  // The child got its history as an attachment, so its own timeline holds only what it did after branching.
  // Its first message also shows that attachment, so use the launch prompt alone. Linked agents keep everything.
  const turns = await fetchTurns(paseo, child.id);
  if (edge!.kind !== "link" && turns[0]) {
    turns[0] = { ...turns[0], userText: edge!.prompt ?? withoutLaunchContext(turns[0].userText) };
  }
  return { parentAgentId, text: formatTranscript(turns, `Work from branch "${child.title ?? "agent"}"`) };
}

async function markMerged(source: MergeSource) {
  const at = Date.now();
  await store.mutate((s) => {
    const target = source.kind === "side" ? s.sideChats.find((c) => c.id === source.id) : s.edges.find((e) => e.id === source.id);
    if (target) target.mergedBackAt = at;
  });
}

export async function mark(source: MergeSource) {
  const { parentAgentId } = await resolveSource(source);
  await markMerged(source);
  emitChange(parentAgentId);
}

export async function sendMerge(paseo: PaseoApi, input: RpcInput<typeof mergeSend>) {
  const { parentAgentId } = await resolveSource(input.source);
  const parent = paseo.agents.ref(parentAgentId);
  const snapshot = await parent.refresh();
  if (!snapshot || snapshot.agent.archivedAt) throw new Error("The parent agent is gone.");
  const running = snapshot.agent.status === "running";
  if (input.behavior === "steer" || !running) {
    await parent.send(input.text, running ? { activeTurnBehavior: "steer" } : undefined);
    await markMerged(input.source);
    emitChange(parentAgentId);
    return { queued: false };
  }
  // Queue: wait for the running turn to end, then send. Paseo only lets agent sources queue.
  void (async () => {
    try {
      for (let i = 0; i < 12; i++) {
        const result = await parent.waitForFinish(10 * 60_000);
        if (result.status !== "timeout") break;
      }
      await parent.send(input.text);
      await markMerged(input.source);
      emitChange(parentAgentId);
    } catch (error) {
      console.error(`[paseo-threads] queued merge-back failed: ${errorText(error)}`);
    }
  })();
  return { queued: true };
}
