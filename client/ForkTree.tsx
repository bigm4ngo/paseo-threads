import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { useAgent, useAgents, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { branchCreate, lineageLink, lineageTree, lineageUnlink, worktreeDelete, worktreeStatus, type Edge, type TreeNode } from "../shared/contracts";
import { MergeBack } from "./MergeBack";
import { Badge, Button, Choice, Field, LaunchOptionsEditor, Notice, errorText, modelLabel, useCatalog, useDefaultLaunch, useStyles } from "./ui";

const KIND_LABEL: Record<Edge["kind"], string> = {
  fork: "Fork",
  branch: "Branch",
  "edit-retry": "Edit & Retry",
  handoff: "Handoff",
  "promoted-side": "Promoted side chat",
  link: "Linked",
};

export function ForkTree({ agentId, navigation }: { agentId: string; navigation: PluginAgentPanelProps["navigation"] }) {
  const s = useStyles();
  const getTree = useRpc(lineageTree);
  const tree = useQuery({ queryKey: ["tree", agentId], queryFn: () => getTree({ agentId }) });
  const [merging, setMerging] = useState<string | null>(null);
  const [mode, setMode] = useState<"none" | "fork" | "link">("none");

  const data = tree.data;
  const byId = new Map(data?.nodes.map((n) => [n.agentId, n]) ?? []);
  const childrenOf = (id: string) => data?.edges.filter((e) => e.parentAgentId === id) ?? [];

  const renderNode = (node: TreeNode, edge: Edge | null, depth: number, seen: Set<string>): React.ReactNode => {
    if (seen.has(node.agentId)) return null;
    seen.add(node.agentId);
    return (
      <View key={`${edge?.id ?? "root"}-${node.agentId}`} style={{ gap: 6 }}>
        <NodeRow
          node={node}
          edge={edge}
          depth={depth}
          current={node.agentId === agentId}
          onOpen={() => navigation?.openAgent({ agentId: node.agentId })}
          onMerge={edge ? () => setMerging(merging === edge.id ? null : edge.id) : undefined}
        />
        {edge && merging === edge.id ? <MergeBack source={{ kind: "edge", id: edge.id }} onClose={() => setMerging(null)} /> : null}
        {childrenOf(node.agentId).map((child) => {
          const childNode = byId.get(child.childAgentId);
          return childNode ? renderNode(childNode, child, depth + 1, seen) : null;
        })}
      </View>
    );
  };

  const root = data ? byId.get(data.rootAgentId) : undefined;
  return (
    <View style={{ gap: 10 }}>
      {tree.isLoading ? <Text style={s.muted}>Loading lineage…</Text> : null}
      {tree.error ? <Notice tone="danger" text={errorText(tree.error)} /> : null}
      {root ? renderNode(root, null, 0, new Set()) : null}
      {data && data.edges.length === 0 ? (
        <Text style={s.muted}>
          No branches yet. Fork this agent, branch from a turn, hand off, promote a side chat, or link an existing agent.
        </Text>
      ) : null}
      <View style={s.row}>
        <Button label="Fork this agent" icon="GitFork" onPress={() => setMode(mode === "fork" ? "none" : "fork")} />
        <Button label="Link existing agent" icon="Link" onPress={() => setMode(mode === "link" ? "none" : "link")} />
      </View>
      {mode === "fork" ? (
        <ForkForm agentId={agentId} onDone={(id) => (setMode("none"), navigation?.openAgent({ agentId: id }))} />
      ) : null}
      {mode === "link" ? (
        <LinkPicker agentId={agentId} exclude={new Set(data?.nodes.map((n) => n.agentId) ?? [])} onDone={() => setMode("none")} />
      ) : null}
    </View>
  );
}

function statusColor(s: ReturnType<typeof useStyles>, node: TreeNode) {
  if (node.missing || node.archived) return s.c.foregroundMuted;
  if (node.status === "running") return s.c.accent;
  if (node.status === "error") return s.c.statusDanger;
  return s.c.statusSuccess;
}

function WorkspaceRowDisplay({
  name,
  kind,
  cwd,
  historyTurns,
}: {
  name: string | null;
  kind: string | null;
  cwd: string | null;
  historyTurns?: number | null;
}) {
  const s = useStyles();
  if (!name && !cwd) return null;
  return (
    <View style={s.row}>
      <Icon name={kind === "worktree" ? "GitBranch" : "Folder"} size={12} color={s.c.foregroundMuted} />
      <Text style={[s.muted, { flex: 1 }]} numberOfLines={1}>
        {name ?? ""}
        {kind === "worktree" ? " · worktree" : ""}
        {historyTurns != null ? ` · ${historyTurns} ${historyTurns === 1 ? "turn" : "turns"} carried` : ""}
      </Text>
    </View>
  );
}

function LiveWorkspaceMeta({
  workspaceId,
  fallbackName,
  fallbackKind,
  fallbackCwd,
  historyTurns,
}: {
  workspaceId: string;
  fallbackName: string | null;
  fallbackKind: string | null;
  fallbackCwd: string | null;
  historyTurns?: number | null;
}) {
  const ws = useWorkspace(workspaceId);
  return (
    <WorkspaceRowDisplay
      name={ws?.name ?? fallbackName}
      kind={ws?.kind ?? fallbackKind}
      cwd={ws?.directory ?? fallbackCwd}
      historyTurns={historyTurns}
    />
  );
}

function WorkspaceMeta(props: {
  workspaceId: string | null;
  fallbackName: string | null;
  fallbackKind: string | null;
  fallbackCwd: string | null;
  historyTurns?: number | null;
}) {
  if (props.workspaceId) {
    return (
      <LiveWorkspaceMeta
        workspaceId={props.workspaceId}
        fallbackName={props.fallbackName}
        fallbackKind={props.fallbackKind}
        fallbackCwd={props.fallbackCwd}
        historyTurns={props.historyTurns}
      />
    );
  }
  return (
    <WorkspaceRowDisplay
      name={props.fallbackName}
      kind={props.fallbackKind}
      cwd={props.fallbackCwd}
      historyTurns={props.historyTurns}
    />
  );
}

function NodeRow(props: {
  node: TreeNode;
  edge: Edge | null;
  depth: number;
  current: boolean;
  onOpen: () => void;
  onMerge?: () => void;
}) {
  const s = useStyles();
  const toast = useToast();
  const catalog = useCatalog();
  const unlink = useRpc(lineageUnlink);
  const [confirming, setConfirming] = useState(false);

  // Hydrate live title, status, model, and workspace from client PluginClientStateSource at 0 RPC cost.
  const liveAgent = useAgent(props.node.agentId);
  const node: TreeNode = liveAgent
    ? {
        ...props.node,
        title: liveAgent.title ?? "Untitled agent",
        status: liveAgent.status,
        model: liveAgent.model ? `${liveAgent.provider}/${liveAgent.model}` : liveAgent.provider,
        archived: false,
        missing: false,
        workspaceId: liveAgent.workspaceId ?? props.node.workspaceId,
        cwd: liveAgent.cwd ?? props.node.cwd,
      }
    : props.node;

  const { edge } = props;
  const status = node.missing ? "missing" : node.archived ? "archived" : node.status;
  return (
    <View style={[s.card, { marginLeft: Math.min(props.depth, 6) * (s.compact ? 10 : 16), borderColor: props.current ? s.c.accent : s.c.border }]}>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={`Open ${node.title}, ${status}`}
        disabled={node.missing || props.current}
        onPress={props.onOpen}
        style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: statusColor(s, node) }} />
        <Text style={[s.text, { flex: 1, fontWeight: "600" }]} numberOfLines={2}>
          {node.title}
        </Text>
        {props.current ? <Badge text="Current" tone="accent" /> : null}
      </Pressable>
      <View style={s.row}>
        {edge ? <Badge text={KIND_LABEL[edge.kind]} /> : <Badge text="Root" />}
        <Badge text={status} tone={node.status === "running" ? "accent" : "muted"} />
        {edge?.mergedBackAt ? <Badge text="Merged" tone="success" /> : null}
        {edge?.worktreeRemovedAt ? <Badge text="copy deleted" /> : null}
        {node.sideChatCount ? <Badge text={`${node.sideChatCount} side chat${node.sideChatCount === 1 ? "" : "s"}`} /> : null}
      </View>
      {node.model ? <Text style={s.muted}>{modelLabel(catalog.data, node.model)}</Text> : null}
      <WorkspaceMeta
        workspaceId={node.workspaceId}
        fallbackName={node.workspaceName}
        fallbackKind={node.workspaceKind}
        fallbackCwd={node.cwd}
        historyTurns={edge?.historyTurns}
      />
      {edge?.worktree && !edge.worktreeRemovedAt ? (
        <View style={s.row}>
          <Icon name="GitBranch" size={12} color={s.c.foregroundMuted} />
          <Text style={[s.muted, { flex: 1 }]} numberOfLines={2} selectable>
            Isolated copy: {edge.worktree.path} ({edge.worktree.branch})
          </Text>
        </View>
      ) : null}
      <View style={s.row}>
        {!props.current && !node.missing ? <Button label="Open" icon="ExternalLink" onPress={props.onOpen} /> : null}
        {props.onMerge && !node.missing ? <Button label="Merge back" icon="GitMerge" onPress={props.onMerge} /> : null}
        {edge ? (
          <Button
            label="Unlink"
            tone="ghost"
            icon="Unlink"
            onPress={() => void unlink({ edgeId: edge.id }).catch((e) => toast.error(errorText(e)))}
          />
        ) : null}
        {edge?.worktree && !edge.worktreeRemovedAt && !confirming ? (
          <Button label="Delete isolated copy" tone="danger" icon="Trash2" onPress={() => setConfirming(true)} />
        ) : null}
      </View>
      {edge?.worktree && confirming ? <DeleteCopy edgeId={edge.id} onClose={() => setConfirming(false)} /> : null}
    </View>
  );
}

