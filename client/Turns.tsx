import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { branchCreate, turnsList } from "../shared/contracts";
import type { Turn } from "../shared/turns";
import { FORK_PROMPT } from "./ForkTree";
import { Button, Field, LaunchOptionsEditor, Notice, errorText, useDefaultLaunch, useStyles } from "./ui";

type Edit = { n: number; kind: "edit-retry" | "branch" };

export function Turns({ agentId, navigation }: { agentId: string; navigation: PluginAgentPanelProps["navigation"] }) {
  const s = useStyles();
  const list = useRpc(turnsList);
  const turns = useQuery({ queryKey: ["turns", agentId], queryFn: () => list({ agentId }) });
  const [edit, setEdit] = useState<Edit | null>(null);

  if (turns.isLoading) return <Text style={s.muted}>Reading the conversation…</Text>;
  if (turns.error) return <Notice tone="danger" text={errorText(turns.error)} />;
  const all = turns.data?.turns ?? [];
  return (
    <View style={{ gap: 10 }}>
      <Text style={s.muted}>
        Edit & Retry starts a new agent with turns before N as history and your revised prompt. Branch carries turns
        through N and a new prompt. Files on disk are never rewound.
      </Text>
      {all.length === 0 ? <Text style={s.muted}>No turns in this conversation yet.</Text> : null}
      {all.map((turn) => (
        <View key={turn.n} style={s.card}>
          <View style={s.row}>
            <Text style={s.label}>Turn {turn.n}</Text>
            {turn.tools.length ? (
              <Text style={s.muted}>
                {turn.tools.length} tool call{turn.tools.length === 1 ? "" : "s"}
              </Text>
            ) : null}
          </View>
          <Text style={s.text} numberOfLines={edit?.n === turn.n ? undefined : 4} selectable>
            {turn.userText || "(empty prompt)"}
          </Text>
          {turn.assistantText ? (
            <Text style={s.muted} numberOfLines={2}>
              {turn.assistantText}
            </Text>
          ) : null}
          <View style={s.row}>
            <Button label="Edit & Retry" icon="Pencil" onPress={() => setEdit({ n: turn.n, kind: "edit-retry" })} />
            <Button label="Branch here" icon="GitBranch" onPress={() => setEdit({ n: turn.n, kind: "branch" })} />
          </View>
          {edit?.n === turn.n ? (
            <BranchEditor
              key={`${edit.kind}-${turn.n}`}
              agentId={agentId}
              turn={turn}
              kind={edit.kind}
              onCancel={() => setEdit(null)}
              onDone={(id) => (setEdit(null), navigation?.openAgent({ agentId: id }))}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}

function BranchEditor(props: {
  agentId: string;
  turn: Turn;
  kind: "edit-retry" | "branch";
  onCancel: () => void;
  onDone: (agentId: string) => void;
}) {
  const s = useStyles();
  const create = useRpc(branchCreate);
  const defaults = useDefaultLaunch(props.agentId);
  const [options, setOptions] = useState(defaults);
  const retry = props.kind === "edit-retry";
  const [prompt, setPrompt] = useState(retry ? props.turn.userText : "");
  const historyTurns = retry ? props.turn.n - 1 : props.turn.n;
  const effective = { ...options, model: options.model || defaults.model };
  const launching = useMutation({
    mutationFn: () =>
      create({ sourceAgentId: props.agentId, kind: props.kind, historyTurns, prompt: prompt.trim() || FORK_PROMPT, ...effective }),
    onSuccess: (r) => props.onDone(r.agentId),
  });
  return (
    <View style={{ gap: 10, paddingTop: 6 }}>
      <Field
        multiline
        autoFocus
        label={retry ? `Revised prompt for turn ${props.turn.n}` : "Prompt for the branch"}
        value={prompt}
        onChangeText={setPrompt}
        placeholder={retry ? "Revise the prompt…" : FORK_PROMPT}
        onKeyPress={(e) => e.nativeEvent.key === "Escape" && props.onCancel()}
      />
      <Text style={s.muted}>
        {historyTurns === 0
          ? "Starts fresh, with no earlier history."
          : historyTurns === 1
            ? "Carries turn 1 as a history attachment."
            : `Carries turns 1-${historyTurns} as a history attachment.`}
      </Text>
      <LaunchOptionsEditor sourceAgentId={props.agentId} value={effective} onChange={setOptions} />
      <View style={s.row}>
        <Button
          label={retry ? "Retry in new agent" : "Branch"}
          tone="primary"
          icon={retry ? "RotateCcw" : "GitBranch"}
          busy={launching.isPending}
          disabled={retry && !prompt.trim()}
          onPress={() => launching.mutate()}
        />
        <Button label="Cancel" onPress={props.onCancel} />
      </View>
      {launching.error ? <Notice tone="danger" text={errorText(launching.error)} /> : null}
    </View>
  );
}
