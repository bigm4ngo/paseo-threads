import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { useAgent, useSubscription, useTabState } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { threadsEvents } from "../shared/contracts";
import { ForkTree } from "./ForkTree";
import { Handoff } from "./Handoff";
import { useIntent, type ThreadsTab } from "./intent";
import { SideChats } from "./SideChats";
import { Turns } from "./Turns";
import { StylesProvider, useStyles } from "./ui";

const TABS: { id: ThreadsTab; label: string; icon: string }[] = [
  { id: "side", label: "Side Chats", icon: "MessageCircleQuestion" },
  { id: "tree", label: "Fork Tree", icon: "GitFork" },
  { id: "turns", label: "Turns", icon: "ListOrdered" },
  { id: "handoff", label: "Handoff", icon: "ArrowRightLeft" },
];

const tabSchema = z.object({
  tab: z.enum(["side", "tree", "turns", "handoff"]),
  sideChatId: z.string().nullable(),
});

export function ThreadsPanel(props: PluginAgentPanelProps) {
  return (
    <StylesProvider theme={props.theme} compact={props.layout.compact}>
      <PanelBody {...props} />
    </StylesProvider>
  );
}

function PanelBody({ params, tab, navigation }: PluginAgentPanelProps) {
  const s = useStyles();
  const agentId = params.agentId;
  const [state, setState] = useTabState(tab, tabSchema, { tab: "side", sideChatId: null });
  const [handoffInstruction, setHandoffInstruction] = useState("");
  const title = useAgent(agentId, (a) => a.title);
  const queryClient = useQueryClient();

  // Any change on the daemon (a turn ended, a branch launched) refreshes what is on screen.
  useSubscription(threadsEvents, {}, () => {
    void queryClient.invalidateQueries({ queryKey: ["side"] });
    void queryClient.invalidateQueries({ queryKey: ["tree"] });
    void queryClient.invalidateQueries({ queryKey: ["turns"] });
  });

  useIntent(agentId, (intent) => {
    if (intent.handoffInstruction !== undefined) setHandoffInstruction(intent.handoffInstruction);
    setState({ tab: intent.tab, sideChatId: intent.sideChatId ?? (intent.tab === "side" ? null : state.sideChatId) });
  });

  return (
    <View style={s.root}>
      <View style={{ paddingHorizontal: s.pad, paddingTop: s.pad, gap: 8 }}>
        <Text style={s.muted} numberOfLines={1}>
          Threads · {title ?? "agent"}
        </Text>
        <View style={{ flexDirection: "row", gap: 4, flexWrap: "wrap" }} accessibilityRole="tablist">
          {TABS.map((t) => {
            const selected = state.tab === t.id;
            return (
              <Pressable
                key={t.id}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                accessibilityLabel={t.label}
                onPress={() => setState({ ...state, tab: t.id })}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: s.compact ? 8 : 10,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: selected ? s.c.surface2 : "transparent",
                  borderWidth: 1,
                  borderColor: selected ? s.c.border : "transparent",
                }}
              >
                <Icon name={t.icon} size={14} color={selected ? s.c.foreground : s.c.foregroundMuted} />
                <Text style={{ color: selected ? s.c.foreground : s.c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                  {t.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      {/* Side chats stay mounted while another tab shows, so an unsent draft survives a tab switch.
          They pin their header and composer and scroll only the messages, like the main chat. */}
      <View style={{ flex: 1, display: state.tab === "side" ? "flex" : "none" }}>
        <SideChats
          agentId={agentId}
          navigation={navigation}
          selectedId={state.sideChatId}
          onSelect={(sideChatId) => setState({ ...state, sideChatId })}
        />
      </View>
      {state.tab !== "side" ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
          {state.tab === "tree" ? <ForkTree agentId={agentId} navigation={navigation} /> : null}
          {state.tab === "turns" ? <Turns agentId={agentId} navigation={navigation} /> : null}
          {state.tab === "handoff" ? (
            <Handoff agentId={agentId} navigation={navigation} initialInstruction={handoffInstruction} />
          ) : null}
        </ScrollView>
      ) : null}
    </View>
  );
}
