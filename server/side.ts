import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { AttachmentRef, SideChat, sideCreate, sidePromote, sideUpdate } from "../shared/contracts";
import { planFiles, withAttachmentNote, type IncomingFile } from "../shared/files";
import { contextWindow, type ContextReason } from "../shared/context";
import { formatMessages } from "../shared/turns";
import { defaultStateDir } from "./store";
import {
  LABEL,
  emitChange,
  errorText,
  fetchTurns,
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

const NEW_TITLE = "New side chat";

const SYSTEM_PROMPT = {
  advice:
    "You are a side-chat assistant beside the user's main coding session. Recent messages from that session are attached. " +
    "Answer the user's side question concisely. Do not edit files or run commands that change state.",
  work:
    "You are a side-chat assistant working beside the user's main coding session. Recent messages from that session are attached. " +
    "Keep changes small and say exactly which files you changed.",
};

const titleFrom = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 60)}…` : line || NEW_TITLE;
};

async function archiveQuietly(paseo: PaseoApi, agentId: string | null) {
  if (!agentId) return;
  await paseo.agents
    .ref(agentId)
    .archive()
    .catch((error) => console.warn(`[paseo-threads] could not archive ${agentId}: ${errorText(error)}`));
}

const uploadsDir = (chatId: string) => path.join(defaultStateDir(), "uploads", chatId);

/**
 * Every attachment is kept in a private folder with the chat so the transcript can show it.
 * Images also go to the model natively; other files reach the agent as paths it opens with its own tools.
 */
async function prepareAttachments(chatId: string, files: readonly IncomingFile[], reuse: readonly AttachmentRef[] = []) {
  const planned = planFiles(files);
  const refs: AttachmentRef[] = [...reuse];
  if (planned.length) await mkdir(uploadsDir(chatId), { recursive: true, mode: 0o700 });
  for (const [index, f] of planned.entries()) {
    const file = `${Date.now()}-${index}-${f.name}`;
    await writeFile(path.join(uploadsDir(chatId), file), Buffer.from(f.data, "base64"), { mode: 0o600 });
    refs.push({ name: f.name, file, kind: f.kind, mimeType: f.mimeType });
  }
  const images = [
    // Kept attachments of an edited message are re-read from the chat's folder.
    ...(await Promise.all(
      reuse
        .filter((r) => r.kind === "image")
        .map(async (r) => ({ data: (await readFile(path.join(uploadsDir(chatId), r.file))).toString("base64"), mimeType: r.mimeType })),
    )),
    ...planned.filter((f) => f.kind === "image").map((f) => ({ data: f.data, mimeType: f.mimeType })),
  ];
  const others = refs.filter((r) => r.kind === "file");
  const attachments = others.length
    ? [
        textAttachment(
          "Attached files",
          "The user attached these files. They are saved on this machine; open them with your file tools:\n" +
            others.map((r) => `- ${r.name}: ${path.join(uploadsDir(chatId), r.file)}`).join("\n"),
        ),
      ]
    : [];
  return { images: images.length ? images : undefined, attachments, refs };
}

/** Contents of a file kept with a chat. Only files recorded on that chat's messages can be read. */
export async function readChatFile(chatId: string, file: string) {
  const chat = await store.getChat(chatId);
  if (!chat) throw new Error("Side chat not found.");
  const refs = [...chat.messages.flatMap((m) => m.attachments ?? []), ...(chat.pendingFiles ?? []).flat()];
  const ref = refs.find((r) => r.file === file);
  if (!ref || path.basename(ref.file) !== ref.file) throw new Error("Attachment not found.");
  const data = await readFile(path.join(uploadsDir(chatId), ref.file));
  return { mimeType: ref.mimeType, data: data.toString("base64") };
}

/** Moves the running turn's prompts, with their attachments, into the transcript. */
function settlePending(c: SideChat, at: number) {
  c.pending.forEach((prompt, i) => {
    const attachments = c.pendingFiles?.[i];
    c.messages.push({ role: "user", text: prompt, at, ...(attachments?.length ? { attachments } : {}) });
  });
  c.pending = [];
  c.pendingFiles = [];
}

export async function createChat(paseo: PaseoApi, input: RpcInput<typeof sideCreate>): Promise<SideChat> {
  const parent = await loadAgent(paseo, input.parentAgentId);
  if (!parent.workspaceId) throw new Error("This agent is not in a workspace.");
  const parentModel = modelOf(parent);
  const { sideModel, sideThinkingOptionId } = settings();
  const model = input.model ?? (sideModel || parentModel);
  const defaultThinking =
    model === sideModel ? sideThinkingOptionId || null : model === parentModel ? (parent.thinkingOptionId ?? null) : null;
  const now = Date.now();
  const chat: SideChat = {
    id: randomUUID(),
    parentAgentId: parent.id,
    workspaceId: parent.workspaceId,
    title: input.question ? titleFrom(input.question) : NEW_TITLE,
    mode: input.mode,
    model,
    thinkingOptionId: input.thinkingOptionId !== undefined ? input.thinkingOptionId : defaultThinking,
    tempAgentId: null,
    messages: [],
    pending: [],
    lastActivityAt: now,
    promotedAgentId: null,
    mergedBackAt: null,
    createdAt: now,
  };
  await store.mutate((state) => void state.sideChats.push(chat));
  emitChange(parent.id);
  return input.question || input.files?.length ? sendChat(paseo, chat.id, input.question ?? "", input.files) : chat;
}

/** Creates the hidden agent that answers a side chat. It starts idle so its ID is stored before any turn ends. */
async function startTempAgent(paseo: PaseoApi, chat: SideChat) {
  const parentRef = paseo.agents.ref(chat.parentAgentId);
  const parent = (await parentRef.refresh())?.agent;
  if (!parent) throw new Error("The parent agent was not found.");
  const provider = chat.model.split("/")[0] ?? chat.model;
  const modeId =
    chat.mode === "advice"
      ? await pickReadOnlyMode(paseo, provider)
      : provider === parent.provider
        ? (parent.currentModeId ?? undefined)
        : undefined;
  const agent = await paseo.workspaces.ref(chat.workspaceId).agents.create({
    config: {
      provider: chat.model,
      thinkingOptionId: chat.thinkingOptionId ?? undefined,
      modeId,
      systemPrompt: SYSTEM_PROMPT[chat.mode],
    },
    title: `Side chat: ${chat.title}`,
    background: true,
    // A handle (not a bare ID) makes the SDK write the parent label that Paseo uses for parentage and cascade-archive.
    parent: settings().attachToParent ? parentRef : undefined,
    labels: { [LABEL]: "side" },
  });
  await store.updateChat(chat.id, (c) => void (c.tempAgentId = agent.id));

  const attachments = [];
  const window = contextWindow(await fetchTurns(paseo, parent.id).catch(() => []), settings().contextMessages);
  if (window.messages.length) {
    attachments.push(
      textAttachment("Main session context", formatMessages(window.messages, `Recent messages from "${parent.title ?? "the main session"}"`)),
    );
  }
  // Record what this agent was given, so the transcript and menu can say how current the chat is.
  await store.updateChat(chat.id, (c) => {
    const reason: ContextReason = c.contextReason ?? (c.contextLog?.length ? "resumed after idle" : "started");
    const { fromTurn, toTurn, turnTime } = window;
    c.contextLog = [...(c.contextLog ?? []), { fromTurn, toTurn, turnTime, takenAt: Date.now(), reason, atMessage: c.messages.length }];
    c.contextReason = null;
  });
  const earlier = chat.messages.filter((m) => m.text.trim() || m.attachments?.length).map((m) => ({ role: m.role, text: withAttachmentNote(m) }));
  if (earlier.length) attachments.push(textAttachment("Side chat so far", formatMessages(earlier, "This side chat so far")));
  return { agent, attachments };
}

export async function sendChat(
  paseo: PaseoApi,
  id: string,
  typed: string,
  files: readonly IncomingFile[] = [],
  reuse: readonly AttachmentRef[] = [],
): Promise<SideChat> {
  const chat = await store.getChat(id);
  if (!chat) throw new Error("Side chat not found.");
  if (!typed.trim() && !files.length && !reuse.length) throw new Error("Type a message or attach a file.");
  const text = typed.trim() || "Please look at the attached files.";
  const { images, attachments, refs } = await prepareAttachments(id, files, reuse);

  // Mid-turn: steer the running reply instead of queueing a new one.
  if (chat.pending.length && chat.tempAgentId) {
    await paseo.agents.ref(chat.tempAgentId).send(text, { activeTurnBehavior: "steer", images, attachments });
    const updated = await store.updateChat(id, (c) => {
      c.pendingFiles = [...(c.pendingFiles ?? c.pending.map(() => [])), refs];
      c.pending.push(typed.trim());
    });
    emitChange(chat.parentAgentId);
    return updated;
  }

  let tempId = chat.tempAgentId;
  if (tempId) {
    const live = await paseo.agents.ref(tempId).refresh().catch(() => null);
    if (!live || live.agent.archivedAt) tempId = null;
  }
  const current = await store.updateChat(id, (c) => {
    // The transcript shows what was typed; an attachment-only message gets a stand-in prompt for the agent only.
    c.pending = [typed.trim()];
    c.pendingFiles = [refs];
    c.lastActivityAt = Date.now();
    if (c.title === NEW_TITLE) c.title = titleFrom(typed.trim() || refs.map((r) => r.name).join(", "));
    if (!tempId) c.tempAgentId = null;
  });
  emitChange(chat.parentAgentId);
  try {
    if (tempId) {
      await paseo.agents.ref(tempId).send(text, { images, attachments });
    } else {
      const started = await startTempAgent(paseo, current);
      await started.agent.send(text, { images, attachments: [...started.attachments, ...attachments] });
    }
  } catch (error) {
    await store.updateChat(id, (c) => {
      const at = Date.now();
      settlePending(c, at);
      c.messages.push({ role: "assistant", text: "", at, error: errorText(error) });
    });
    emitChange(chat.parentAgentId);
    throw error;
  }
  const updated = await store.getChat(id);
  return updated ?? chat;
}

/**
 * Replaces user message `index` and everything after it, then asks again. The side agent's own
 * history still holds the old wording, so it is retired and the next one gets the earlier transcript.
 */
export async function editMessage(paseo: PaseoApi, id: string, index: number, typed: string): Promise<SideChat> {
  const chat = await store.getChat(id);
  if (!chat) throw new Error("Side chat not found.");
  if (chat.pending.length) throw new Error("Stop the running reply before editing a message.");
  const target = chat.messages[index];
  if (!target || target.role !== "user") throw new Error("Only your own sent messages can be edited.");
  const kept = target.attachments ?? [];
  if (!typed.trim() && !kept.length) throw new Error("Type a message.");
  const dropped = chat.messages.slice(index).flatMap((m) => m.attachments ?? []).filter((r) => !kept.some((k) => k.file === r.file));
  await store.updateChat(id, (c) => {
    c.messages = c.messages.slice(0, index);
    c.contextLog = c.contextLog?.filter((copy) => copy.atMessage < index);
    c.contextReason = "edited";
    c.tempAgentId = null;
    c.mergedBackAt = null; // what was merged came from the conversation being replaced
    if (index === 0) c.title = NEW_TITLE; // the edited first message names the chat again
  });
  await archiveQuietly(paseo, chat.tempAgentId);
  for (const ref of dropped) await rm(path.join(uploadsDir(id), ref.file), { force: true });
  return sendChat(paseo, id, typed, [], kept);
}

/** Retires the side agent; the next message starts a new one with the main session's latest context. */
export async function refreshContext(paseo: PaseoApi, id: string) {
  const chat = await store.getChat(id);
  if (!chat) throw new Error("Side chat not found.");
  if (chat.pending.length) throw new Error("Stop the running reply before refreshing context.");
  await store.updateChat(id, (c) => {
    c.tempAgentId = null;
    c.contextReason = "refreshed";
  });
  await archiveQuietly(paseo, chat.tempAgentId);
  emitChange(chat.parentAgentId);
}

/** Records a finished turn of a side-chat agent. Called from the `agent.turn.after` hook. */
export async function recordTurn(
  paseo: PaseoApi,
  tempAgentId: string,
  turnId: string | null,
  outcome: { kind: string; error?: { message: string } },
) {
  const chat = await store.read((s) => s.sideChats.find((c) => c.tempAgentId === tempAgentId));
  if (!chat || !chat.pending.length) return;
  const text = await latestTurnText(paseo, tempAgentId, turnId).catch(() => "");
  const error =
    outcome.kind === "failed" ? (outcome.error?.message ?? "The reply failed.") : outcome.kind === "canceled" ? "Stopped" : undefined;
  let recorded = false;
  await store.mutate((s) => {
    const c = s.sideChats.find((x) => x.id === chat.id);
    if (!c || !c.pending.length) return;
    recorded = true;
    const at = Date.now();
    settlePending(c, at);
    c.messages.push({ role: "assistant", text, at, ...(error ? { error } : {}) });
    c.lastActivityAt = at;
  });
  if (recorded) emitChange(chat.parentAgentId);
}

export async function stopChat(paseo: PaseoApi, id: string) {
  const chat = await store.getChat(id);
  if (!chat?.tempAgentId || !chat.pending.length) return;
  // The SDK has no cancel; reload() reopens the session and interrupts the running turn.
  await paseo.agents.ref(chat.tempAgentId).reload();
  // Record it as stopped now; a later turn-end event finds nothing pending and is ignored.
  await recordTurn(paseo, chat.tempAgentId, null, { kind: "canceled" });
}

/** Settles a chat whose turn ended while the plugin was not listening (reload, crash, stop). */
export async function reconcile(paseo: PaseoApi, id: string) {
  const chat = await store.getChat(id);
  if (!chat?.pending.length) return;
  const live = chat.tempAgentId ? await paseo.agents.ref(chat.tempAgentId).refresh().catch(() => null) : null;
  if (live && !live.agent.archivedAt && live.agent.status === "running") return;
  if (live && !live.agent.archivedAt) {
    await recordTurn(paseo, live.agent.id, null, { kind: "completed" });
    return;
  }
  let reconciled = false;
  await store.mutate((s) => {
    const c = s.sideChats.find((x) => x.id === id);
    if (!c || !c.pending.length) return;
    reconciled = true;
    const at = Date.now();
    settlePending(c, at);
    c.messages.push({ role: "assistant", text: "", at, error: "The side-chat agent went away before replying." });
    c.tempAgentId = null;
  });
  if (reconciled) emitChange(chat.parentAgentId);
}

export async function updateChat(paseo: PaseoApi, input: RpcInput<typeof sideUpdate>): Promise<SideChat> {
  const chat = await store.getChat(input.id);
  if (!chat) throw new Error("Side chat not found.");
  const changesAgent =
    (input.mode !== undefined && input.mode !== chat.mode) ||
    (input.model !== undefined && input.model !== chat.model) ||
    (input.thinkingOptionId !== undefined && input.thinkingOptionId !== chat.thinkingOptionId);
  if (changesAgent && chat.pending.length) throw new Error("Stop the running reply before changing mode or model.");
  const updated = await store.updateChat(input.id, (c) => {
    if (input.title) c.title = input.title;
    if (input.mode) c.mode = input.mode;
    if (input.model) c.model = input.model;
    if (input.thinkingOptionId !== undefined) c.thinkingOptionId = input.thinkingOptionId;
    // The next message starts a fresh agent with the new settings and the transcript so far.
    if (changesAgent) {
      c.tempAgentId = null;
      c.contextReason = "settings changed";
    }
  });
  if (changesAgent) await archiveQuietly(paseo, chat.tempAgentId);
  emitChange(chat.parentAgentId);
  return updated;
}

export async function deleteChat(paseo: PaseoApi, id: string) {
  const chat = await store.mutate((s) => {
    const index = s.sideChats.findIndex((c) => c.id === id);
    return index < 0 ? undefined : s.sideChats.splice(index, 1)[0];
  });
  if (!chat) return;
  await archiveQuietly(paseo, chat.tempAgentId);
  await rm(uploadsDir(chat.id), { recursive: true, force: true });
  emitChange(chat.parentAgentId);
}

export async function promoteChat(paseo: PaseoApi, input: RpcInput<typeof sidePromote>) {
  const chat = await store.getChat(input.id);
  if (!chat) throw new Error("Side chat not found.");
  const parent = await loadAgent(paseo, chat.parentAgentId);
  const transcript = formatMessages(
    chat.messages.filter((m) => m.text.trim() || m.attachments?.length).map((m) => ({ role: m.role, text: withAttachmentNote(m) })),
    `Side chat "${chat.title}" (started beside "${parent.title ?? "the main session"}")`,
  );
  const prompt = input.prompt.trim() || "Continue from the attached side chat.";
  const { worktree, ...launched } = await launchAgent(paseo, {
    source: parent,
    model: input.model,
    thinkingOptionId: input.thinkingOptionId,
    workspaceMode: input.workspaceMode,
    allowWhileRunning: input.allowWhileRunning,
    repoPath: input.repoPath,
    title: chat.title,
    prompt,
    attachments: [textAttachment("Side chat transcript", transcript)],
    branchHint: "side",
  });
  await store.addEdge({
    kind: "promoted-side",
    parentAgentId: parent.id,
    childAgentId: launched.agentId,
    historyTurns: null,
    workspaceMode: input.workspaceMode,
    fromModel: chat.model,
    toModel: input.model,
    sourceSideChatId: chat.id,
    prompt,
    worktree,
  });
  await store.updateChat(chat.id, (c) => {
    c.promotedAgentId = launched.agentId;
    c.tempAgentId = null;
  });
  await archiveQuietly(paseo, chat.tempAgentId);
  emitChange(parent.id, launched.agentId);
  return launched;
}

// ---------- reaping ----------

/** Archives labelled agents no side chat claims and distill helpers left by a previous run, e.g. after a crash. */
export async function reapOrphans(paseo: PaseoApi) {
  const known = await store.read((s) => s.sideChats.map((c) => c.tempAgentId).filter(Boolean));
  for (const role of ["side", "distill"]) {
    // shortcut: one page of 200; enough unless thousands of orphans pile up.
    const page = await paseo.agents.list({
      filter: { labels: { [LABEL]: role }, includeBackground: true },
      page: { limit: 200 },
    });
    for (const { agent } of page.entries) {
      if (!agent.archivedAt && !known.includes(agent.id) && !liveHelpers.has(agent.id)) await archiveQuietly(paseo, agent.id);
    }
  }
  const busy = await store.read((s) => s.sideChats.filter((c) => c.pending.length).map((c) => c.id));
  for (const id of busy) await reconcile(paseo, id);
}

/** Archives side-chat agents idle longer than the setting. Their transcripts stay. */
export async function reapIdle(paseo: PaseoApi) {
  const minutes = settings().idleMinutes;
  if (!minutes) return;
  const cutoff = Date.now() - minutes * 60_000;
  const stale = await store.read((s) =>
    s.sideChats.filter((c) => c.tempAgentId && !c.pending.length && c.lastActivityAt < cutoff),
  );
  for (const chat of stale) {
    await archiveQuietly(paseo, chat.tempAgentId);
    await store
      .updateChat(chat.id, (c) => {
        c.tempAgentId = null;
        c.contextReason ??= "resumed after idle";
      })
      .catch(() => undefined);
    emitChange(chat.parentAgentId);
  }
}