/** Confirms deleting a fork's isolated copy, warning first about work that would be lost. */
function DeleteCopy({ edgeId, onClose }: { edgeId: string; onClose: () => void }) {
  const s = useStyles();
  const toast = useToast();
  const readStatus = useRpc(worktreeStatus);
  const remove = useRpc(worktreeDelete);
  const status = useQuery({ queryKey: ["worktree-status", edgeId], queryFn: () => readStatus({ edgeId }), staleTime: 0 });
  const unsaved = Boolean(status.data && (status.data.changedFiles || status.data.unmergedCommits));
  const deleting = useMutation({
    mutationFn: () => remove({ edgeId, force: unsaved }),
    onSuccess: () => (toast.show("Isolated copy deleted", { variant: "success" }), onClose()),
  });
  const lost = status.data
    ? [
        status.data.changedFiles ? `${status.data.changedFiles} file${status.data.changedFiles === 1 ? "" : "s"} with uncommitted changes` : "",
        status.data.unmergedCommits
          ? `${status.data.unmergedCommits} commit${status.data.unmergedCommits === 1 ? "" : "s"} not on any other branch`
          : "",
      ].filter(Boolean)
    : [];
  return (
    <View style={[s.card, { borderColor: unsaved ? s.c.statusDanger : s.c.border }]}>
      <Text style={s.text}>
        Delete this fork's isolated copy? The fork agent is archived, and its worktree folder and branch are deleted.
      </Text>
      {status.isLoading ? <Text style={s.muted}>Checking for unsaved work…</Text> : null}
      {status.error ? <Notice tone="danger" text={errorText(status.error)} /> : null}
      {status.data && !status.data.exists ? <Notice tone="info" text="The folder is already gone; only the record is cleaned up." /> : null}
      {lost.length ? (
        <Notice tone="danger" text={`This deletes work that is not saved anywhere else: ${lost.join(" and ")}. Merge it back first if you want to keep it.`} />
      ) : status.data?.exists ? (
        <Text style={s.muted}>No uncommitted changes or unmerged commits.</Text>
      ) : null}
      <View style={s.row}>
        <Button
          label={unsaved ? "Delete anyway" : "Delete"}
          tone="danger"
          icon="Trash2"
          busy={deleting.isPending}
          disabled={!status.data}
          onPress={() => deleting.mutate()}
        />
        <Button label="Cancel" onPress={onClose} />
      </View>
      {deleting.error ? <Notice tone="danger" text={errorText(deleting.error)} /> : null}
    </View>
  );
}

