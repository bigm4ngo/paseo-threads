import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  agentGit,
  branchCreate,
  distill,
  handoffLaunch,
  handoffPreview,
  lineageLink,
  lineageTree,
  lineageUnlink,
  mergeMark,
  mergePrepare,
  mergeSend,
  sideCreate,
  sideDelete,
  sideEdit,
  sideList,
  sideRefresh,
  sidePromote,
  sideFile,
  sideSend,
  sideStop,
  sideUpdate,
  threadsDisplay,
  threadsEvents,
  threadsSettings,
  turnsList,
  worktreeDelete,
  worktreeStatus,
} from "./shared/contracts";
import { errorText, fetchTurns, gitInfo, loadAgent, nearbyRepos, onChange, setSettings, store, type PaseoApi } from "./server/core";
import {
  createBranch,
  deleteWorktree,
  launchHandoff,
  link,
  listTurns,
  mark,
  prepareMerge,
  previewHandoff,
  runDistill,
  sendMerge,
  tree,
  unlink,
  worktreeStatus as readWorktreeStatus,
} from "./server/lineage";
import {
  createChat,
  deleteChat,
  editMessage,
  promoteChat,
  readChatFile,
  refreshContext,
  reapIdle,
  reapOrphans,
  recordTurn,
  sendChat,
  stopChat,
  updateChat,
} from "./server/side";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(threadsSettings);
  const displayListeners = new Set<(hideNativeFork: boolean) => void>();
  const apply = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (state.status !== "ready") return;
    setSettings(state.values);
    for (const listener of displayListeners) listener(state.values.hideNativeFork);
  };
  void settings.read().then(apply, () => undefined);
  const stopSettings = settings.subscribe(apply);

  // Synchronous on purpose: a handler whose promise resolves closes the subscription.
  server.handle(threadsDisplay, (_input, { push, signal }) => {
    const send = (hideNativeFork: boolean) => void push({ hideNativeFork }).catch(() => undefined);
    displayListeners.add(send);
    signal.addEventListener("abort", () => displayListeners.delete(send), { once: true });
    void settings.read().then((s) => send(s.status === "ready" && s.values.hideNativeFork), () => undefined);
  });

  // The server context has no Paseo client of its own; borrow the first handler's for timers.
  let timer: ReturnType<typeof setInterval> | null = null;
  const bind = (paseo: PaseoApi) => {
    if (timer) return;
    timer = setInterval(() => void reapIdle(paseo).catch((e) => console.error("[paseo-threads] idle reap:", errorText(e))), 60_000);
    void reapOrphans(paseo).catch((e) => console.error("[paseo-threads] orphan reap:", errorText(e)));
  };

  server.handle(sideList, async ({ parentAgentId }, { paseo }) => {
    bind(paseo);
    const [chats, turns] = await Promise.all([
      store.read((s) => s.sideChats.filter((c) => c.parentAgentId === parentAgentId)),
      // shortcut: reads the parent's whole timeline on every list to count turns; cache per agent if long sessions get slow.
      fetchTurns(paseo, parentAgentId).catch(() => null),
    ]);
    return { chats: chats.sort((a, b) => b.lastActivityAt - a.lastActivityAt), currentTurn: turns ? turns.length : null };
  });
  server.handle(sideCreate, async (input, { paseo }) => ({ chat: await createChat(paseo, input) }));
  server.handle(sideSend, async ({ id, text, files }, { paseo }) => ({ chat: await sendChat(paseo, id, text, files) }));
  server.handle(sideEdit, async ({ id, index, text }, { paseo }) => ({ chat: await editMessage(paseo, id, index, text) }));
  server.handle(sideFile, ({ chatId, file }) => readChatFile(chatId, file));
  server.handle(sideRefresh, async ({ id }, { paseo }) => {
    await refreshContext(paseo, id);
    return { ok: true as const };
  });
  server.handle(sideStop, async ({ id }, { paseo }) => {
    await stopChat(paseo, id);
    return { ok: true as const };
  });
  server.handle(sideUpdate, async (input, { paseo }) => ({ chat: await updateChat(paseo, input) }));
  server.handle(sideDelete, async ({ id }, { paseo }) => {
    await deleteChat(paseo, id);
    return { ok: true as const };
  });
  server.handle(sidePromote, (input, { paseo }) => promoteChat(paseo, input));

  server.handle(lineageTree, ({ agentId }, { paseo }) => {
    bind(paseo);
    return tree(paseo, agentId);
  });
  server.handle(lineageLink, async ({ parentAgentId, childAgentId }, { paseo }) => {
    await link(paseo, parentAgentId, childAgentId);
    return { ok: true as const };
  });
  server.handle(lineageUnlink, async ({ edgeId }) => {
    await unlink(edgeId);
    return { ok: true as const };
  });

  server.handle(agentGit, async ({ agentId }, { paseo }) => {
    const { cwd } = await loadAgent(paseo, agentId);
    const git = await gitInfo(cwd);
    return { ...git, cwd, nearbyRepos: git.isRepo ? [] : await nearbyRepos(cwd) };
  });
  server.handle(worktreeStatus, ({ edgeId }) => readWorktreeStatus(edgeId));
  server.handle(worktreeDelete, async ({ edgeId, force }, { paseo }) => {
    await deleteWorktree(paseo, edgeId, force);
    return { ok: true as const };
  });
  server.handle(turnsList, ({ agentId }, { paseo }) => listTurns(paseo, agentId));
  server.handle(branchCreate, (input, { paseo }) => createBranch(paseo, input));
  server.handle(handoffPreview, (input, { paseo }) => previewHandoff(paseo, input));
  server.handle(handoffLaunch, (input, { paseo }) => launchHandoff(paseo, input));

  server.handle(distill, (input, { paseo }) => runDistill(paseo, input));
  server.handle(mergePrepare, ({ source }, { paseo }) => prepareMerge(paseo, source));
  server.handle(mergeSend, (input, { paseo }) => sendMerge(paseo, input));
  server.handle(mergeMark, async ({ source }) => {
    await mark(source);
    return { ok: true as const };
  });

  server.handle(threadsEvents, (_input, { push, signal }) => {
    const off = onChange((agentIds) => void push({ type: "changed", agentIds }).catch(() => undefined));
    signal.addEventListener("abort", off, { once: true });
  });

  const removeHook = server.addHook("agent.turn.after", async (event, context) => {
    if (!event.agent.background) return; // side-chat agents are always background agents
    bind(context.paseo);
    await recordTurn(context.paseo, event.agent.id, event.turnId, event.outcome);
  });

  return () => {
    stopSettings();
    removeHook();
    if (timer) clearInterval(timer);
  };
}
