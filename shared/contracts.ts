import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { CONTEXT_REASONS } from "./context";
import { MAX_FILES } from "./files";

// ---------- data ----------

const sideModeSchema = z.enum(["advice", "work"]);
export type SideMode = z.infer<typeof sideModeSchema>;

const workspaceModeSchema = z.enum(["same", "worktree"]);

/** A file kept with a side chat. `file` is its stored name inside that chat's uploads folder. */
const attachmentRefSchema = z.object({
  name: z.string(),
  file: z.string(),
  kind: z.enum(["image", "file"]),
  mimeType: z.string(),
});
export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

const sideMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  at: z.number(),
  error: z.string().optional(),
  /** The hidden agent that wrote an assistant reply, so its own timeline can be opened. */
  agentId: z.string().optional(),
  attachments: z.array(attachmentRefSchema).optional(),
});

const sideChatSchema = z.object({
  id: z.string(),
  parentAgentId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  mode: sideModeSchema,
  /** `provider/model`. */
  model: z.string(),
  thinkingOptionId: z.string().nullable(),
  /** Live background agent; null once reaped. The transcript below survives. */
  tempAgentId: z.string().nullable(),
  messages: z.array(sideMessageSchema),
  /** Prompts sent in the running turn, including steers. */
  pending: z.array(z.string()),
  /** Attachments of each pending prompt, index-aligned with `pending`. Absent in older saved chats. */
  pendingFiles: z.array(z.array(attachmentRefSchema)).optional(),
  lastActivityAt: z.number(),
  promotedAgentId: z.string().nullable(),
  /** Every copy of main-session messages given to this chat's side agents. Absent on chats from before it was recorded. */
  contextLog: z
    .array(
      z.object({
        fromTurn: z.number(),
        toTurn: z.number(),
        turnTime: z.number().nullable(),
        takenAt: z.number(),
        reason: z.enum(CONTEXT_REASONS),
        atMessage: z.number(),
      }),
    )
    .optional(),
  /** Why the next side agent will take a fresh copy; set when the current one is retired. */
  contextReason: z.enum(CONTEXT_REASONS).nullable().optional(),
  mergedBackAt: z.number().nullable(),
  createdAt: z.number(),
});
export type SideChat = z.infer<typeof sideChatSchema>;

const edgeKindSchema = z.enum(["fork", "branch", "edit-retry", "handoff", "promoted-side", "link"]);

const edgeSchema = z.object({
  id: z.string(),
  kind: edgeKindSchema,
  parentAgentId: z.string(),
  childAgentId: z.string(),
  /** Turns of history the child received. */
  historyTurns: z.number().nullable(),
  workspaceMode: workspaceModeSchema.nullable(),
  fromModel: z.string().nullable(),
  toModel: z.string().nullable(),
  sourceSideChatId: z.string().nullable(),
  /** The prompt the child was launched with; absent on links and older records. */
  prompt: z.string().nullable().optional(),
  /** The child's isolated copy, when it got one. `local`: a worktree Threads made inside the parent's folder;
   *  `workspace`: a Paseo worktree workspace. */
  worktree: z
    .object({ kind: z.enum(["local", "workspace"]), path: z.string(), repo: z.string(), branch: z.string(), baseCommit: z.string() })
    .nullable()
    .optional(),
  worktreeRemovedAt: z.number().nullable().optional(),
  mergedBackAt: z.number().nullable(),
  createdAt: z.number(),
});
export type Edge = z.infer<typeof edgeSchema>;

const treeNodeSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  status: z.string(),
  model: z.string(),
  archived: z.boolean(),
  missing: z.boolean(),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  workspaceKind: z.string().nullable(),
  cwd: z.string().nullable(),
  sideChatCount: z.number(),
});
export type TreeNode = z.infer<typeof treeNodeSchema>;

const turnSchema = z.object({
  n: z.number(),
  userText: z.string(),
  assistantText: z.string(),
  tools: z.array(z.string()),
  time: z.string().nullable(),
});

const gitInfoSchema = z.object({
  isRepo: z.boolean(),
  branch: z.string().nullable(),
  dirty: z.boolean().nullable(),
});

const manifestSchema = z.object({
  moves: z.array(z.string()),
  staysBehind: z.array(z.string()),
  warnings: z.array(z.string()),
});

const turnRangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }),
  z.object({ kind: z.literal("last"), count: z.number().int().positive() }),
  z.object({ kind: z.literal("custom"), turns: z.array(z.number().int().positive()) }),
]);

const launchTarget = {
  model: z.string().min(1),
  thinkingOptionId: z.string().nullable(),
  workspaceMode: workspaceModeSchema,
  /** Allow `same` while the source agent runs. */
  allowWhileRunning: z.boolean().default(false),
  /** For `worktree`: an absolute path to a git repository to branch from instead of the agent's own folder. */
  repoPath: z.string().optional(),
};

const launched = z.object({ agentId: z.string(), workspaceId: z.string() });
const ok = z.object({ ok: z.literal(true) });

// ---------- side chats ----------

/** An attachment as base64; validated and sorted on the daemon (see shared/files.ts). */
const sideFileSchema = z.object({
  name: z.string().max(500),
  mimeType: z.string().max(200),
  data: z.string(),
});

export const sideList = defineRpc({
  name: "side.list",
  input: z.object({ parentAgentId: z.string() }),
  /** `currentTurn`: the parent's latest turn number, for grouping; null when it could not be read. */
  output: z.object({ chats: z.array(sideChatSchema), currentTurn: z.number().nullable() }),
});

export const sideCreate = defineRpc({
  name: "side.create",
  input: z.object({
    clientChatId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    parentAgentId: z.string(),
    mode: sideModeSchema,
    question: z.string().optional(),
    files: z.array(sideFileSchema).max(MAX_FILES).optional(),
    model: z.string().optional(),
    thinkingOptionId: z.string().nullable().optional(),
  }),
  output: z.object({ chat: sideChatSchema }),
});

/** Pre-warms a standby side-chat agent and parent timeline cache in the background. */
export const sideWarm = defineRpc({
  name: "side.warm",
  input: z.object({
    parentAgentId: z.string(),
    mode: sideModeSchema,
    model: z.string().optional(),
    thinkingOptionId: z.string().nullable().optional(),
  }),
  output: ok,
});

export const sideSend = defineRpc({
  name: "side.send",
  input: z.object({ id: z.string(), text: z.string(), files: z.array(sideFileSchema).max(MAX_FILES).default([]) }),
  output: z.object({ chat: sideChatSchema }),
});

/** Contents of a file kept with a side chat, for showing it in the transcript. */
export const sideFile = defineRpc({
  name: "side.file",
  input: z.object({ chatId: z.string(), file: z.string() }),
  output: z.object({ mimeType: z.string(), data: z.string() }),
});

/** Replaces a sent user message and everything after it, then asks again. */
export const sideEdit = defineRpc({
  name: "side.edit",
  input: z.object({ id: z.string(), index: z.number().int().nonnegative(), text: z.string() }),
  output: z.object({ chat: sideChatSchema }),
});

/** Retires the side agent so the next message takes the main session's latest context. */
export const sideRefresh = defineRpc({ name: "side.refresh", input: z.object({ id: z.string() }), output: ok });

export const sideStop = defineRpc({ name: "side.stop", input: z.object({ id: z.string() }), output: ok });

export const sideUpdate = defineRpc({
  name: "side.update",
  input: z.object({
    id: z.string(),
    title: z.string().min(1).optional(),
    mode: sideModeSchema.optional(),
    model: z.string().optional(),
    thinkingOptionId: z.string().nullable().optional(),
  }),
  output: z.object({ chat: sideChatSchema }),
});

export const sideDelete = defineRpc({ name: "side.delete", input: z.object({ id: z.string() }), output: ok });

export const sidePromote = defineRpc({
  name: "side.promote",
  input: z.object({ id: z.string(), prompt: z.string(), ...launchTarget }),
  output: launched,
});

// ---------- lineage ----------

export const lineageTree = defineRpc({
  name: "lineage.tree",
  input: z.object({ agentId: z.string() }),
  output: z.object({ rootAgentId: z.string(), nodes: z.array(treeNodeSchema), edges: z.array(edgeSchema) }),
});

export const lineageLink = defineRpc({
  name: "lineage.link",
  input: z.object({ parentAgentId: z.string(), childAgentId: z.string() }),
  output: ok,
});

export const lineageUnlink = defineRpc({ name: "lineage.unlink", input: z.object({ edgeId: z.string() }), output: ok });