function ForkForm({ agentId, onDone }: { agentId: string; onDone: (agentId: string) => void }) {
  const s = useStyles();
  const create = useRpc(branchCreate);
  const defaults = useDefaultLaunch(agentId);
  const [options, setOptions] = useState(defaults);
  const [prompt, setPrompt] = useState("");
  const [history, setHistory] = useState<"full" | "distill" | "none">("full");
  const forking = useMutation({
    mutationFn: () =>
      create({
        sourceAgentId: agentId,
        kind: "fork",
        historyTurns: history === "none" ? 0 : 100_000,
        distillHistory: history === "distill",
        prompt: prompt.trim() || FORK_PROMPT,
        ...options,
        model: options.model || defaults.model,
      }),
    onSuccess: (r) => onDone(r.agentId),
  });
  return (
    <View style={s.card}>
      <Text style={s.title}>Fork this agent</Text>
      <Choice
        label="History"
        value={history}
        options={[
          { value: "full", label: "Full history" },
          { value: "distill", label: "AI distilled" },
          { value: "none", label: "No history" },
        ]}
        onChange={setHistory}
      />
      <Text style={s.muted}>
        {history === "full"
          ? "The fork gets the whole conversation as an attachment."
          : history === "distill"
            ? "A hidden helper (the AI Distill model in settings) condenses the conversation into a brief first. Takes a little longer; the fork gets the brief instead of the transcript."
            : "The fork starts fresh in the same project, with no earlier conversation."}
      </Text>
      <Field
        multiline
        label="Opening prompt"
        value={prompt}
        onChangeText={setPrompt}
        placeholder={history === "none" ? "What should the fresh agent do?" : FORK_PROMPT}
      />
      <LaunchOptionsEditor sourceAgentId={agentId} value={{ ...options, model: options.model || defaults.model }} onChange={setOptions} />
      <Button
        label={forking.isPending && history === "distill" ? "Distilling and forking" : "Fork"}
        tone="primary"
        icon="GitFork"
        busy={forking.isPending}
        disabled={history === "none" && !prompt.trim()}
        onPress={() => forking.mutate()}
      />
      {forking.error ? <Notice tone="danger" text={errorText(forking.error)} /> : null}
    </View>
  );
}

