import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { AttachmentRef, SideChat, sideCreate, sidePromote, sideUpdate, sideWarm } from "../shared/contracts.ts";
import { contextWindow, type ContextReason } from "../shared/context.ts";
import { planFiles, withAttachmentNote, type IncomingFile } from "../shared/files.ts";
import { formatMessages } from "../shared/turns.ts";
import { defaultStateDir } from "./store.ts";
import { OWN_PROMPT_KEY } from "../shared/cards.ts";
import { poolKey, POOL_ROLE, type WarmSpec } from "./pool.ts";
import {
  LABEL,
  caches,
  emitLineageChanged,
  emitSideDelete,
  emitSideUpsert,
  errorText,
  isCallerIdUnsupported,
  latestTurnText,
  launchAgent,
  liveHelpers,
  loadAgent,
  markCallerAgentIdUnsupported,
  modelOf,
  pickReadOnlyMode,
  settings,
  sidePool,
  store,
  supportsCallerAgentId,
  textAttachment,
  worktreePool,
  type Agent,
  type PaseoApi,
} from "./core.ts";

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

/** Non-blocking background archival so user-facing RPCs never wait on teardown. */
function archiveQuietlyFireAndForget(paseo: PaseoApi, agentId: string | null): void {
  if (!agentId) return;
  caches.removeAgent(agentId);
  void paseo.agents
    .ref(agentId)
    .archive()
    .catch((error) => console.warn(`[paseo-threads] could not archive ${agentId}: ${errorText(error)}`));
}

const uploadsDir = (chatId: string) => path.join(defaultStateDir(), "uploads", chatId);

/**
 * Prepares attachments: validates synchronously in one zero-copy scan, writes non-image files in
 * parallel before agent.send (agent file tools read those paths), and writes image backups
 * concurrently with agent.send (images already travel inline as base64).
 */
async function prepareAttachments(chatId: string, files: readonly IncomingFile[], reuse: readonly AttachmentRef[] = []) {
  const planned = planFiles(files);
  const refs: AttachmentRef[] = [...reuse];
  const dir = uploadsDir(chatId);
  const now = Date.now();

  const fileWrites: Array<{ path: string; data: string }> = [];
  const imageWrites: Array<{ path: string; data: string }> = [];

  for (const [index, f] of planned.entries()) {
    const file = `${now}-${index}-${f.name}`;
    const target = path.join(dir, file);
    if (f.kind === "image") imageWrites.push({ path: target, data: f.data });
    else fileWrites.push({ path: target, data: f.data });
    refs.push({ name: f.name, file, kind: f.kind, mimeType: f.mimeType });
  }

  const reusedImagesPromise = Promise.all(
    reuse
      .filter((r) => r.kind === "image")
      .map(async (r) => ({ data: (await readFile(path.join(dir, r.file))).toString("base64"), mimeType: r.mimeType })),
  );

  if (planned.length > 0) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  const persistImagesPromise = imageWrites.length
    ? Promise.all(
        imageWrites.map((w) => writeFile(w.path, Buffer.from(w.data, "base64"), { mode: 0o600 })),
      ).then(() => undefined)
    : Promise.resolve();

  const [reusedImages] = await Promise.all([
    reusedImagesPromise,
    fileWrites.length
      ? Promise.all(fileWrites.map((w) => writeFile(w.path, Buffer.from(w.data, "base64"), { mode: 0o600 })))
      : Promise.resolve(),
  ]);

  const images = [
    ...reusedImages,
    ...planned.filter((f) => f.kind === "image").map((f) => ({ data: f.data, mimeType: f.mimeType })),
  ];
  const others = refs.filter((r) => r.kind === "file");
  const attachments = others.length
    ? [
        textAttachment(
          "Attached files",
          "The user attached these files. They are saved on this machine; open them with your file tools:\n" +
            others.map((r) => `- ${r.name}: ${path.join(dir, r.file)}`).join("\n"),
        ),
      ]
    : [];
  return { images: images.length ? images : undefined, attachments, refs, persistImagesPromise };
}

