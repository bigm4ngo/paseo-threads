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
  perfStats,
  sideCreate,
  sideDelete,
  sideEdit,
  sideFile,
  sideList,
  sidePromote,
  sideRefresh,
  sideSend,
  sideStop,
  sideUpdate,
  sideWarm,
  threadsDisplay,
  threadsEvents,
  threadsSettings,
  turnsList,
  worktreeDelete,
  sidebarArchive,
  sidebarWorkspacePin,
  sidebarWorkspaceRename,
  worktreeStatus,
  worktreeWarm,
} from "./shared/contracts.ts";
import { perf } from "./shared/perf.ts";
import {
  bindLineageSync,
  caches,
  emitTurnsUpdated,
  errorText,
  fetchTurns,
  gitInfo,
  loadAgent,
  nearbyRepos,
  onEvent,
  setSettings,
  settings as currentSettings,
  sidePool,
  store,
  worktreePool,
  type PaseoApi,
} from "./server/core.ts";
import { OWN_PROMPT_KEY } from "./shared/cards.ts";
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
} from "./server/lineage.ts";
import {
  createChat,
  deleteChat,
  editMessage,
  promoteChat,
  readChatFile,
  reapIdle,
  reapOrphans,
  recordTurn,
  refreshContext,
  sendChat,
  stopChat,
  updateChat,
  warmSideChat,
} from "./server/side.ts";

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

  // The server context has no Paseo client of its own; borrow the first handler's for caches & timers.
  let timer: ReturnType<typeof setInterval> | null = null;
  let boundPaseo: PaseoApi | null = null;
  const bind = (paseo: PaseoApi) => {
    boundPaseo = paseo;
    caches.bind(paseo);
    bindLineageSync(paseo);
    if (timer) return;
    timer = setInterval(() => void reapIdle(paseo).catch((e) => console.error("[paseo-threads] idle reap:", errorText(e))), 60_000);
    void reapOrphans(paseo).catch((e) => console.error("[paseo-threads] orphan reap:", errorText(e)));
  };

  server.handle(sideList, async ({ parentAgentId }, { paseo }) =>
    perf.measure("rpc.sideList", async () => {
      bind(paseo);
      const chats = store.listChatsByParent(parentAgentId);
      const cachedTurn = caches.timeline.getCachedTurnCount(parentAgentId);
      const currentTurn = cachedTurn !== null ? cachedTurn : await fetchTurns(paseo, parentAgentId).then((t) => t.length).catch(() => null);
      return { chats, currentTurn };
    }),
  );
  server.handle(sideCreate, async (input, { paseo }) =>
    perf.measure("rpc.sideCreate", async () => {
      bind(paseo);
      return { chat: await createChat(paseo, input) };
    }),
  );
  server.handle(sideWarm, async (input, { paseo }) => {
    bind(paseo);
    await perf.measure("rpc.sideWarm", () => warmSideChat(paseo, input));
    return { ok: true as const };
  });
  server.handle(sideSend, async ({ id, text, files }, { paseo }) =>
    perf.measure("rpc.sideSend", async () => {
      bind(paseo);
      return { chat: await sendChat(paseo, id, text, files) };
    }),
  );
  server.handle(sideEdit, async ({ id, index, text }, { paseo }) =>
    perf.measure("rpc.sideEdit", async () => ({ chat: await editMessage(paseo, id, index, text) })),
  );
  server.handle(sideFile, ({ chatId, file }) => readChatFile(chatId, file));
  server.handle(sideRefresh, async ({ id }, { paseo }) => {
    bind(paseo);
    await refreshContext(paseo, id);
    return { ok: true as const };
  });
  server.handle(sideStop, async ({ id }, { paseo }) => {
    await stopChat(paseo, id);
    return { ok: true as const };
  });
  server.handle(sideUpdate, async (input, { paseo }) => {
    bind(paseo);
    return { chat: await updateChat(paseo, input) };
  });
  server.handle(sideDelete, async ({ id }, { paseo }) => {
    await deleteChat(paseo, id);
    return { ok: true as const };
  });
  server.handle(sidePromote, (input, { paseo }) => perf.measure("rpc.sidePromote", () => (bind(paseo), promoteChat(paseo, input))));

  server.handle(lineageTree, ({ agentId }, { paseo }) =>
    perf.measure("rpc.lineageTree", () => {
      bind(paseo);
      return tree(paseo, agentId);
    }),
  );
  server.handle(lineageLink, async ({ parentAgentId, childAgentId }, { paseo }) => {
    await link(paseo, parentAgentId, childAgentId);
    return { ok: true as const };
  });
  server.handle(lineageUnlink, async ({ edgeId }) => {
    await unlink(edgeId);
    return { ok: true as const };
  });

  server.handle(agentGit, async ({ agentId }, { paseo }) =>
    perf.measure("rpc.agentGit", async () => {
      bind(paseo);
      const { cwd } = await loadAgent(paseo, agentId);
      const git = await gitInfo(cwd, { checkDirty: false });
      return { ...git, cwd, nearbyRepos: git.isRepo ? [] : await nearbyRepos(cwd) };
    }),
  );
  server.handle(worktreeWarm, async ({ sourceAgentId, repoPath }, { paseo }) => {
    bind(paseo);
    const source = await loadAgent(paseo, sourceAgentId);
    const repo = repoPath?.trim() || source.cwd;
    if (repo) worktreePool.warm(source.cwd, repo);
    return { ok: true as const };
  });
  server.handle(worktreeStatus, ({ edgeId }) => readWorktreeStatus(edgeId));
  server.handle(sidebarArchive, async ({ kind, id }, { paseo }) => {
    if (kind === "workspace") await paseo.workspaces.archive(id);
    else await paseo.agents.ref(id).archive();
    return { ok: true as const };
  });
  server.handle(sidebarWorkspaceRename, async ({ id, title }, { paseo }) => {
    await paseo.workspaces.ref(id).setTitle(title);
    return { ok: true as const };
  });
  server.handle(sidebarWorkspacePin, async ({ id, pinned }, { paseo }) => {
    await paseo.workspaces.ref(id).setPinned(pinned);
    return { ok: true as const };
  });
  server.handle(worktreeDelete, async ({ edgeId, force }, { paseo }) => {
    await deleteWorktree(paseo, edgeId, force);
    return { ok: true as const };
  });
  server.handle(turnsList, ({ agentId }, { paseo }) => perf.measure("rpc.turnsList", () => (bind(paseo), listTurns(paseo, agentId))));
  server.handle(branchCreate, (input, { paseo }) => perf.measure("rpc.branchCreate", () => (bind(paseo), createBranch(paseo, input))));
  server.handle(handoffPreview, (input, { paseo }) => perf.measure("rpc.handoffPreview", () => previewHandoff(paseo, input)));
  server.handle(handoffLaunch, (input, { paseo }) => perf.measure("rpc.handoffLaunch", () => (bind(paseo), launchHandoff(paseo, input))));

  server.handle(distill, (input, { paseo }) => perf.measure("rpc.distill", () => runDistill(paseo, input)));
  server.handle(mergePrepare, ({ source }, { paseo }) => prepareMerge(paseo, source));
  server.handle(mergeSend, (input, { paseo }) => sendMerge(paseo, input));
  server.handle(mergeMark, async ({ source }) => {
    await mark(source);
    return { ok: true as const };
  });

  server.handle(perfStats, ({ reset }) => {
    const snap = perf.snapshot();
    if (reset) perf.reset();
    return snap;
  });

  server.handle(threadsEvents, (input, { push, signal }) => {
    const filterAgentId = input.agentId;
    const unwatch = filterAgentId ? caches.watchParent(filterAgentId) : null;
    if (filterAgentId && boundPaseo) {
      caches.timeline.warm(boundPaseo, filterAgentId);
    }
    const off = onEvent((event) => {
      if (filterAgentId) {
        if (event.type === "side.upsert" || event.type === "side.delete") {
          if (event.parentAgentId !== filterAgentId) return;
        } else if (event.type === "turns.updated") {
          if (event.agentId !== filterAgentId) return;
        }
      }
      void push(event).catch(() => undefined);
    });
    signal.addEventListener(
      "abort",
      () => {
        off();
        unwatch?.();
      },
      { once: true },
    );
  });

  // Hidden side-chat and distill agents run with Threads' own system prompt only, unless the user allows
  // instructions other plugins add (such as interactive cards the side-chat panel cannot draw).
  // Paseo runs plugins' create hooks in plugin-ID order, so plugins sorted after this one still apply.
  const removeCreateBefore = server.addHook("agent.create.before", async ({ request }) => {
    const own = request.metadata?.[OWN_PROMPT_KEY];
    if (typeof own !== "string") return;
    // Side-chat agents carry their prompt; the distill helper carries "" and never takes extra instructions.
    if (own && currentSettings().sideInteractiveCards) return;
    return { ...request, config: { ...request.config, systemPrompt: own || undefined } };
  });

  const removeTurnAfter = server.addHook("agent.turn.after", async (event, context) => {
    bind(context.paseo);
    if (event.agent.background) {
      await recordTurn(context.paseo, event.agent.id, event.turnId, event.outcome);
      return;
    }
    const count = await caches.timeline
      .onTurnAfter(context.paseo, event.agent.id, event.turnId, caches.isWatched(event.agent.id))
      .catch(() => null);
    if (count !== null) emitTurnsUpdated(event.agent.id, count);
  });

  const removeAgentArchive = server.addHook("agent.archive.after", async (event) => {
    caches.removeAgent(event.agent.id);
    caches.timeline.invalidate(event.agent.id);
  });

  const removeAgentClose = server.addHook("agent.close.after", async (event) => {
    caches.removeAgent(event.agent.id);
  });

  const removeWorkspaceArchive = server.addHook("workspace.archive.after", async (event) => {
    caches.removeWorkspace(event.workspace.id);
  });

  return async () => {
    stopSettings();
    removeCreateBefore();
    removeTurnAfter();
    removeAgentArchive();
    removeAgentClose();
    removeWorkspaceArchive();
    if (timer) clearInterval(timer);
    caches.dispose();
    // Awaited so a reload cannot stop the process before standby agents and warm worktrees are removed.
    await Promise.allSettled([sidePool.disposeAll(), worktreePool.disposeAll()]);
    store.close();
  };
}
