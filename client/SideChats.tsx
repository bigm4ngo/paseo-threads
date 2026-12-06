import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, StreamedText, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useRef, useState } from "react";
import { Image, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import {
  sideCreate,
  sideDelete,
  sideEdit,
  sideFile,
  sideList,
  sideRefresh,
  sidePromote,
  sideSend,
  sideStop,
  sideUpdate,
  threadsSettings,
  type AttachmentRef,
  type SideChat,
  type SideMode,
} from "../shared/contracts";
import { contextMarker, groupChats } from "../shared/context";
import { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, isImageType } from "../shared/files";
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
  adviceLabel,
  Notice,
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

export function SideChats(props: {
  agentId: string;
  navigation: PluginAgentPanelProps["navigation"];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const s = useStyles();
  const list = useRpc(sideList);
  const create = useRpc(sideCreate);
  const [newMode, setNewMode] = useState<SideMode>("advice");
  const catalog = useCatalog();
  const parentModel = useDefaultLaunch(props.agentId);
  const configured = useSettings(threadsSettings);
  const sideModel = configured.status === "ready" ? configured.values.sideModel : "";
  // Mirrors the server's default when the user picks nothing: the settings model, else the main chat's.
  const defaultModel = sideModel
    ? { model: sideModel, thinking: configured.status === "ready" ? configured.values.sideThinkingOptionId || null : null }
    : { model: parentModel.model, thinking: parentModel.thinkingOptionId };
  const [newModel, setNewModel] = useState<{ model: string; thinking: string | null } | null>(null);
  const [question, setQuestion] = useState("");
  const [newFiles, setNewFiles] = useState<PickedFile[]>([]);
  const chats = useQuery({ queryKey: ["side", props.agentId], queryFn: () => list({ parentAgentId: props.agentId }) });
  const creating = useMutation({
    mutationFn: (q: string | undefined) =>
      create({
        parentAgentId: props.agentId,
        mode: newMode,
        question: q,
        files: q === undefined ? undefined : newFiles.map(toWire),
        ...(newModel ? { model: newModel.model, thinkingOptionId: newModel.thinking } : {}),
      }),
    onSuccess: ({ chat }) => {
      setQuestion("");
      setNewFiles([]);
      props.onSelect(chat.id);
      void chats.refetch();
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
        />
      ) : (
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
              model={(newModel ?? defaultModel).model}
              thinking={(newModel ?? defaultModel).thinking}
              onChange={(model, thinking) => setNewModel({ model, thinking })}
            />
            {newMode === "advice" && adviceLabel(catalog.data, (newModel ?? defaultModel).model) !== "Advice, read-only" ? (
              <Notice tone="warning" text={adviceLabel(catalog.data, (newModel ?? defaultModel).model)} />
            ) : null}
            <AttachedFiles files={newFiles} onChange={setNewFiles} />
            <ChatInput
              value={question}
              onChangeText={setQuestion}
              onSubmit={() => (question.trim() || newFiles.length) && !creating.isPending && creating.mutate(question.trim())}
              placeholder="Ask a side question without touching the main session…"
              accessibilityLabel="Side question"
              onPasteFiles={(pasted) => setNewFiles((prev) => [...prev, ...pasted])}
            />
            <View style={s.row}>
              <Button
                label="Ask"
                tone="primary"
                icon="Send"
                busy={creating.isPending}
                disabled={!question.trim() && !newFiles.length}
                onPress={() => creating.mutate(question.trim())}
              />
              <AttachButton files={newFiles} onChange={setNewFiles} />
              <Button label="Empty chat" onPress={() => creating.mutate(undefined)} disabled={creating.isPending} />
            </View>
            {creating.error ? <Notice tone="danger" text={errorText(creating.error)} /> : null}
          </View>
        </ScrollView>
      )}
    </View>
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
}: {
  chat: SideChat;
  currentTurn: number | null;
  navigation: PluginAgentPanelProps["navigation"];
  onDeleted: () => void;
}) {
  const s = useStyles();
  const toast = useToast();
  const catalog = useCatalog();
  const send = useRpc(sideSend);
  const stop = useRpc(sideStop);
  const update = useRpc(sideUpdate);
  const remove = useRpc(sideDelete);
  const [draft, setDraft] = useState("");
  const [panel, setPanel] = useState<Panel>("none");
  const scroller = useRef<NativeScrollView>(null);
  // Follow new content only while the reader is already at the bottom, like the main chat.
  const atBottom = useRef(true);
  const busy = chat.pending.length > 0;
  // Forms open at the top of the message area, so bring them into view.
  const openPanel = (next: Panel) => {
    setPanel(panel === next ? "none" : next);
    if (panel !== next) scroller.current?.scrollTo({ y: 0, animated: true });
  };

  const [files, setFiles] = useState<PickedFile[]>([]);
  const sending = useMutation({
    mutationFn: (text: string) => send({ id: chat.id, text, files: files.map(toWire) }),
    onSuccess: () => (setDraft(""), setFiles([])),
  });
  const stopping = useMutation({ mutationFn: () => stop({ id: chat.id }) });
  const updating = useMutation({ mutationFn: (patch: Parameters<typeof update>[0]) => update(patch) });
  const deleting = useMutation({ mutationFn: () => remove({ id: chat.id }), onSuccess: onDeleted });
  const resend = useRpc(sideEdit);
  const refresh = useRpc(sideRefresh);
  const refreshing = useMutation({ mutationFn: () => refresh({ id: chat.id }) });
  const markersAt = (index: number) => (chat.contextLog ?? []).filter((copy) => copy.atMessage === index);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const editing = useMutation({
    mutationFn: ({ index, text }: { index: number; text: string }) => resend({ id: chat.id, index, text }),
    onSuccess: () => setEditingIndex(null),
  });
  const lastUserIndex = chat.messages.map((m) => m.role).lastIndexOf("user");

  const submit = () => {
    if (!draft.trim() && !files.length) return;
    atBottom.current = true; // show the reply to what was just sent
    sending.mutate(draft.trim());
  };
  const error = sending.error ?? stopping.error ?? updating.error ?? deleting.error ?? editing.error ?? refreshing.error;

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
        // Never while a form is open at the top or a message is being edited, so the view stays put.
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
            role={message.role}
            text={message.text}
            error={message.error}
            chatId={chat.id}
            attachments={message.attachments}
            onCopy={() => void copyText(message.text).then(() => toast.show("Copied"), () => toast.error("Could not copy."))}
            edit={
              message.role === "user" && !busy
                ? {
                    editing: editingIndex === index,
                    replacesLater: index !== lastUserIndex,
                    busy: editing.isPending,
                    start: () => setEditingIndex(index),
                    cancel: () => setEditingIndex(null),
                    submit: (text) => {
                      atBottom.current = true;
                      editing.mutate({ index, text });
                    },
                  }
                : undefined
            }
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
                role="user"
                text={text}
                chatId={chat.id}
                attachments={chat.pendingFiles?.[index]}
                onCopy={() => void copyText(text).then(() => toast.show("Copied"), () => toast.error("Could not copy."))}
              />
            ))}
            <LiveReply tempAgentId={chat.tempAgentId} />
          </>
        ) : null}
      </ScrollView>

      {/* Merge back, Promote and Delete get the full height; the composer returns when they close. */}
      {panel === "none" ? (
      <View style={[s.card, { margin: s.pad, marginTop: 0 }]}>
        <AttachedFiles files={files} onChange={setFiles} />
        <ChatInput
          value={draft}
          onChangeText={setDraft}
          onSubmit={() => !sending.isPending && submit()}
          placeholder={busy ? "Steer the running reply…" : "Ask a follow-up…"}
          accessibilityLabel="Side chat message"
          onPasteFiles={(pasted) => setFiles((prev) => [...prev, ...pasted])}
        />
        {/* Like the main composer's selector: applies from the next message, which starts a fresh side agent with this transcript. */}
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
      ) : null}
    </View>
  );
}