/** Contents of a file kept with a chat. Only files recorded on that chat's messages can be read. */
export async function readChatFile(chatId: string, file: string) {
  const chat = store.getChatSync(chatId);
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

async function resolveWarmSpec(
  paseo: PaseoApi,
  parent: Agent,
  mode: SideChat["mode"],
  model: string,
  thinkingOptionId: string | null,
): Promise<WarmSpec> {
  if (!parent.workspaceId) throw new Error("This agent is not in a workspace.");
  const provider = model.split("/")[0] ?? model;
  const modeId =
    mode === "advice"
      ? await pickReadOnlyMode(paseo, provider)
      : provider === parent.provider
        ? (parent.currentModeId ?? undefined)
        : undefined;
  return {
    workspaceId: parent.workspaceId,
    parentAgentId: settings().attachToParent ? parent.id : null,
    mode,
    model,
    thinkingOptionId,
    modeId,
    systemPrompt: SYSTEM_PROMPT[mode],
  };
}

/** Pre-warms a standby side-chat agent and parent timeline cache on user intent. */
export async function warmSideChat(paseo: PaseoApi, input: RpcInput<typeof sideWarm>): Promise<void> {
  caches.timeline.warm(paseo, input.parentAgentId);
  const parent = await loadAgent(paseo, input.parentAgentId);
  if (!parent.workspaceId) return;
  const parentModel = modelOf(parent);
  const { sideModel, sideThinkingOptionId } = settings();
  const model = input.model || sideModel || parentModel;
  const defaultThinking =
    model === sideModel ? sideThinkingOptionId || null : model === parentModel ? (parent.thinkingOptionId ?? null) : null;
  const thinkingOptionId = input.thinkingOptionId !== undefined ? input.thinkingOptionId : defaultThinking;
  const spec = await resolveWarmSpec(paseo, parent, input.mode, model, thinkingOptionId);
  sidePool.warm(paseo, spec, (wsId) => caches.workspaceArg(wsId));
}

/**
 * Starts (or acquires from SideAgentPool) the hidden agent for a side chat and dispatches `text`.
 * On a pool hit, sends immediately (~15 ms). On a cold miss, creates and prompts in a single shot
 * using a caller-selected `agentId` (stored before creation so early `agent.turn.after` never races).
 */
async function startAndSend(
  paseo: PaseoApi,
  chat: SideChat,
  text: string,
  images: Array<{ data: string; mimeType: string }> | undefined,
  fileAttachments: ReturnType<typeof textAttachment>[],
) {
  const parent = await loadAgent(paseo, chat.parentAgentId);
  const spec = await resolveWarmSpec(paseo, parent, chat.mode, chat.model, chat.thinkingOptionId);
  const key = poolKey(spec);

  const [turns, warm] = await Promise.all([
    caches.timeline.getContextTurns(paseo, parent.id, settings().contextMessages).catch(() => []),
    sidePool.acquire(key),
  ]);

  const window = contextWindow(turns, settings().contextMessages);
  const contextAttachments = [];
  if (window.messages.length) {
    contextAttachments.push(
      textAttachment("Main session context", formatMessages(window.messages, `Recent messages from "${parent.title ?? "the main session"}"`)),
    );
  }
  const earlier = chat.messages
    .filter((m) => m.text.trim() || m.attachments?.length)
    .map((m) => ({ role: m.role, text: withAttachmentNote(m) }));
  if (earlier.length) {
    contextAttachments.push(textAttachment("Side chat so far", formatMessages(earlier, "This side chat so far")));
  }

  const contextCopy = {
    fromTurn: window.fromTurn,
    toTurn: window.toTurn,
    turnTime: window.turnTime,
    takenAt: Date.now(),
    reason: (chat.contextReason ?? (chat.contextLog?.length ? "resumed after idle" : "started")) as ContextReason,
    atMessage: chat.messages.length,
  };
  let contextRecorded = false;
  const allAttachments = [...contextAttachments, ...fileAttachments];
  const cachedTurnCount = caches.timeline.getCachedTurnCount(parent.id);

  // Fast path: popped pre-warmed agent from SideAgentPool.
  if (warm) {
    const updated = store.patchChat(chat.id, (c) => {
      c.tempAgentId = warm.agentId;
      c.contextLog = [...(c.contextLog ?? []), contextCopy];
      c.contextReason = null;
    });
    contextRecorded = true;
    emitSideUpsert(updated, cachedTurnCount);
    try {
      await warm.handle.send(text, { images, attachments: allAttachments });
      sidePool.warm(paseo, spec, (wsId) => caches.workspaceArg(wsId));
      return;
    } catch {
      archiveQuietlyFireAndForget(paseo, warm.agentId);
      store.patchChat(chat.id, (c) => {
        if (c.tempAgentId === warm.agentId) c.tempAgentId = null;
      });
    }
  }

  // Cold miss: single-shot atomic create + prompt with pre-allocated agentId.
  const wsHandle = paseo.workspaces.ref(caches.workspaceArg(chat.workspaceId));
  const parentHandle = settings().attachToParent ? paseo.agents.ref(parent.id) : undefined;
  const createConfig = {
    provider: chat.model,
    thinkingOptionId: chat.thinkingOptionId ?? undefined,
    modeId: spec.modeId,
    systemPrompt: SYSTEM_PROMPT[chat.mode],
  };

  if (supportsCallerAgentId()) {
    const preId = randomUUID();
    const updated = store.patchChat(chat.id, (c) => {
      c.tempAgentId = preId;
      if (!contextRecorded) {
        c.contextLog = [...(c.contextLog ?? []), contextCopy];
        c.contextReason = null;
      }
    });
    contextRecorded = true;
    emitSideUpsert(updated, cachedTurnCount);

    try {
      const created = await wsHandle.agents.create({
        agentId: preId,
        config: createConfig,
        title: `Side chat: ${chat.title}`,
        background: true,
        parent: parentHandle,
        labels: { [LABEL]: "side" },
        metadata: { [OWN_PROMPT_KEY]: createConfig.systemPrompt },
        prompt: text,
        images,
        attachments: allAttachments,
      });
      const snap = created.current();
      if (snap) caches.putAgent(snap);
      sidePool.warm(paseo, spec, (wsId) => caches.workspaceArg(wsId));
      return;
    } catch (error) {
      store.patchChat(chat.id, (c) => {
        if (c.tempAgentId === preId) c.tempAgentId = null;
      });
      if (!isCallerIdUnsupported(error)) throw error;
      markCallerAgentIdUnsupported();
    }
  }

  // Legacy daemon fallback (host lacks caller-selected agentId).
  const agent = await wsHandle.agents.create({
    config: createConfig,
    title: `Side chat: ${chat.title}`,
    background: true,
    parent: parentHandle,
    labels: { [LABEL]: "side" },
    metadata: { [OWN_PROMPT_KEY]: createConfig.systemPrompt },
  });
  const snap = agent.current();
  if (snap) caches.putAgent(snap);
  const updated = store.patchChat(chat.id, (c) => {
    c.tempAgentId = agent.id;
    if (!contextRecorded) {
      c.contextLog = [...(c.contextLog ?? []), contextCopy];
      c.contextReason = null;
    }
  });
  emitSideUpsert(updated, cachedTurnCount);
  await agent.send(text, { images, attachments: allAttachments });
  sidePool.warm(paseo, spec, (wsId) => caches.workspaceArg(wsId));
}

export async function createChat(paseo: PaseoApi, input: RpcInput<typeof sideCreate>): Promise<SideChat> {
  const parent = await loadAgent(paseo, input.parentAgentId);
  if (!parent.workspaceId) throw new Error("This agent is not in a workspace.");
  const parentModel = modelOf(parent);
  const { sideModel, sideThinkingOptionId } = settings();
  const model = input.model ?? (sideModel || parentModel);
  const defaultThinking =
    model === sideModel ? sideThinkingOptionId || null : model === parentModel ? (parent.thinkingOptionId ?? null) : null;
  const thinkingOptionId = input.thinkingOptionId !== undefined ? input.thinkingOptionId : defaultThinking;
  const now = Date.now();
  const id = input.clientChatId && !store.getChatSync(input.clientChatId) ? input.clientChatId : randomUUID();
  const hasMessage = Boolean(input.question?.trim() || input.files?.length);

  if (!hasMessage) {
    const chat: SideChat = {
      id,
      parentAgentId: parent.id,
      workspaceId: parent.workspaceId,
      title: input.question ? titleFrom(input.question) : NEW_TITLE,
      mode: input.mode,
      model,
      thinkingOptionId,
      tempAgentId: null,
      messages: [],
      pending: [],
      lastActivityAt: now,
      promotedAgentId: null,
      mergedBackAt: null,
      createdAt: now,
    };
    const saved = store.insertChat(chat);
    emitSideUpsert(saved, caches.timeline.getCachedTurnCount(parent.id));
    void warmSideChat(paseo, {
      parentAgentId: parent.id,
      mode: input.mode,
      model,
      thinkingOptionId,
    }).catch(() => undefined);
    return saved;
  }

  const typed = input.question ?? "";
  const text = typed.trim() || "Please look at the attached files.";
  const { images, attachments, refs, persistImagesPromise } = await prepareAttachments(id, input.files ?? []);
  const chat: SideChat = {
    id,
    parentAgentId: parent.id,
    workspaceId: parent.workspaceId,
    title: titleFrom(typed.trim() || refs.map((r) => r.name).join(", ")),
    mode: input.mode,
    model,
    thinkingOptionId,
    tempAgentId: null,
    messages: [],
    pending: [typed.trim()],
    pendingFiles: [refs],
    lastActivityAt: now,
    promotedAgentId: null,
    mergedBackAt: null,
    createdAt: now,
  };
  const saved = store.insertChat(chat);
  emitSideUpsert(saved, caches.timeline.getCachedTurnCount(parent.id));

  try {
    await startAndSend(paseo, saved, text, images, attachments);
  } catch (error) {
    await persistImagesPromise.catch(() => undefined);
    const failed = store.patchChat(id, (c) => {
      const at = Date.now();
      settlePending(c, at);
      c.messages.push({ role: "assistant", text: "", at, error: errorText(error) });
    });
    emitSideUpsert(failed, caches.timeline.getCachedTurnCount(parent.id));
    throw error;
  }
  await persistImagesPromise;
  return store.getChatSync(id) ?? saved;
}

export async function sendChat(
  paseo: PaseoApi,
  id: string,
  typed: string,
  files: readonly IncomingFile[] = [],
  reuse: readonly AttachmentRef[] = [],
): Promise<SideChat> {
  const chat = store.getChatSync(id);
  if (!chat) throw new Error("Side chat not found.");
  if (!typed.trim() && !files.length && !reuse.length) throw new Error("Type a message or attach a file.");
  const text = typed.trim() || "Please look at the attached files.";
  const { images, attachments, refs, persistImagesPromise } = await prepareAttachments(id, files, reuse);
  const cachedTurnCount = caches.timeline.getCachedTurnCount(chat.parentAgentId);

  // Mid-turn: steer the running reply instead of queueing a new one.
  if (chat.pending.length && chat.tempAgentId) {
    await paseo.agents.ref(chat.tempAgentId).send(text, { activeTurnBehavior: "steer", images, attachments });
    const updated = store.patchChat(id, (c) => {
      c.pendingFiles = [...(c.pendingFiles ?? c.pending.map(() => [])), refs];
      c.pending.push(typed.trim());
    });
    emitSideUpsert(updated, cachedTurnCount);
    await persistImagesPromise;
    return updated;
  }

  let tempId = chat.tempAgentId;
  if (tempId && caches.getAgentCached(tempId)?.archivedAt) {
    tempId = null;
  }

  const current = store.patchChat(id, (c) => {
    c.pending = [typed.trim()];
    c.pendingFiles = [refs];
    c.lastActivityAt = Date.now();
    if (c.title === NEW_TITLE) c.title = titleFrom(typed.trim() || refs.map((r) => r.name).join(", "));
    if (!tempId) c.tempAgentId = null;
  });
  emitSideUpsert(current, cachedTurnCount);

  try {
    if (tempId) {
      try {
        await paseo.agents.ref(tempId).send(text, { images, attachments });
      } catch (err) {
        // Optimistic send-first: check if the agent went away/archived and transparently respawn if so.
        const live = await paseo.agents.ref(tempId).refresh().catch(() => null);
        if (live && !live.agent.archivedAt) throw err;
        caches.removeAgent(tempId);
        const reset = store.patchChat(id, (c) => {
          c.tempAgentId = null;
          c.contextReason ??= "resumed after idle";
        });
        await startAndSend(paseo, reset, text, images, attachments);
      }
    } else {
      await startAndSend(paseo, current, text, images, attachments);
    }
  } catch (error) {
    await persistImagesPromise.catch(() => undefined);
    const failed = store.patchChat(id, (c) => {
      const at = Date.now();
      settlePending(c, at);
      c.messages.push({ role: "assistant", text: "", at, error: errorText(error) });
    });
    emitSideUpsert(failed, cachedTurnCount);
    throw error;
  }
  await persistImagesPromise;
  return store.getChatSync(id) ?? current;
}

/**
 * Replaces user message `index` and everything after it, then asks again. The side agent's own
 * history still holds the old wording, so it is retired asynchronously and the next one gets the earlier transcript.
 */
export async function editMessage(paseo: PaseoApi, id: string, index: number, typed: string): Promise<SideChat> {
  const chat = store.getChatSync(id);
  if (!chat) throw new Error("Side chat not found.");
  if (chat.pending.length) throw new Error("Stop the running reply before editing a message.");
  const target = chat.messages[index];
  if (!target || target.role !== "user") throw new Error("Only your own sent messages can be edited.");
  const kept = target.attachments ?? [];
  if (!typed.trim() && !kept.length) throw new Error("Type a message.");
  const dropped = chat.messages
    .slice(index)
    .flatMap((m) => m.attachments ?? [])
    .filter((r) => !kept.some((k) => k.file === r.file));
  store.patchChat(id, (c) => {
    c.messages = c.messages.slice(0, index);
    c.contextLog = c.contextLog?.filter((copy) => copy.atMessage < index);
    c.contextReason = "edited";
    c.tempAgentId = null;
    c.mergedBackAt = null;
    if (index === 0) c.title = NEW_TITLE;
  });
  archiveQuietlyFireAndForget(paseo, chat.tempAgentId);
  if (dropped.length) {
    await Promise.all(dropped.map((ref) => rm(path.join(uploadsDir(id), ref.file), { force: true })));
  }
  return sendChat(paseo, id, typed, [], kept);
}

/** Retires the side agent; the next message (or pre-warmed replacement) takes the main session's latest context. */
export async function refreshContext(paseo: PaseoApi, id: string) {
  const chat = store.getChatSync(id);
  if (!chat) throw new Error("Side chat not found.");
  if (chat.pending.length) throw new Error("Stop the running reply before refreshing context.");
  const updated = store.patchChat(id, (c) => {
    c.tempAgentId = null;
    c.contextReason = "refreshed";
  });
  archiveQuietlyFireAndForget(paseo, chat.tempAgentId);
  emitSideUpsert(updated, caches.timeline.getCachedTurnCount(chat.parentAgentId));
  void warmSideChat(paseo, {
    parentAgentId: chat.parentAgentId,
    mode: chat.mode,
    model: chat.model,
    thinkingOptionId: chat.thinkingOptionId,
  }).catch(() => undefined);
}

/** Records a finished turn of a side-chat agent. Called from the `agent.turn.after` hook. */
export async function recordTurn(
  paseo: PaseoApi,
  tempAgentId: string,
  turnId: string | null,
  outcome: { kind: string; error?: { message: string } },
) {
  const chat = store.findChatByTempAgent(tempAgentId);
  if (!chat || !chat.pending.length) return;
  const text = await latestTurnText(paseo, tempAgentId, turnId).catch(() => "");
  const error =
    outcome.kind === "failed" ? (outcome.error?.message ?? "The reply failed.") : outcome.kind === "canceled" ? "Stopped" : undefined;
  let updated: SideChat | null = null;
  store.patchChat(chat.id, (c) => {
    if (!c.pending.length) return;
    const at = Date.now();
    settlePending(c, at);
    c.messages.push({ role: "assistant", text, at, agentId: tempAgentId, ...(error ? { error } : {}) });
    c.lastActivityAt = at;
    updated = c;
  });
  if (updated) {
    emitSideUpsert(updated, caches.timeline.getCachedTurnCount(chat.parentAgentId));
  }
}

export async function stopChat(paseo: PaseoApi, id: string) {
  const chat = store.getChatSync(id);
  if (!chat?.tempAgentId || !chat.pending.length) return;
  await paseo.agents.ref(chat.tempAgentId).reload();
  await recordTurn(paseo, chat.tempAgentId, null, { kind: "canceled" });
}

/** Settles a chat whose turn ended while the plugin was not listening (reload, crash, stop). */
export async function reconcile(paseo: PaseoApi, id: string) {
  const chat = store.getChatSync(id);
  if (!chat?.pending.length) return;
  const live = chat.tempAgentId ? await paseo.agents.ref(chat.tempAgentId).refresh().catch(() => null) : null;
  if (live && !live.agent.archivedAt && live.agent.status === "running") return;
  if (live && !live.agent.archivedAt) {
    await recordTurn(paseo, live.agent.id, null, { kind: "completed" });
    return;
  }
  let updated: SideChat | null = null;
  store.patchChat(id, (c) => {
    if (!c.pending.length) return;
    const at = Date.now();
    settlePending(c, at);
    c.messages.push({ role: "assistant", text: "", at, error: "The side-chat agent went away before replying." });
    c.tempAgentId = null;
    updated = c;
  });
  if (updated) emitSideUpsert(updated, caches.timeline.getCachedTurnCount(chat.parentAgentId));
}

export async function updateChat(paseo: PaseoApi, input: RpcInput<typeof sideUpdate>): Promise<SideChat> {
  const chat = store.getChatSync(input.id);
  if (!chat) throw new Error("Side chat not found.");
  const changesAgent =
    (input.mode !== undefined && input.mode !== chat.mode) ||
    (input.model !== undefined && input.model !== chat.model) ||
    (input.thinkingOptionId !== undefined && input.thinkingOptionId !== chat.thinkingOptionId);
  if (changesAgent && chat.pending.length) throw new Error("Stop the running reply before changing mode or model.");
  const updated = store.patchChat(input.id, (c) => {
    if (input.title) c.title = input.title;
    if (input.mode) c.mode = input.mode;
    if (input.model) c.model = input.model;
    if (input.thinkingOptionId !== undefined) c.thinkingOptionId = input.thinkingOptionId;
    if (changesAgent) {
      c.tempAgentId = null;
      c.contextReason = "settings changed";
    }
  });
  if (changesAgent) {
    archiveQuietlyFireAndForget(paseo, chat.tempAgentId);
    void warmSideChat(paseo, {
      parentAgentId: updated.parentAgentId,
      mode: updated.mode,
      model: updated.model,
      thinkingOptionId: updated.thinkingOptionId,
    }).catch(() => undefined);
  }
  emitSideUpsert(updated, caches.timeline.getCachedTurnCount(updated.parentAgentId));
  return updated;
}

export async function deleteChat(paseo: PaseoApi, id: string) {
  const chat = store.removeChat(id);
  if (!chat) return;
  emitSideDelete(chat.parentAgentId, id);
  archiveQuietlyFireAndForget(paseo, chat.tempAgentId);
  void rm(uploadsDir(chat.id), { recursive: true, force: true }).catch(() => undefined);
}

export async function promoteChat(paseo: PaseoApi, input: RpcInput<typeof sidePromote>) {
  const chat = store.getChatSync(input.id);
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
    onFinalized: ({ agentId, worktree: finalWt }) => {
      if (!finalWt) return;
      const existing = store.getEdgeByChildSync(agentId);
      if (existing && !existing.worktree) {
        store.patchEdge(existing.id, (e) => {
          e.worktree = finalWt;
        });
        emitLineageChanged(parent.id, agentId);
      }
    },
    onFailedAfterReady: (agentId) => {
      const existing = store.getEdgeByChildSync(agentId);
      if (existing) {
        store.removeEdge(existing.id);
        emitLineageChanged(parent.id, agentId);
      }
    },
  });
  store.insertEdge({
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
  const updated = store.patchChat(chat.id, (c) => {
    c.promotedAgentId = launched.agentId;
    c.tempAgentId = null;
  });
  archiveQuietlyFireAndForget(paseo, chat.tempAgentId);
  emitSideUpsert(updated, caches.timeline.getCachedTurnCount(parent.id));
  emitLineageChanged(parent.id, launched.agentId);
  return launched;
}

// ---------- reaping ----------

// The startup sweep only handles leftovers from an earlier plugin process. Anything newer is in
// flight (a side agent being created or just prompted) and must not be settled or archived.
const PROCESS_STARTED_AT = Date.now();

/** Archives labelled agents no side chat claims, stale pool agents, and distill helpers left by a previous run. */
export async function reapOrphans(paseo: PaseoApi) {
  const known = store.listAllTempAgentIds();
  for (const role of ["side", POOL_ROLE, "distill"]) {
    const page = await paseo.agents.list({
      filter: { labels: { [LABEL]: role }, includeBackground: true },
      page: { limit: 200 },
    });
    for (const { agent } of page.entries) {
      if (Date.parse(agent.createdAt) >= PROCESS_STARTED_AT) continue;
      if (!agent.archivedAt && !known.has(agent.id) && !liveHelpers.has(agent.id) && !sidePool.hasLiveAgent(agent.id)) {
        archiveQuietlyFireAndForget(paseo, agent.id);
      }
    }
  }
  const busy = store.listBusyChatIds();
  for (const id of busy) {
    const chat = store.getChatSync(id);
    if (chat && chat.lastActivityAt < PROCESS_STARTED_AT) await reconcile(paseo, id);
  }
}

/** Archives side-chat agents and pooled warm agents/worktrees idle longer than configured TTLs. */
export async function reapIdle(paseo: PaseoApi) {
  sidePool.reapExpired();
  worktreePool.reapExpired();
  const minutes = settings().idleMinutes;
  if (!minutes) return;
  const cutoff = Date.now() - minutes * 60_000;
  const stale = store.listIdleChatsWithTempAgent(cutoff);
  for (const chat of stale) {
    archiveQuietlyFireAndForget(paseo, chat.tempAgentId);
    try {
      const updated = store.patchChat(chat.id, (c) => {
        c.tempAgentId = null;
        c.contextReason ??= "resumed after idle";
      });
      emitSideUpsert(updated, caches.timeline.getCachedTurnCount(chat.parentAgentId));
    } catch {
      // Chat may have been deleted concurrently.
    }
  }
}
