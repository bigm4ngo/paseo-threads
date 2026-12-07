import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { agentGit, distill, handoffLaunch, turnsList } from "../shared/contracts";
import { buildHandoffPacket, buildManifest, selectTurns, type TurnRange } from "../shared/turns";
import { Button, Choice, Field, LaunchOptionsEditor, Notice, errorText, useDefaultLaunch, useStyles } from "./ui";

export function Handoff(props: {
  agentId: string;
  navigation: PluginAgentPanelProps["navigation"];
  initialInstruction: string;
}) {
  const s = useStyles();
  const list = useRpc(turnsList);
  const readGit = useRpc(agentGit);
  const launch = useRpc(handoffLaunch);
  const runDistill = useRpc(distill);
  const liveAgent = useAgent(props.agentId);
  const defaults = useDefaultLaunch(props.agentId);
  const [options, setOptions] = useState(defaults);
  const launchOptions = { ...options, model: options.model || defaults.model };
  const [rangeKind, setRangeKind] = useState<TurnRange["kind"]>("all");
  const [custom, setCustom] = useState<number[]>([]);
  const [instruction, setInstruction] = useState(props.initialInstruction);
  const [packet, setPacket] = useState("");
  const [edited, setEdited] = useState(false);

  useEffect(() => setInstruction(props.initialInstruction), [props.initialInstruction]);

  const turns = useQuery({ queryKey: ["turns", props.agentId], queryFn: () => list({ agentId: props.agentId }) });
  const gitQuery = useQuery({ queryKey: ["agent-git", props.agentId], queryFn: () => readGit({ agentId: props.agentId }) });
  const range: TurnRange = useMemo(
    () => (rangeKind === "all" ? { kind: "all" } : rangeKind === "last" ? { kind: "last", count: 5 } : { kind: "custom", turns: custom }),
    [rangeKind, custom],
  );

  // Pure synchronous client-side packet & manifest build (0 RPCs per keystroke).
  const built = useMemo(() => {
    if (!launchOptions.model || !turns.data) return null;
    const allTurns = turns.data.turns;
    const selected = selectTurns(allTurns, range);
    const fromModel =
      turns.data.model ||
      (liveAgent ? (liveAgent.model ? `${liveAgent.provider}/${liveAgent.model}` : liveAgent.provider) : "");
    const sourceTitle = liveAgent?.title ?? "agent";
    const cwd = liveAgent?.cwd ?? gitQuery.data?.cwd ?? "";
    const running = liveAgent ? liveAgent.status === "running" : turns.data.running;

    const customRepo = launchOptions.workspaceMode === "worktree" ? launchOptions.repoPath?.trim() : undefined;
    const gitState = customRepo
      ? {
          isRepo:
            gitQuery.data?.nearbyRepos.some((r) => r.path === customRepo) ||
            customRepo.startsWith("/") ||
            /^[A-Za-z]:[\\/]/.test(customRepo),
          dirty: null,
        }
      : (turns.data.git ?? gitQuery.data ?? { isRepo: false, dirty: null });

    const manifest = buildManifest({
      turns: allTurns,
      selected,
      workspaceMode: launchOptions.workspaceMode,
      fromModel,
      toModel: launchOptions.model,
      sourceRunning: running,
      dirty: gitState.dirty,
    });
    if (launchOptions.workspaceMode === "worktree" && !gitState.isRepo) {
      manifest.warnings.unshift(`${customRepo || cwd} is not a git repository, so a worktree cannot be created.`);
    }
    const generated = buildHandoffPacket({
      sourceTitle,
      cwd,
      fromModel,
      toModel: launchOptions.model,
      selected,
      nextInstruction: instruction,
      manifest,
    });
    return { packet: generated, manifest, running, includedTurns: selected.length };
  }, [
    launchOptions.model,
    launchOptions.workspaceMode,
    launchOptions.repoPath,
    turns.data,
    liveAgent,
    gitQuery.data,
    range,
    instruction,
  ]);

  // A rebuilt packet replaces the text unless the user has edited it.
  useEffect(() => {
    if (built && !edited) setPacket(built.packet);
  }, [built, edited]);

  const distilling = useMutation({
    mutationFn: () => runDistill({ workspaceAgentId: props.agentId, purpose: "handoff", text: packet }),
    onSuccess: (r) => (setPacket(r.text), setEdited(true)),
  });
  const launching = useMutation({
    mutationFn: () =>
      launch({
        sourceAgentId: props.agentId,
        packet,
        nextInstruction: instruction,
        includedTurns: built?.includedTurns ?? 0,
        ...launchOptions,
      }),
    onSuccess: (r) => props.navigation?.openAgent({ agentId: r.agentId }),
  });

  const manifest = built?.manifest;
  return (
    <View style={{ gap: 10 }}>
      <View style={s.card}>
        <Text style={s.title}>1. Target and workspace</Text>
        <LaunchOptionsEditor sourceAgentId={props.agentId} value={launchOptions} onChange={setOptions} />
      </View>

      <View style={s.card}>
        <Text style={s.title}>2. Context</Text>
        <Choice
          label="Turns to carry"
          value={rangeKind}
          options={[
            { value: "all", label: "All turns" },
            { value: "last", label: "Last 5" },
            { value: "custom", label: "Custom turns" },
          ]}
          onChange={(v) => (setRangeKind(v), setEdited(false))}
        />
        {rangeKind === "custom" ? (
          <View style={s.row}>
            {(turns.data?.turns ?? []).map((turn) => {
              const on = custom.includes(turn.n);
              return (
                <Pressable
                  key={turn.n}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={`Turn ${turn.n}: ${turn.userText.slice(0, 60)}`}
                  onPress={() => (setCustom(on ? custom.filter((n) => n !== turn.n) : [...custom, turn.n]), setEdited(false))}
                  style={{
                    minWidth: 32,
                    alignItems: "center",
                    paddingVertical: 4,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: on ? s.c.accent : s.c.border,
                    backgroundColor: on ? s.c.accent : s.c.surface2,
                  }}
                >
                  <Text style={{ color: on ? s.c.accentForeground : s.c.foreground, fontSize: 12 }}>{turn.n}</Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
        <Field
          multiline
          label="Next instruction (optional)"
          value={instruction}
          onChangeText={(v) => (setInstruction(v), setEdited(false))}
          placeholder="What should the receiving model do next?"
        />
      </View>

      <View style={s.card}>
        <Text style={s.title}>3. Transfer manifest</Text>
        {turns.isLoading && !manifest ? <Text style={s.muted}>Building the handoff packet…</Text> : null}
        {turns.error ? <Notice tone="danger" text={errorText(turns.error)} /> : null}
        {manifest ? (
          <>
            <Text style={s.label}>Moves</Text>
            {manifest.moves.map((line) => (
              <Text key={line} style={s.text}>
                + {line}
              </Text>
            ))}
            <Text style={s.label}>Stays behind</Text>
            {manifest.staysBehind.map((line) => (
              <Text key={line} style={s.muted}>
                − {line}
              </Text>
            ))}
            {manifest.warnings.map((line) => (
              <Notice key={line} tone="warning" text={line} />
            ))}
          </>
        ) : null}
      </View>

      <View style={s.card}>
        <View style={s.row}>
          <Text style={[s.title, { flex: 1 }]}>4. Handoff packet</Text>
          {edited ? <Button label="Rebuild" tone="ghost" icon="RefreshCw" onPress={() => setEdited(false)} /> : null}
        </View>
        <Field
          multiline
          value={packet}
          onChangeText={(v) => (setPacket(v), setEdited(true))}
          placeholder="Handoff packet preview…"
          accessibilityLabel="Handoff packet"
          style={{ minHeight: s.compact ? 160 : 240, fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 12 }}
        />
        <View style={s.row}>
          <Button
            label={distilling.isPending ? "Distilling" : "AI Distill"}
            icon="Sparkles"
            busy={distilling.isPending}
            disabled={!packet.trim()}
            onPress={() => distilling.mutate()}
          />
          <Button
            label="Hand off"
            tone="primary"
            icon="Send"
            busy={launching.isPending}
            disabled={!packet.trim() || !launchOptions.model}
            onPress={() => launching.mutate()}
          />
        </View>
        {distilling.error ? <Notice tone="danger" text={errorText(distilling.error)} /> : null}
        {launching.error ? <Notice tone="danger" text={errorText(launching.error)} /> : null}
      </View>
    </View>
  );
}