function Message(props: {
  role: "user" | "assistant";
  text: string;
  error?: string;
  onCopy?: () => void;
  chatId?: string;
  attachments?: AttachmentRef[];
  /** Present when this sent message can be edited (no reply running). */
  edit?: {
    editing: boolean;
    replacesLater: boolean;
    busy: boolean;
    start: () => void;
    cancel: () => void;
    submit: (text: string) => void;
  };
}) {
  const s = useStyles();
  const user = props.role === "user";
  const [draft, setDraft] = useState(props.text);
  const edit = props.edit;
  const bubble = user && !edit?.editing; // an open editor uses the full width of the panel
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
        {edit?.editing ? (
          <View style={{ gap: 6 }}>
            <ChatInput
              value={draft}
              onChangeText={setDraft}
              onSubmit={() => (draft.trim() || props.attachments?.length) && !edit.busy && edit.submit(draft.trim())}
              placeholder="Edit your message…"
              accessibilityLabel="Edit message"
            />
            {edit.replacesLater ? (
              <Notice tone="info" text="Resending replaces the messages after this one with a new reply." />
            ) : null}
            <View style={[s.row, { justifyContent: "flex-end" }]}>
              <Button label="Cancel" tone="ghost" onPress={() => (setDraft(props.text), edit.cancel())} />
              <Button
                label="Resend"
                tone="primary"
                icon="Send"
                busy={edit.busy}
                disabled={!draft.trim() && !props.attachments?.length}
                onPress={() => edit.submit(draft.trim())}
              />
            </View>
          </View>
        ) : user ? (
          props.text ? <Text style={s.text} selectable>{props.text}</Text> : null
        ) : props.text ? (
          <Markdown>{props.text}</Markdown>
        ) : null}
        {props.error ? <Notice tone={props.error === "Stopped" ? "info" : "danger"} text={props.error} /> : null}
      </View>
      {!edit?.editing && (props.text || edit) ? (
        <View style={[s.row, { gap: 0, alignSelf: user ? "flex-end" : "flex-start" }]}>
          {props.text && props.onCopy ? (
            <Button label="Copy" tone="ghost" icon="Copy" onPress={props.onCopy} accessibilityLabel={user ? "Copy message" : "Copy reply"} />
          ) : null}
          {edit ? <Button label="Edit" tone="ghost" icon="Pencil" onPress={edit.start} accessibilityLabel="Edit message" /> : null}
        </View>
      ) : null}
    </View>
  );
}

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
      style={[s.row, { gap: 6, paddingHorizontal: 8, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: s.c.border, backgroundColor: s.c.surface1, maxWidth: 220 }]}
    >
      <Icon name={image ? "Image" : "FileText"} size={14} color={s.c.foregroundMuted} />
      <Text style={{ color: s.c.foreground, fontSize: 12, flexShrink: 1 }} numberOfLines={1}>
        {content.isError ? `${attachment.name} (unavailable)` : attachment.name}
      </Text>
    </View>
  );
}