/** Archives a workspace or an agent from the Threads sidebar view, like the default sidebar's archive button. */
export const sidebarArchive = defineRpc({
  name: "sidebar.archive",
  input: z.object({ kind: z.enum(["workspace", "agent"]), id: z.string().min(1) }),
  output: ok,
});

/** Renames a workspace from the Threads sidebar view (null resets to its default name). */
export const sidebarWorkspaceRename = defineRpc({
  name: "sidebar.workspace.rename",
  input: z.object({ id: z.string().min(1), title: z.string().nullable() }),
  output: ok,
});

/** Pins or unpins a workspace from the Threads sidebar view. */
export const sidebarWorkspacePin = defineRpc({
  name: "sidebar.workspace.pin",
  input: z.object({ id: z.string().min(1), pinned: z.boolean() }),
  output: ok,
});

/** What deleting a fork's isolated copy would lose. */
export const worktreeStatus = defineRpc({
  name: "worktree.status",
  input: z.object({ edgeId: z.string() }),
  output: z.object({ exists: z.boolean(), changedFiles: z.number(), unmergedCommits: z.number(), path: z.string() }),
});

/** Archives the fork and deletes its isolated copy. Refuses to drop unsaved work unless `force`. */
export const worktreeDelete = defineRpc({
  name: "worktree.delete",
  input: z.object({ edgeId: z.string(), force: z.boolean().default(false) }),
  output: ok,
});

// ---------- turns, branches, handoff ----------

export const turnsList = defineRpc({
  name: "turns.list",
  input: z.object({ agentId: z.string() }),
  output: z.object({ turns: z.array(turnSchema), running: z.boolean(), model: z.string(), git: gitInfoSchema }),
});

/** Whether an agent's folder is a git repository, which a new worktree needs. */
export const agentGit = defineRpc({
  name: "agent.git",
  input: z.object({ agentId: z.string() }),
  /** `cwd`: the agent's folder. `nearbyRepos`: git repositories found inside it, when it is not one itself. */
  output: gitInfoSchema.extend({
    cwd: z.string(),
    nearbyRepos: z.array(z.object({ path: z.string(), branch: z.string().nullable() })),
  }),
});

export const branchCreate = defineRpc({
  name: "branch.create",
  input: z.object({
    sourceAgentId: z.string(),
    kind: z.enum(["fork", "branch", "edit-retry"]),
    /** History carried: turns 1..historyTurns. */
    historyTurns: z.number().int().nonnegative(),
    /** Carry an AI-distilled brief of that history instead of the full transcript. */
    distillHistory: z.boolean().default(false),
    prompt: z.string().min(1),
    ...launchTarget,
  }),
  output: launched,
});

export const handoffPreview = defineRpc({
  name: "handoff.preview",
  input: z.object({
    sourceAgentId: z.string(),
    range: turnRangeSchema,
    model: z.string(),
    workspaceMode: workspaceModeSchema,
    repoPath: z.string().optional(),
    nextInstruction: z.string(),
  }),
  output: z.object({ packet: z.string(), manifest: manifestSchema, running: z.boolean(), includedTurns: z.number() }),
});

export const handoffLaunch = defineRpc({
  name: "handoff.launch",
  input: z.object({
    sourceAgentId: z.string(),
    packet: z.string().min(1),
    nextInstruction: z.string(),
    includedTurns: z.number().int().nonnegative(),
    ...launchTarget,
  }),
  output: launched,
});

// ---------- distill and merge-back ----------

export const distill = defineRpc({
  name: "distill",
  input: z.object({
    /** Agent whose workspace hosts the helper and whose model is the fallback. */
    workspaceAgentId: z.string(),
    purpose: z.enum(["merge-back", "handoff", "history"]),
    text: z.string().min(1),
  }),
  output: z.object({ text: z.string(), model: z.string() }),
});

const mergeSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("side"), id: z.string() }),
  z.object({ kind: z.literal("edge"), id: z.string() }),
]);
export type MergeSource = z.infer<typeof mergeSourceSchema>;

export const mergePrepare = defineRpc({
  name: "merge.prepare",
  input: z.object({ source: mergeSourceSchema }),
  output: z.object({ parentAgentId: z.string(), text: z.string() }),
});