export const FORK_PROMPT = "Read the attached conversation history, then briefly confirm where things stand and wait for my next instruction.";

function LinkPicker({ agentId, exclude, onDone }: { agentId: string; exclude: Set<string>; onDone: () => void }) {
  const s = useStyles();
  const linkAgents = useRpc(lineageLink);
  const refs = useAgents({ where: (a) => !a.background && !exclude.has(a.id), orderBy: ["lastActivityAt", "desc"] });
  const linking = useMutation({ mutationFn: (childAgentId: string) => linkAgents({ parentAgentId: agentId, childAgentId }), onSuccess: onDone });
  return (
    <View style={s.card}>
      <Text style={s.title}>Link an existing agent as a child of this one</Text>
      {refs.length === 0 ? <Text style={s.muted}>No other agents to link.</Text> : null}
      {refs.slice(0, 30).map((ref) => (
        <LinkRow key={String(ref.id)} agentRef={ref} onPick={(id) => linking.mutate(id)} disabled={linking.isPending} />
      ))}
      {linking.error ? <Notice tone="danger" text={errorText(linking.error)} /> : null}
    </View>
  );
}

function LinkRow({ agentRef, onPick, disabled }: { agentRef: Parameters<typeof useAgent>[0]; onPick: (id: string) => void; disabled: boolean }) {
  const s = useStyles();
  const agent = useAgent(agentRef, (a) => ({ id: a.id, title: a.title, provider: a.provider, status: a.status }));
  if (!agent) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Link ${agent.title ?? agent.id}`}
      disabled={disabled}
      onPress={() => onPick(agent.id)}
      style={({ pressed }) => ({ paddingVertical: 6, paddingHorizontal: 8, borderRadius: 6, backgroundColor: pressed ? s.c.surface2 : "transparent" })}
    >
      <Text style={s.text} numberOfLines={1}>
        {agent.title ?? agent.id}
      </Text>
      <Text style={s.muted}>
        {agent.provider} · {agent.status}
      </Text>
    </Pressable>
  );
}