interface Live {
  text: string;
  tools: string[];
  thinking: boolean;
  permissions: { id: string; title: string }[];
}

/** Follows the hidden agent's running turn: refetches on every timeline event, with a slow poll as a safety net. */
function LiveReply({ tempAgentId }: { tempAgentId: string | null }) {
  const s = useStyles();
  const paseo = usePaseo();
  const [live, setLive] = useState<Live>({ text: "", tools: [], thinking: true, permissions: [] });
  const [answering, setAnswering] = useState(false);

  useEffect(() => {
    if (!tempAgentId) return;
    const handle = paseo.agents.ref(tempAgentId);
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pull = async () => {
      try {
        const page = await handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 1, wholeTurns: true });
        const items = page.entries.map((entry) => entry.item);
        const lastUser = items.map((i) => i.type).lastIndexOf("user_message");
        const turn = items.slice(lastUser + 1);
        const text = turn.flatMap((i) => (i.type === "assistant_message" ? [i.text] : [])).join("\n\n");
        const tools = turn.flatMap((i) => (i.type === "tool_call" ? [i.name] : []));
        const pending = handle.pendingPermissions ?? [];
        if (!disposed) {
          setLive({
            text,
            tools,
            thinking: !text,
            permissions: pending.map((p) => ({ id: p.id, title: p.title ?? p.name ?? p.kind })),
          });
        }
      } catch {
        // The next event or poll retries.
      }
    };
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void pull();
      }, 200);
    };
    const unsubscribe = handle.timeline.subscribe(schedule);
    const poll = setInterval(() => void pull(), 2500);
    void pull();
    return () => {
      disposed = true;
      unsubscribe();
      clearInterval(poll);
      if (timer) clearTimeout(timer);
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
      {live.text ? <StreamedText text={live.text} phase="streaming" selectable /> : null}
      <View style={s.row}>
        <Icon name="LoaderCircle" size={13} color={s.c.accent} />
        <Text style={s.muted}>
          {live.thinking ? "Thinking…" : "Streaming…"}
          {live.tools.length ? ` · ${live.tools.length} tool call${live.tools.length === 1 ? "" : "s"} (${live.tools.slice(-3).join(", ")})` : ""}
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
