import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { useAgent, usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, StreamedText, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, memo, useCallback, useEffect, useRef, useState } from "react";
import { Image, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import {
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
  threadsSettings,
  type AttachmentRef,
  type SideChat,
  type SideMode,
} from "../shared/contracts";
import { splitCards } from "../shared/cards";
import { contextMarker, groupChats } from "../shared/context";
import { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, isImageType } from "../shared/files";
import {
  createFrameBatcher,
  createLiveStreamState,
  hydrateLiveFromTimeline,
  reduceLiveEvent,
  snapshotLiveView,
  type LiveView,
} from "../shared/stream";
import {
  clearOptimisticChat,
  markOptimisticChat,
  mergeOptimisticChats,
  newClientId,
  removeSideChatCache,
  upsertSideChatCache,
  type SideListData,
} from "./cache-helpers";
import { MergeBack } from "./MergeBack";
import { canPickFiles, pickFiles, type PickedFile } from "./web";
import {
  Badge,
  Button,
  ChatInput,
  Choice,
  Field,
  LaunchOptionsEditor,
  ModelPicker,
  Notice,
  adviceLabel,
  errorText,
  modelLabel,
  useCatalog,
  useDefaultLaunch,
  useStyles,
  type LaunchOptions,
} from "./ui";

const MODES = [
  { value: "advice" as const, label: "Advice" },
  { value: "work" as const, label: "Work" },
];

const titleFrom = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 60)}…` : line || "New side chat";
};

function toOptimisticRefs(prefix: string, files: readonly PickedFile[]): AttachmentRef[] {
  return files.map((f, index) => ({
    name: f.name,
    file: `${prefix}-${index}-${f.name}`,
    kind: isImageType(f.mimeType) ? "image" : "file",
    mimeType: f.mimeType,
  }));
}

export function SideChats(props: {
  agentId: string;
  navigation: PluginAgentPanelProps["navigation"];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const s = useStyles();
  const list = useRpc(sideList);
  const create = useRpc(sideCreate);
  const warm = useRpc(sideWarm);
  const queryClient = useQueryClient();
  const parentAgent = useAgent(props.agentId, (a) => ({
    workspaceId: a.workspaceId,
    provider: a.provider,
    model: a.model,
    thinkingOptionId: a.thinkingOptionId,
  }));
  const chats = useQuery({
    queryKey: ["side", props.agentId],
    queryFn: async () => mergeOptimisticChats(props.agentId, await list({ parentAgentId: props.agentId })),
  });

  const lastWarmedRef = useRef<string | null>(null);
  const triggerWarm = useCallback(
    (spec: { mode: SideMode; model?: string; thinkingOptionId?: string | null }, force = false) => {
      const key = `${props.agentId}|${spec.mode}|${spec.model ?? ""}|${spec.thinkingOptionId ?? ""}`;
      if (!force && lastWarmedRef.current === key) return;
      lastWarmedRef.current = key;
      void warm({
        parentAgentId: props.agentId,
        mode: spec.mode,
        ...(spec.model ? { model: spec.model } : {}),
        ...(spec.thinkingOptionId !== undefined ? { thinkingOptionId: spec.thinkingOptionId } : {}),
      }).catch(() => undefined);
    },
    [props.agentId, warm],
  );

  useEffect(() => {
    if (props.selectedId === null) lastWarmedRef.current = null;
  }, [props.selectedId]);

  const parentWorkspaceId = parentAgent?.workspaceId ?? "";
  const creating = useMutation({
    mutationFn: (vars: CreateVars) =>
      create({
        clientChatId: vars.clientChatId,
        parentAgentId: props.agentId,
        mode: vars.mode,
        question: vars.question,
        files: vars.question === undefined ? undefined : vars.files.map(toWire),
        ...(vars.model ? { model: vars.model, thinkingOptionId: vars.thinkingOptionId } : {}),
      }),
    onMutate: (vars) => {
      const now = Date.now();
      const hasQuestion = vars.question !== undefined;
      const optRefs = hasQuestion ? toOptimisticRefs(`opt-${now}`, vars.files) : [];
      if (hasQuestion) {
        vars.files.forEach((f, idx) => {
          const ref = optRefs[idx];
          if (ref && ref.kind === "image") {
            queryClient.setQueryData(["side-file", vars.clientChatId, ref.file], {
              mimeType: f.mimeType,
              data: f.data,
            });
          }
        });
      }
      const typed = vars.question ?? "";
      const optimistic: SideChat = {
        id: vars.clientChatId,
        parentAgentId: props.agentId,
        workspaceId: parentWorkspaceId,
        title: hasQuestion ? titleFrom(typed || vars.files.map((f) => f.name).join(", ")) : "New side chat",
        mode: vars.mode,
        model: vars.model || "pending",
        thinkingOptionId: vars.thinkingOptionId,
        tempAgentId: null,
        messages: [],
        pending: hasQuestion ? [typed] : [],
        pendingFiles: hasQuestion ? [optRefs] : undefined,
        lastActivityAt: now,
        promotedAgentId: null,
        mergedBackAt: null,
        createdAt: now,
      };
      markOptimisticChat(optimistic);
      upsertSideChatCache(queryClient, props.agentId, optimistic);
      lastWarmedRef.current = null;
      props.onSelect(vars.clientChatId);
      return vars;
    },
    onSuccess: ({ chat }, vars) => {
      clearOptimisticChat(vars.clientChatId);
      const serverRefs = chat.pendingFiles?.[0] ?? [];
      serverRefs.forEach((ref, idx) => {
        const picked = vars.files[idx];
        if (picked && ref.kind === "image") {
          queryClient.setQueryData(["side-file", chat.id, ref.file], {
            mimeType: picked.mimeType,
            data: picked.data,
          });
        }
      });
      upsertSideChatCache(queryClient, props.agentId, chat, undefined, true);
    },
    onError: (error, vars) => {
      clearOptimisticChat(vars.clientChatId);
      if (vars.question === undefined) {
        removeSideChatCache(queryClient, props.agentId, vars.clientChatId);
        props.onSelect(null);
        return;
      }
      const existing = queryClient
        .getQueryData<SideListData>(["side", props.agentId])
        ?.chats.find((c) => c.id === vars.clientChatId);
      if (existing) {
        const at = Date.now();
        upsertSideChatCache(queryClient, props.agentId, {
          ...existing,
          pending: [],
          pendingFiles: [],
          messages: [
            ...existing.messages,
            ...existing.pending.map((text, i) => ({
              role: "user" as const,
              text,
              at,
              ...(existing.pendingFiles?.[i]?.length ? { attachments: existing.pendingFiles[i] } : {}),
            })),
            { role: "assistant", text: "", at, error: errorText(error) },
          ],
        });
      }
    },
  });

  const all = chats.data?.chats ?? [];
  const selected = all.find((c) => c.id === props.selectedId) ?? null;

  return (
    <View style={{ flex: 1 }}>
      <ChatMenu
        chats={all}
        currentTurn={chats.data?.currentTurn ?? null}
        selected={selected}
        onSelect={props.onSelect}
      />
      {chats.error ? (
        <View style={{ paddingHorizontal: s.pad }}>
          <Notice tone="danger" text={errorText(chats.error)} />
        </View>
      ) : null}
      {selected ? (
        <ChatView
          key={selected.id}
          chat={selected}
          currentTurn={chats.data?.currentTurn ?? null}
          navigation={props.navigation}
          onDeleted={() => props.onSelect(null)}
          onWarm={(force) =>
            triggerWarm(
              { mode: selected.mode, model: selected.model, thinkingOptionId: selected.thinkingOptionId },
              force,
            )
          }
        />
      ) : (
        <NewSideChatForm
          parentModel={{
            model: parentAgent ? (parentAgent.model ? `${parentAgent.provider}/${parentAgent.model}` : parentAgent.provider) : "",
            thinkingOptionId: parentAgent?.thinkingOptionId ?? null,
          }}
          creating={creating}
          onWarm={triggerWarm}
        />
      )}
    </View>
  );
}

interface CreateVars {
  clientChatId: string;
  question?: string;
  files: PickedFile[];
  mode: SideMode;
  model: string;
  thinkingOptionId: string | null;
}

function NewSideChatForm(props: {
  parentModel: { model: string; thinkingOptionId: string | null };
  creating: { isPending: boolean; error: unknown; mutate: (vars: CreateVars) => void };
  onWarm: (spec: { mode: SideMode; model?: string; thinkingOptionId?: string | null }, force?: boolean) => void;
}) {
  const s = useStyles();
  const catalog = useCatalog();
  const configured = useSettings(threadsSettings);
  const sideModel = configured.status === "ready" ? configured.values.sideModel : "";
  const defaultModel = sideModel
    ? { model: sideModel, thinking: configured.status === "ready" ? configured.values.sideThinkingOptionId || null : null }
    : { model: props.parentModel.model, thinking: props.parentModel.thinkingOptionId };

  const [newMode, setNewMode] = useState<SideMode>("advice");
  const [newModel, setNewModel] = useState<{ model: string; thinking: string | null } | null>(null);
  const [question, setQuestion] = useState("");
  const [newFiles, setNewFiles] = useState<PickedFile[]>([]);
  const effectiveModel = newModel ?? defaultModel;

  useEffect(() => {
    if (!effectiveModel.model) return;
    props.onWarm({ mode: newMode, model: effectiveModel.model, thinkingOptionId: effectiveModel.thinking });
  }, [newMode, effectiveModel.model, effectiveModel.thinking, props.onWarm]);

  const submitCreate = (q: string | undefined) => {
    props.creating.mutate({
      clientChatId: newClientId(),
      question: q,
      files: q === undefined ? [] : newFiles,
      mode: newMode,
      model: effectiveModel.model,
      thinkingOptionId: effectiveModel.thinking,
    });
    if (q !== undefined) {
      setQuestion("");
      setNewFiles([]);
    }
  };

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={[s.body, { paddingTop: 0 }]} keyboardShouldPersistTaps="handled">
      <View style={s.card}>
        <Text style={s.title}>Ask on the side</Text>
        <Text style={s.muted}>
          A side chat runs in a hidden agent next to this one, with its recent messages as context. The main session's
          history stays untouched.
        </Text>
        <Choice label="Mode" value={newMode} options={MODES} onChange={setNewMode} />
        <ModelPicker
          label="Model"
          model={effectiveModel.model}
          thinking={effectiveModel.thinking}
          onChange={(model, thinking) => setNewModel({ model, thinking })}
        />
        {newMode === "advice" && adviceLabel(catalog.data, effectiveModel.model) !== "Advice, read-only" ? (
          <Notice tone="warning" text={adviceLabel(catalog.data, effectiveModel.model)} />
        ) : null}
        <AttachedFiles files={newFiles} onChange={setNewFiles} />
        <ChatInput
          value={question}
          onChangeText={setQuestion}
          onFocus={() =>
            effectiveModel.model &&
            props.onWarm({ mode: newMode, model: effectiveModel.model, thinkingOptionId: effectiveModel.thinking })
          }
          onSubmit={() => (question.trim() || newFiles.length) && !props.creating.isPending && submitCreate(question.trim())}
          placeholder="Ask a side question without touching the main session…"
          accessibilityLabel="Side question"
          onPasteFiles={(pasted) => setNewFiles((prev) => [...prev, ...pasted])}
        />
        <View style={s.row}>
          <Button
            label="Ask"
            tone="primary"
            icon="Send"
            busy={props.creating.isPending}
            disabled={!question.trim() && !newFiles.length}
            onPress={() => submitCreate(question.trim())}
          />
          <AttachButton files={newFiles} onChange={setNewFiles} />
          <Button label="Empty chat" onPress={() => submitCreate(undefined)} disabled={props.creating.isPending} />
        </View>
        {props.creating.error ? <Notice tone="danger" text={errorText(props.creating.error)} /> : null}
      </View>
    </ScrollView>
  );
}

const toWire = ({ name, mimeType, data }: PickedFile) => ({ name, mimeType, data });

/** Opens the system file dialog (desktop and web; plugins get no picker on iOS or Android). */
function AttachButton({ files, onChange }: { files: PickedFile[]; onChange: (files: PickedFile[]) => void }) {
  const toast = useToast();
  if (!canPickFiles) return null;
  return (
    <Button
      label="Attach"
      icon="Paperclip"
      accessibilityLabel="Attach files or images"
      onPress={() =>
        void pickFiles().then(
          (picked) => picked.length && onChange([...files, ...picked]),
          (error) => toast.error(errorText(error)),
        )
      }
    />
  );
}

/** Square previews above the message box, like the main composer: image thumbnails, file tiles. */
function AttachedFiles({ files, onChange }: { files: PickedFile[]; onChange: (files: PickedFile[]) => void }) {
  const s = useStyles();
  if (!files.length) return null;
  const tooMany = files.length > MAX_FILES;
  const tooBig = files.reduce((sum, f) => sum + f.size, 0) > MAX_TOTAL_BYTES || files.some((f) => f.size > MAX_FILE_BYTES);
  const tile = { width: 56, height: 56, borderRadius: 8, borderWidth: 1, borderColor: s.c.border, backgroundColor: s.c.surface2 };
  return (
    <View style={{ gap: 6 }}>
      <View style={[s.row, { gap: 8 }]}>
        {files.map((file, index) => {
          const image = isImageType(file.mimeType);
          const extension = file.name.includes(".") ? file.name.split(".").pop()!.slice(0, 5).toUpperCase() : "FILE";
          return (
            <View
              key={`${file.name}-${index}`}
              accessible
              accessibilityLabel={`${file.name}, ${formatSize(file.size)}`}
              style={{ paddingTop: 6, paddingRight: 6 }}
            >
              {image ? (
                <Image source={{ uri: `data:${file.mimeType};base64,${file.data}` }} style={tile} resizeMode="cover" />
              ) : (
                <View style={[tile, { alignItems: "center", justifyContent: "center", gap: 2, padding: 4 }]}>
                  <Icon name="FileText" size={18} color={s.c.foregroundMuted} />
                  <Text style={{ color: s.c.foregroundMuted, fontSize: 9, fontWeight: "600" }} numberOfLines={1}>
                    {extension}
                  </Text>
                </View>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Remove ${file.name}`}
                onPress={() => onChange(files.filter((_, i) => i !== index))}
                hitSlop={6}
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  width: 18,
                  height: 18,
                  borderRadius: 9,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: s.c.surface1,
                  borderWidth: 1,
                  borderColor: s.c.border,
                }}
              >
                <Icon name="X" size={10} color={s.c.foreground} />
              </Pressable>
            </View>
          );
        })}
      </View>
      {tooMany ? <Notice tone="warning" text={`Attach at most ${MAX_FILES} files per message.`} /> : null}
      {tooBig ? <Notice tone="warning" text="Each file can be up to 10 MB, and up to 20 MB in total per message." /> : null}
    </View>
  );
}

const formatSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** One line for the chat header: how far into the main session this chat's context reaches. */
function contextSummary(chat: SideChat, currentTurn: number | null): string {
  if (chat.contextReason === "refreshed") return "Context: refresh pending, taken on your next message";
  const last = chat.contextLog?.at(-1);
  if (!last) return chat.messages.length ? "Context: not recorded (older chat)" : "Context: taken on your first message";
  const of = currentTurn !== null ? ` of ${currentTurn}` : "";
  return last.toTurn ? `Context: main session up to turn ${last.toTurn}${of}` : "Context: no main-session messages";
}

const formatTime = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** The chat picker: a dropdown grouped by how current each chat's main-session context is. */
function ChatMenu(props: {
  chats: SideChat[];
  currentTurn: number | null;
  selected: SideChat | null;
  onSelect: (id: string | null) => void;
}) {
  const s = useStyles();
  const [open, setOpen] = useState(false);
  const groups = groupChats(props.chats, props.currentTurn);
  const pick = (id: string | null) => {
    props.onSelect(id);
    setOpen(false);
  };
  return (
    <View style={{ paddingHorizontal: s.pad, paddingVertical: 8, gap: 6 }}>
      <View style={[s.row, { flexWrap: "nowrap" }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Side chats: ${props.selected?.title ?? "new side chat"}. Choose a side chat`}
          accessibilityState={{ expanded: open }}
          disabled={!props.chats.length}
          onPress={() => setOpen(!open)}
          style={[s.input, { flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minHeight: 34, paddingVertical: 5 }]}
        >
          <Icon name="MessagesSquare" size={14} color={s.c.foregroundMuted} />
          <Text style={[s.text, { flex: 1 }]} numberOfLines={1}>
            {props.selected?.title ?? (props.chats.length ? "New side chat" : "No side chats yet")}
          </Text>
          {props.chats.length ? <Text style={s.muted}>{props.chats.length}</Text> : null}
          <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={s.c.foregroundMuted} />
        </Pressable>
        <Button label="New" icon="Plus" onPress={() => pick(null)} tone={props.selected ? "default" : "primary"} />
      </View>
      {open ? (
        <View style={[s.card, { padding: 6, gap: 2 }]}>
          <ScrollView style={{ maxHeight: 320 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {groups.map(({ group, chats }) => (
              <View key={group.key} style={{ gap: 2, paddingBottom: 4 }}>
                <Text style={[s.label, { paddingHorizontal: 8, paddingTop: 6 }]} accessibilityRole="header">
                  {group.label}
                </Text>
                {chats.map((chat) => (
                  <ChatRow key={chat.id} chat={chat} selected={chat.id === props.selected?.id} onPress={() => pick(chat.id)} />
                ))}
              </View>
            ))}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

function ChatRow({ chat, selected, onPress }: { chat: SideChat; selected: boolean; onPress: () => void }) {
  const s = useStyles();
  const pendingRefresh = chat.contextReason === "refreshed";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={`Side chat ${chat.title}${chat.pending.length ? ", replying" : ""}${pendingRefresh ? ", refresh pending" : ""}`}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: selected ? s.c.surface2 : "transparent",
      }}
    >
      <Icon
        name={chat.pending.length ? "LoaderCircle" : chat.mode === "work" ? "Wrench" : "MessageCircleQuestion"}
        size={12}
        color={chat.pending.length ? s.c.accent : s.c.foregroundMuted}
      />
      <Text style={[s.text, { flex: 1, fontSize: 13, fontWeight: selected ? "600" : "400" }]} numberOfLines={1}>
        {chat.title}
      </Text>
      {pendingRefresh ? <Badge text="refresh pending" tone="accent" /> : null}
    </Pressable>
  );
}

/** A divider in the transcript where a side agent received a copy of the main session. */
function ContextMarker({ text }: { text: string }) {
  const s = useStyles();
  return (
    <View style={[s.row, { flexWrap: "nowrap", gap: 6, paddingVertical: 2 }]} accessibilityRole="text">
      <View style={{ flex: 1, height: 1, backgroundColor: s.c.border }} />
      <Icon name="History" size={12} color={s.c.foregroundMuted} />
      <Text style={[s.muted, { flexShrink: 1, textAlign: "center" }]}>{text}</Text>
      <View style={{ flex: 1, height: 1, backgroundColor: s.c.border }} />
    </View>
  );
}

type Panel = "none" | "merge" | "promote" | "delete";

function ChatView({
  chat,
  currentTurn,
  navigation,
  onDeleted,
  onWarm,
}: {
  chat: SideChat;
  currentTurn: number | null;
  navigation: PluginAgentPanelProps["navigation"];
  onDeleted: () => void;
  onWarm: (force?: boolean) => void;
}) {
  const s = useStyles();
  const toast = useToast();
  const catalog = useCatalog();
  const queryClient = useQueryClient();
  const remove = useRpc(sideDelete);
  const resend = useRpc(sideEdit);
  const refresh = useRpc(sideRefresh);
  const [panel, setPanel] = useState<Panel>("none");
  const scroller = useRef<NativeScrollView>(null);
  const atBottom = useRef(true);
  const busy = chat.pending.length > 0;

  const openPanel = (next: Panel) => {
    setPanel(panel === next ? "none" : next);
    if (panel !== next) scroller.current?.scrollTo({ y: 0, animated: true });
  };

  const deleting = useMutation({
    mutationFn: () => remove({ id: chat.id }),
    onMutate: () => {
      const prevData = queryClient.getQueryData<SideListData>(["side", chat.parentAgentId]);
      removeSideChatCache(queryClient, chat.parentAgentId, chat.id);
      onDeleted();
      return { prevData };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prevData) queryClient.setQueryData(["side", chat.parentAgentId], ctx.prevData);
    },
  });

  const refreshing = useMutation({
    mutationFn: () => refresh({ id: chat.id }),
    onSuccess: () => onWarm(true),
  });

  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const editing = useMutation({
    mutationFn: ({ index, text }: { index: number; text: string }) => resend({ id: chat.id, index, text }),
    onSuccess: ({ chat: updated }) => {
      setEditingIndex(null);
      upsertSideChatCache(queryClient, chat.parentAgentId, updated);
    },
  });

  const markersAt = (index: number) => (chat.contextLog ?? []).filter((copy) => copy.atMessage === index);
  const lastUserIndex = chat.messages.map((m) => m.role).lastIndexOf("user");

  const handleOpenAgent = useCallback((agentId: string) => navigation?.openAgent({ agentId }), [navigation]);
  const handleCopyText = useCallback(
    (text: string) => {
      void copyText(text).then(
        () => toast.show("Copied"),
        () => toast.error("Could not copy."),
      );
    },
    [toast],
  );
  const handleStartEdit = useCallback((index: number) => setEditingIndex(index), []);
  const handleCancelEdit = useCallback(() => setEditingIndex(null), []);
  const handleSubmitEdit = useCallback(
    (index: number, text: string) => {
      atBottom.current = true;
      editing.mutate({ index, text });
    },
    [editing],
  );
  const handleScrollBottom = useCallback(() => {
    atBottom.current = true;
  }, []);

  const headerError = deleting.error ?? editing.error ?? refreshing.error;

  return (
    <View style={{ flex: 1 }}>
      <View style={[s.card, { marginHorizontal: s.pad }]}>
        <View style={s.row}>
          <Text style={[s.title, { flex: 1 }]} numberOfLines={2}>
            {chat.title}
          </Text>
          {chat.mergedBackAt ? <Badge text="Merged" tone="success" /> : null}
          {chat.promotedAgentId ? <Badge text="Promoted" tone="accent" /> : null}
        </View>
        <Text style={s.muted}>
          {chat.mode === "advice" ? adviceLabel(catalog.data, chat.model) : "Work"} · {modelLabel(catalog.data, chat.model)}
          {chat.tempAgentId ? "" : " · agent asleep, wakes on the next message"}
        </Text>
        <Text style={s.muted}>{contextSummary(chat, currentTurn)}</Text>
        <View style={s.row}>
          <Button label="Merge back" icon="GitMerge" disabled={!chat.messages.length} onPress={() => openPanel("merge")} />
          <Button label="Promote" icon="ArrowUpRight" disabled={!chat.messages.length} onPress={() => openPanel("promote")} />
          <Button
            label="Refresh context"
            icon="RefreshCw"
            accessibilityLabel="Refresh context: the next message takes the main session's latest messages"
            busy={refreshing.isPending}
            disabled={busy || chat.contextReason === "refreshed" || !chat.contextLog?.length}
            onPress={() => refreshing.mutate()}
          />
          <Button label="Delete" icon="Trash2" tone="danger" onPress={() => openPanel("delete")} />
        </View>
        {headerError ? <Notice tone="danger" text={errorText(headerError)} /> : null}
      </View>

      <ScrollView
        ref={scroller}
        style={{ flex: 1 }}
        contentContainerStyle={s.body}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={100}
        onScroll={({ nativeEvent: e }) => {
          atBottom.current = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 40;
        }}
        onContentSizeChange={() =>
          panel === "none" && editingIndex === null && atBottom.current && scroller.current?.scrollToEnd({ animated: false })
        }
      >
        {panel === "merge" ? <MergeBack source={{ kind: "side", id: chat.id }} onClose={() => setPanel("none")} /> : null}
        {panel === "promote" ? (
          <Promote chat={chat} onDone={(agentId) => (setPanel("none"), navigation?.openAgent({ agentId }))} />
        ) : null}
        {panel === "delete" ? (
          <View style={s.card}>
            <Text style={s.text}>Delete this side chat and its transcript? This cannot be undone.</Text>
            <View style={s.row}>
              <Button label="Delete permanently" tone="danger" busy={deleting.isPending} onPress={() => deleting.mutate()} />
              <Button label="Cancel" onPress={() => setPanel("none")} />
            </View>
          </View>
        ) : null}

        {chat.messages.length === 0 && !busy ? <Text style={s.muted}>Ask a question below to start this side chat.</Text> : null}
        {chat.messages.map((message, index) => (
          <Fragment key={index}>
            {markersAt(index).map((copy) => (
              <ContextMarker key={copy.takenAt} text={contextMarker(copy, formatTime)} />
            ))}
            <Message
              index={index}
              role={message.role}
              text={message.text}
              error={message.error}
              chatId={chat.id}
              attachments={message.attachments}
              onCopyText={handleCopyText}
              replyAgentId={message.role === "assistant" ? (message.agentId ?? chat.tempAgentId ?? undefined) : undefined}
              onOpenAgent={handleOpenAgent}
              canEdit={message.role === "user" && !busy}
              editing={editingIndex === index}
              replacesLater={index !== lastUserIndex}
              editBusy={editingIndex === index && editing.isPending}
              onStartEdit={handleStartEdit}
              onCancelEdit={handleCancelEdit}
              onSubmitEdit={handleSubmitEdit}
            />
          </Fragment>
        ))}
        {markersAt(chat.messages.length).map((copy) => (
          <ContextMarker key={copy.takenAt} text={contextMarker(copy, formatTime)} />
        ))}
        {chat.contextReason && !busy ? (
          <ContextMarker
            text={
              chat.contextReason === "refreshed"
                ? "Refresh pending: your next message takes the main session's latest context"
                : `Your next message takes the main session's latest context · ${chat.contextReason}`
            }
          />
        ) : null}
        {busy ? (
          <>
            {chat.pending.map((text, index) => (
              <Message
                key={`p${index}`}
                index={index}
                role="user"
                text={text}
                chatId={chat.id}
                attachments={chat.pendingFiles?.[index]}
                onCopyText={handleCopyText}
                canEdit={false}
                editing={false}
                replacesLater={false}
                editBusy={false}
              />
            ))}
            <LiveReply tempAgentId={chat.tempAgentId} onOpenAgent={handleOpenAgent} />
          </>
        ) : null}
      </ScrollView>

      {panel === "none" ? (
        <SideComposer
          chat={chat}
          busy={busy}
          onScrollBottom={handleScrollBottom}
          onWarm={() => onWarm(false)}
        />
      ) : null}
    </View>
  );
}

