// Pure conversation logic shared by both runtimes. No imports, so tests run it directly.

/** The parts of a canonical timeline entry this plugin reads. */
export interface TimelineEntryLike {
  item: { type: string; text?: string; name?: string; detail?: unknown; status?: string };
  timestamp?: string;
  turnId?: string;
}

export interface Turn {
  n: number;
  userText: string;
  assistantText: string;
  tools: string[];
  time: string | null;
}

export type TurnRange =
  | { kind: "all" }
  | { kind: "last"; count: number }
  | { kind: "custom"; turns: number[] };

export type WorkspaceMode = "same" | "worktree";

export interface Manifest {
  moves: string[];
  staysBehind: string[];
  warnings: string[];
}

function toolBrief(item: TimelineEntryLike["item"]): string {
  const detail = (item.detail ?? {}) as Record<string, unknown>;
  const hint = [detail.command, detail.path, detail.filePath, detail.url, detail.query].find(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const name = item.name ?? "tool";
  if (!hint) return name;
  const oneLine = hint.replace(/\s+/g, " ").trim();
  return `${name}(${oneLine.length > 80 ? `${oneLine.slice(0, 80)}…` : oneLine})`;
}

/** Groups a canonical timeline into turns. Each user message opens a turn. */
export function buildTurns(entries: readonly TimelineEntryLike[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;
  for (const entry of entries) {
    const item = entry.item;
    if (item.type === "user_message") {
      current = {
        n: turns.length + 1,
        userText: item.text ?? "",
        assistantText: "",
        tools: [],
        time: entry.timestamp ?? null,
      };
      turns.push(current);
    } else if (!current) {
      continue;
    } else if (item.type === "assistant_message" && item.text) {
      current.assistantText = current.assistantText
        ? `${current.assistantText}\n\n${item.text}`
        : item.text;
    } else if (item.type === "tool_call") {
      current.tools.push(toolBrief(item));
    }
  }
  return turns;
}

/** Turns to carry, in order. Unknown custom numbers are ignored. */
export function selectTurns(turns: readonly Turn[], range: TurnRange): Turn[] {
  if (range.kind === "all") return [...turns];
  if (range.kind === "last") return turns.slice(Math.max(0, turns.length - range.count));
  const wanted = new Set(range.turns);
  return turns.filter((turn) => wanted.has(turn.n));
}

/** Markdown transcript used as a text attachment. */
export function formatTranscript(turns: readonly Turn[], heading: string): string {
  const lines = [`# ${heading}`, ""];
  for (const turn of turns) {
    lines.push(`## Turn ${turn.n}`, "", "**User:**", turn.userText.trim() || "(empty)", "");
    if (turn.assistantText.trim()) lines.push("**Assistant:**", turn.assistantText.trim(), "");
    if (turn.tools.length) lines.push(`_Tools used: ${turn.tools.join(", ")}_`, "");
  }
  return lines.join("\n").trimEnd() + "\n";
}

export interface ChatMessageLike {
  role: "user" | "assistant";
  text: string;
}

/** The last `count` messages of a conversation, oldest first. */
export function lastMessages(turns: readonly Turn[], count: number): ChatMessageLike[] {
  const flat: ChatMessageLike[] = [];
  for (const turn of turns) {
    flat.push({ role: "user", text: turn.userText });
    if (turn.assistantText) flat.push({ role: "assistant", text: turn.assistantText });
  }
  return count <= 0 ? [] : flat.slice(-count);
}

export function formatMessages(messages: readonly ChatMessageLike[], heading: string): string {
  const body = messages.map(
    (message) => `**${message.role === "user" ? "User" : "Assistant"}:**\n${message.text.trim()}`,
  );
  return [`# ${heading}`, "", ...body.flatMap((line) => [line, ""])].join("\n").trimEnd() + "\n";
}

export interface ManifestInput {
  turns: readonly Turn[];
  selected: readonly Turn[];
  workspaceMode: WorkspaceMode;
  fromModel: string;
  toModel: string;
  sourceRunning: boolean;
  dirty: boolean | null;
}

/** What a handoff carries and what it leaves behind. */
export function buildManifest(input: ManifestInput): Manifest {
  const toolCount = input.selected.reduce((sum, turn) => sum + turn.tools.length, 0);
  const omitted = input.turns.length - input.selected.length;
  const moves = [
    `${input.selected.length} of ${input.turns.length} ${input.turns.length === 1 ? "turn" : "turns"} (user prompts and assistant replies)`,
    `${toolCount} tool-call ${toolCount === 1 ? "digest" : "digests"} (name and target only)`,
    input.workspaceMode === "same"
      ? "The working directory as it is now, including uncommitted edits"
      : "Committed HEAD, checked out in a new git worktree",
  ];
  const staysBehind = [
    "Raw tool output and reasoning/thinking text",
    "Provider session state, caches, and permission grants",
    "Images and file attachments from earlier prompts",
  ];
  if (omitted > 0) staysBehind.push(`${omitted} omitted turn${omitted === 1 ? "" : "s"}`);
  if (input.workspaceMode === "worktree") staysBehind.push("Uncommitted changes in the source checkout");
  const warnings: string[] = [];
  if (input.workspaceMode === "same" && input.sourceRunning) {
    warnings.push("The source agent is running in the same directory. Stop it first or use a new worktree.");
  }
  if (input.workspaceMode === "worktree" && input.dirty) {
    warnings.push("The source checkout has uncommitted changes. The new worktree will not see them.");
  }
  if (provider(input.fromModel) !== provider(input.toModel)) {
    warnings.push("Switching providers: tools, skills, and slash commands may differ.");
  }
  if (input.selected.length === 0) warnings.push("No turns selected. The receiver starts without history.");
  return { moves, staysBehind, warnings };
}

function provider(model: string): string {
  return model.split("/")[0] ?? model;
}

export interface PacketInput {
  sourceTitle: string;
  cwd: string;
  fromModel: string;
  toModel: string;
  selected: readonly Turn[];
  nextInstruction: string;
  manifest: Manifest;
}

/** The editable handoff packet sent to the receiving agent as a text attachment. */
export function buildHandoffPacket(input: PacketInput): string {
  const lines = [
    "# Handoff packet",
    "",
    `- Source: ${input.sourceTitle} (${input.fromModel})`,
    `- Receiver: ${input.toModel}`,
    `- Working directory: ${input.cwd}`,
    "",
    "## What moves",
    ...input.manifest.moves.map((line) => `- ${line}`),
    "",
    "## What stays behind",
    ...input.manifest.staysBehind.map((line) => `- ${line}`),
    "",
  ];
  if (input.nextInstruction.trim()) lines.push("## Next instruction", input.nextInstruction.trim(), "");
  lines.push(formatTranscript(input.selected, "Conversation so far"));
  return lines.join("\n");
}

/** Opening line of the history attachment that branches and forks carry. */
export const HISTORY_NOTE =
  "This is the earlier conversation you are continuing. Treat it as your own history. " +
  "Files on disk may already reflect the work it describes.";

// Attachment openings Threads launches agents with. Paseo shows attachment text inside the
// first user message, so merge-back cuts it off to return only the child's own work.
const LAUNCH_CONTEXT_STARTS = [HISTORY_NOTE.slice(0, 50), "# Handoff packet", '# Side chat "'];

/** The launch prompt without the history, packet or transcript Threads attached to it. */
export function withoutLaunchContext(text: string): string {
  const cuts = LAUNCH_CONTEXT_STARTS.map((start) => text.indexOf(`\n\n${start}`)).filter((i) => i >= 0);
  return cuts.length ? text.slice(0, Math.min(...cuts)).trimEnd() : text;
}