export const mergeSend = defineRpc({
  name: "merge.send",
  input: z.object({
    source: mergeSourceSchema,
    text: z.string().min(1),
    /** `queue` waits for the parent's running turn; `steer` joins it. */
    behavior: z.enum(["queue", "steer"]),
  }),
  output: z.object({ queued: z.boolean() }),
});

/** Marks a source merged after the user inserted or copied the text. */
export const mergeMark = defineRpc({ name: "merge.mark", input: z.object({ source: mergeSourceSchema }), output: ok });

/** Pre-warms a speculative detached local worktree for the chosen repository. */
export const worktreeWarm = defineRpc({
  name: "worktree.warm",
  input: z.object({ sourceAgentId: z.string(), repoPath: z.string().optional() }),
  output: ok,
});

/** Latency and pool telemetry for experimental benchmarking. */
export const perfStats = defineRpc({
  name: "perf.stats",
  input: z.object({ reset: z.boolean().optional() }),
  output: z.object({
    spans: z.record(
      z.string(),
      z.object({
        count: z.number(),
        p50Ms: z.number(),
        p95Ms: z.number(),
        maxMs: z.number(),
        lastMs: z.number(),
      }),
    ),
    pool: z.object({
      sideHits: z.number(),
      sideMisses: z.number(),
      sideReady: z.number(),
      worktreeHits: z.number(),
      worktreeMisses: z.number(),
      worktreeReady: z.number(),
      timelineHits: z.number(),
      timelineMisses: z.number(),
    }),
  }),
});

// ---------- live updates ----------

export const threadsEvents = defineSubscription({
  name: "threads.events",
  input: z.object({ agentId: z.string().optional() }),
  event: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("side.upsert"),
      parentAgentId: z.string(),
      chat: sideChatSchema,
      currentTurn: z.number().nullable().optional(),
    }),
    z.object({
      type: z.literal("side.delete"),
      parentAgentId: z.string(),
      chatId: z.string(),
    }),
    z.object({
      type: z.literal("turns.updated"),
      agentId: z.string(),
      turnCount: z.number().int().nonnegative(),
    }),
    z.object({
      type: z.literal("lineage.changed"),
      agentIds: z.array(z.string()),
    }),
    z.object({ type: z.literal("changed"), agentIds: z.array(z.string()) }),
  ]),
});
export type ThreadsEvent = z.infer<typeof threadsEvents.event>;

// ---------- settings ----------

export const threadsSettings = defineSettings({
  id: "threads",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Parent messages given to a new side chat as context. */
    contextMessages: z.number().int().min(0).max(100).default(8),
    /** Archive an idle side-chat agent after this many minutes; 0 keeps it. */
    idleMinutes: z.number().int().min(0).max(1440).default(15),
    /** `provider/model` new side chats start on; empty uses the main chat's model. */
    sideModel: z.string().default(""),
    sideThinkingOptionId: z.string().default(""),
    /** Create side-chat agents as children of the parent, so archiving the parent archives them. */
    attachToParent: z.boolean().default(true),
    /** `provider/model` for AI Distill; empty uses the source agent's model. */
    distillModel: z.string().default(""),
    distillThinkingOptionId: z.string().default(""),
    /** Hide Paseo's own "Fork chat from here" button on desktop and web, so only Threads forks remain. */
    hideNativeFork: z.boolean().default(false),
    /** Let side-chat agents keep instructions other plugins add (e.g. interactive cards). Off: Threads' own only. */
    sideInteractiveCards: z.boolean().default(false),
  }),
});

/** Pushes display preferences to every connected app; the current value arrives first. */
export const threadsDisplay = defineSubscription({
  name: "threads.display",
  input: z.object({}),
  event: z.object({ hideNativeFork: z.boolean() }),
});
export type ThreadsSettings = z.infer<typeof threadsSettings.schema>;

/** Threads sidebar view state, kept on this device: collapsed projects, opened fork trees (closed by default), the merged filter. */
export const sidebarPrefs = defineSettings({
  id: "sidebar",
  scope: "device",
  version: 1,
  schema: z.object({
    collapsed: z.array(z.string()).default([]),
    expanded: z.array(z.string()).default([]),
    /** Show merged forks too; by default only unmerged ones are listed. */
    showMerged: z.boolean().default(false),
  }),
});