/** Extracted composer with local draft/file state so typing never re-renders the message transcript. */
function SideComposer({
  chat,
  busy,
  onScrollBottom,
  onWarm,
}: {
  chat: SideChat;
  busy: boolean;
  onScrollBottom: () => void;
  onWarm: () => void;
}) {
  const s = useStyles();
  const queryClient = useQueryClient();
  const send = useRpc(sideSend);
  const stop = useRpc(sideStop);
  const update = useRpc(sideUpdate);
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<PickedFile[]>([]);

  const sending = useMutation({
    mutationFn: (vars: { text: string; files: PickedFile[] }) =>
      send({ id: chat.id, text: vars.text, files: vars.files.map(toWire) }),
    onMutate: (vars) => {
      const prevData = queryClient.getQueryData<SideListData>(["side", chat.parentAgentId]);
      const optRefs = toOptimisticRefs(`opt-${Date.now()}`, vars.files);
      vars.files.forEach((f, idx) => {
        const ref = optRefs[idx];
        if (ref && ref.kind === "image") {
          queryClient.setQueryData(["side-file", chat.id, ref.file], { mimeType: f.mimeType, data: f.data });
        }
      });
      const optimistic: SideChat = {
        ...chat,
        pending: [...chat.pending, vars.text],
        pendingFiles: [...(chat.pendingFiles ?? chat.pending.map(() => [])), optRefs],
        lastActivityAt: Date.now(),
        title: chat.title === "New side chat" ? titleFrom(vars.text || vars.files.map((f) => f.name).join(", ")) : chat.title,
      };
      upsertSideChatCache(queryClient, chat.parentAgentId, optimistic);
      setDraft("");
      setFiles([]);
      return { prevData, draftText: vars.text, draftFiles: vars.files };
    },
    onSuccess: ({ chat: updated }, vars) => {
      const tailRefs = updated.pendingFiles?.at(-1) ?? [];
      tailRefs.forEach((ref, idx) => {
        const picked = vars.files[idx];
        if (picked && ref.kind === "image") {
          queryClient.setQueryData(["side-file", updated.id, ref.file], {
            mimeType: picked.mimeType,
            data: picked.data,
          });
        }
      });
      upsertSideChatCache(queryClient, chat.parentAgentId, updated);
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prevData) queryClient.setQueryData(["side", chat.parentAgentId], ctx.prevData);
      if (ctx) {
        setDraft(ctx.draftText);
        setFiles(ctx.draftFiles);
      }
    },
  });

  const stopping = useMutation({ mutationFn: () => stop({ id: chat.id }) });
  const updating = useMutation({
    mutationFn: (patch: Parameters<typeof update>[0]) => update(patch),
    onSuccess: ({ chat: updated }) => upsertSideChatCache(queryClient, chat.parentAgentId, updated),
  });

  const submit = () => {
    if (!draft.trim() && !files.length) return;
    onScrollBottom();
    sending.mutate({ text: draft.trim(), files });
  };

  const error = sending.error ?? stopping.error ?? updating.error;
  return (
    <View style={[s.card, { margin: s.pad, marginTop: 0 }]}>
      <AttachedFiles files={files} onChange={setFiles} />
      <ChatInput
        value={draft}
        onChangeText={setDraft}
        onFocus={() => {
          if (!chat.tempAgentId) onWarm();
        }}
        onSubmit={() => !sending.isPending && submit()}
        placeholder={busy ? "Steer the running reply…" : "Ask a follow-up…"}
        accessibilityLabel="Side chat message"
        onPasteFiles={(pasted) => setFiles((prev) => [...prev, ...pasted])}
      />
      <ModelPicker
        model={chat.model}
        thinking={chat.thinkingOptionId}
        disabled={busy || updating.isPending}
        onChange={(model, thinkingOptionId) => updating.mutate({ id: chat.id, model, thinkingOptionId })}
      />
      <View style={[s.row, { justifyContent: "space-between" }]}>
        <Choice
          value={chat.mode}
          options={MODES}
          disabled={busy || updating.isPending}
          onChange={(mode) => updating.mutate({ id: chat.id, mode })}
        />
        <View style={s.row}>
          <AttachButton files={files} onChange={setFiles} />
          {busy ? <Button label="Stop" icon="Square" busy={stopping.isPending} onPress={() => stopping.mutate()} /> : null}
          <Button
            label={busy ? "Steer" : "Send"}
            tone="primary"
            icon={busy ? "Navigation" : "Send"}
            busy={sending.isPending}
            disabled={!draft.trim() && !files.length}
            onPress={submit}
          />
        </View>
      </View>
      {error ? <Notice tone="danger" text={errorText(error)} /> : null}
    </View>
  );
}

const Message = memo(function MessageImpl(props: {
  index: number;
  role: "user" | "assistant";
  text: string;
  error?: string;
  onCopyText?: (text: string) => void;
  /** The hidden agent that wrote this reply; its own tab can draw interactive cards. */
  replyAgentId?: string;
  onOpenAgent?: (agentId: string) => void;
  chatId?: string;
  attachments?: AttachmentRef[];
  canEdit: boolean;
  editing: boolean;
  replacesLater: boolean;
  editBusy: boolean;
  onStartEdit?: (index: number) => void;
  onCancelEdit?: () => void;
  onSubmitEdit?: (index: number, text: string) => void;
}) {
  const s = useStyles();
  const user = props.role === "user";
  const [draft, setDraft] = useState(props.text);
  useEffect(() => {
    if (props.editing) setDraft(props.text);
  }, [props.editing, props.text]);
  const bubble = user && !props.editing;
  return (
    <View style={{ alignSelf: bubble ? "flex-end" : "stretch", maxWidth: bubble ? "90%" : "100%", gap: 2 }}>
      <View
        style={{
          alignSelf: bubble ? "flex-end" : "stretch",
          backgroundColor: user ? s.c.surface2 : "transparent",
          borderRadius: 10,
          paddingHorizontal: user ? 10 : 2,
          paddingVertical: user ? 8 : 2,
          gap: 4,
        }}
      >
        {props.attachments?.length && props.chatId ? (
          <View style={[s.row, { gap: 6 }]}>
            {props.attachments.map((ref) => (
              <SentAttachment key={ref.file} chatId={props.chatId!} attachment={ref} />
            ))}
          </View>
        ) : null}
        {props.editing ? (
          <View style={{ gap: 6 }}>
            <ChatInput
              value={draft}
              onChangeText={setDraft}
              onSubmit={() =>
                (draft.trim() || props.attachments?.length) && !props.editBusy && props.onSubmitEdit?.(props.index, draft.trim())
              }
              placeholder="Edit your message…"
              accessibilityLabel="Edit message"
            />
            {props.replacesLater ? (
              <Notice tone="info" text="Resending replaces the messages after this one with a new reply." />
            ) : null}
            <View style={[s.row, { justifyContent: "flex-end" }]}>
              <Button label="Cancel" tone="ghost" onPress={() => (setDraft(props.text), props.onCancelEdit?.())} />
              <Button
                label="Resend"
                tone="primary"
                icon="Send"
                busy={props.editBusy}
                disabled={!draft.trim() && !props.attachments?.length}
                onPress={() => props.onSubmitEdit?.(props.index, draft.trim())}
              />
            </View>
          </View>
        ) : user ? (
          props.text ? (
            <Text style={s.text} selectable>
              {props.text}
            </Text>
          ) : null
        ) : props.text ? (
          <ReplyBody text={props.text} agentId={props.replyAgentId} onOpenAgent={props.onOpenAgent} />
        ) : null}
        {props.error ? <Notice tone={props.error === "Stopped" ? "info" : "danger"} text={props.error} /> : null}
      </View>
      {!props.editing && (props.text || props.canEdit) ? (
        <View style={[s.row, { gap: 0, alignSelf: user ? "flex-end" : "flex-start" }]}>
          {props.text && props.onCopyText ? (
            <Button
              label="Copy"
              tone="ghost"
              icon="Copy"
              onPress={() => props.onCopyText?.(props.text)}
              accessibilityLabel={user ? "Copy message" : "Copy reply"}
            />
          ) : null}
          {props.canEdit ? (
            <Button label="Edit" tone="ghost" icon="Pencil" onPress={() => props.onStartEdit?.(props.index)} accessibilityLabel="Edit message" />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

/** An attachment shown inside a sent message, like the main chat: the picture itself, or a file tile. */
function SentAttachment({ chatId, attachment }: { chatId: string; attachment: AttachmentRef }) {
  const s = useStyles();
  const readFile = useRpc(sideFile);
  const image = attachment.kind === "image";
  const content = useQuery({
    queryKey: ["side-file", chatId, attachment.file],
    queryFn: () => readFile({ chatId, file: attachment.file }),
    enabled: image,
    staleTime: Infinity,
  });
  if (image && content.data) {
    return (
      <Image
        accessibilityLabel={attachment.name}
        source={{ uri: `data:${content.data.mimeType};base64,${content.data.data}` }}
        style={{ width: 160, height: 120, borderRadius: 8, borderWidth: 1, borderColor: s.c.border, backgroundColor: s.c.surface1 }}
        resizeMode="cover"
      />
    );
  }
  return (
    <View
      accessible
      accessibilityLabel={attachment.name}
      style={[
        s.row,
        {
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: s.c.border,
          backgroundColor: s.c.surface1,
          maxWidth: 220,
        },
      ]}
    >
      <Icon name={image ? "Image" : "FileText"} size={14} color={s.c.foregroundMuted} />
      <Text style={{ color: s.c.foreground, fontSize: 12, flexShrink: 1 }} numberOfLines={1}>
        {content.isError ? `${attachment.name} (unavailable)` : attachment.name}
      </Text>
    </View>
  );
}

/**
 * A reply as Markdown, with any interactive-card blocks replaced by a placeholder. Only Paseo's main
 * chat view can draw those cards, so Open shows the hidden agent that wrote the reply in its own tab.
 */
function ReplyBody({ text, agentId, onOpenAgent }: { text: string; agentId?: string; onOpenAgent?: (agentId: string) => void }) {
  const s = useStyles();
  const parts = splitCards(text);
  if (!parts.some((part) => part.kind === "card")) return <Markdown>{text}</Markdown>;
  return (
    <View style={{ gap: 6 }}>
      {parts.map((part, i) =>
        part.kind === "text" ? (
          <Markdown key={i}>{part.text}</Markdown>
        ) : (
          <View key={i} style={[s.card, { flexDirection: "row", alignItems: "center", gap: 8 }]} accessibilityRole="summary">
            <Icon name="LayoutDashboard" size={16} color={s.c.foregroundMuted} />
            <Text style={[s.muted, { flex: 1 }]}>Interactive card. The side-chat panel can't draw it; open the reply to see it.</Text>
            {agentId && onOpenAgent ? <Button label="Open" icon="ExternalLink" onPress={() => onOpenAgent(agentId)} /> : null}
          </View>
        ),
      )}
    </View>
  );
}

/**
 * Follows the hidden agent's running turn directly via pushed `agent_stream` deltas batched to
 * requestAnimationFrame (~16 ms, zero refetch loops or polling intervals). Fetches once on mount
 * to hydrate mid-turn openings or on reconnect.
 */
function LiveReply({ tempAgentId, onOpenAgent }: { tempAgentId: string | null; onOpenAgent?: (agentId: string) => void }) {
  const s = useStyles();
  const paseo = usePaseo();
  const [live, setLive] = useState<LiveView>({ text: "", tools: [], thinking: true, done: false, permissions: [] });
  const [answering, setAnswering] = useState(false);

  useEffect(() => {
    if (!tempAgentId) {
      setLive({ text: "", tools: [], thinking: true, done: false, permissions: [] });
      return;
    }
    const handle = paseo.agents.ref(tempAgentId);
    const stream = createLiveStreamState(handle.pendingPermissions ?? undefined);
    setLive(snapshotLiveView(stream));
    let disposed = false;

    const batcher = createFrameBatcher(() => {
      if (!disposed) setLive(snapshotLiveView(stream));
    });

    const pull = async () => {
      try {
        const page = await handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 1, wholeTurns: true });
        if (disposed) return;
        hydrateLiveFromTimeline(stream, page.entries, handle.pendingPermissions ?? undefined);
        batcher.schedule();
      } catch {
        // Live stream events or fallback timer handle recovery.
      }
    };

    const unsubscribe = handle.timeline.subscribe((ev) => {
      if (disposed) return;
      const inner = ev.event;
      if (inner.type === "replacement" || inner.type === "subscription_restored" || inner.type === "error") {
        void pull();
        return;
      }
      if (reduceLiveEvent(stream, inner)) batcher.schedule();
    });

    void pull();
    const safetyTimer = setTimeout(() => {
      if (!disposed && stream.streamEvents === 0 && !stream.done) void pull();
    }, 6000);

    return () => {
      disposed = true;
      batcher.cancel();
      clearTimeout(safetyTimer);
      unsubscribe();
    };
  }, [paseo, tempAgentId]);

  async function answer(requestId: string, behavior: "allow" | "deny") {
    if (!tempAgentId) return;
    setAnswering(true);
    try {
      await paseo.agents.ref(tempAgentId).respondToPermission({ requestId, response: { behavior } });
      setLive((v) => ({ ...v, permissions: v.permissions.filter((p) => p.id !== requestId) }));
    } finally {
      setAnswering(false);
    }
  }

  return (
    <View style={{ gap: 6 }} accessibilityLiveRegion="polite">
      {live.text ? (
        splitCards(live.text).some((part) => part.kind === "card") ? (
          <ReplyBody text={live.text} agentId={tempAgentId ?? undefined} onOpenAgent={onOpenAgent} />
        ) : (
          <StreamedText text={live.text} phase={live.done ? "complete" : "streaming"} selectable />
        )
      ) : null}
      <View style={s.row}>
        <Icon name="LoaderCircle" size={13} color={s.c.accent} />
        <Text style={s.muted}>
          {live.done ? "Finishing…" : live.thinking ? "Thinking…" : "Streaming…"}
          {live.tools.length
            ? ` · ${live.tools.length} tool call${live.tools.length === 1 ? "" : "s"} (${live.tools.slice(-3).join(", ")})`
            : ""}
        </Text>
      </View>
      {live.permissions.map((permission) => (
        <View key={permission.id} style={[s.card, { borderColor: s.c.statusWarning }]}>
          <Notice tone="warning" text={`The side agent asks permission: ${permission.title}`} />
          <View style={s.row}>
            <Button label="Allow" tone="primary" disabled={answering} onPress={() => void answer(permission.id, "allow")} />
            <Button label="Deny" tone="danger" disabled={answering} onPress={() => void answer(permission.id, "deny")} />
          </View>
        </View>
      ))}
    </View>
  );
}

function Promote({ chat, onDone }: { chat: SideChat; onDone: (agentId: string) => void }) {
  const s = useStyles();
  const promote = useRpc(sidePromote);
  const defaults = useDefaultLaunch(chat.parentAgentId);
  const [options, setOptions] = useState<LaunchOptions>({ ...defaults, model: chat.model, thinkingOptionId: chat.thinkingOptionId });
  const [prompt, setPrompt] = useState("");
  const promoting = useMutation({ mutationFn: () => promote({ id: chat.id, prompt, ...options }), onSuccess: (r) => onDone(r.agentId) });
  return (
    <View style={s.card}>
      <Text style={s.title}>Promote to a full session</Text>
      <Text style={s.muted}>Starts a visible agent that receives this side chat's transcript. It is recorded in the fork tree.</Text>
      <Field
        multiline
        value={prompt}
        onChangeText={setPrompt}
        label="Opening prompt"
        placeholder="Continue from the attached side chat."
      />
      <LaunchOptionsEditor sourceAgentId={chat.parentAgentId} value={options} onChange={setOptions} />
      <Button label="Promote" tone="primary" icon="ArrowUpRight" busy={promoting.isPending} onPress={() => promoting.mutate()} />
      {promoting.error ? <Notice tone="danger" text={errorText(promoting.error)} /> : null}
    </View>
  );
}
