import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type NativeSyntheticEvent, type TextInputKeyPressEventData, type TextInputProps } from "react-native";
import { chatKeyAction, type ChatKey } from "../shared/keys";
import { agentGit, worktreeWarm } from "../shared/contracts";
import { filterModels } from "../shared/models";
import { readOnlyModeId } from "../shared/modes";
import { onPasteFiles, type PickedFile } from "./web";

export function makeStyles(theme: PluginTheme, compact: boolean) {
  const c = theme.colors;
  const pad = compact ? 10 : 14;
  return {
    c,
    compact,
    pad,
    root: { flex: 1, backgroundColor: c.surface0 },
    body: { padding: pad, gap: compact ? 10 : 12 },
    card: { backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: 10, padding: pad, gap: 8 },
    row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, flexWrap: "wrap" as const },
    title: { color: c.foreground, fontSize: compact ? 15 : 16, fontWeight: "600" as const },
    text: { color: c.foreground, fontSize: 14, lineHeight: 20 },
    muted: { color: c.foregroundMuted, fontSize: 12, lineHeight: 17 },
    label: { color: c.foregroundMuted, fontSize: 11, fontWeight: "600" as const, textTransform: "uppercase" as const, letterSpacing: 0.5 },
    input: {
      color: c.foreground,
      backgroundColor: c.surface2,
      borderColor: c.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 8,
      fontSize: 14,
      minHeight: 40,
    },
  };
}
export type Styles = ReturnType<typeof makeStyles>;

const StylesContext = createContext<Styles | null>(null);
export function StylesProvider({ theme, compact, children }: { theme: PluginTheme; compact: boolean; children: ReactNode }) {
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  return <StylesContext.Provider value={styles}>{children}</StylesContext.Provider>;
}
export function useStyles(): Styles {
  const styles = useContext(StylesContext);
  if (!styles) throw new Error("StylesProvider is missing");
  return styles;
}

type Tone = "primary" | "default" | "danger" | "ghost";

export function Button(props: {
  label: string;
  onPress: () => void;
  tone?: Tone;
  icon?: string;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
}) {
  const s = useStyles();
  const tone = props.tone ?? "default";
  const disabled = props.disabled || props.busy;
  const bg = tone === "primary" ? s.c.accent : tone === "ghost" ? "transparent" : s.c.surface2;
  const fg = tone === "primary" ? s.c.accentForeground : tone === "danger" ? s.c.statusDanger : s.c.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: Boolean(disabled), busy: Boolean(props.busy) }}
      disabled={disabled}
      onPress={props.onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: s.compact ? 6 : 7,
        borderRadius: 8,
        backgroundColor: bg,
        borderWidth: tone === "ghost" ? 0 : 1,
        borderColor: tone === "primary" ? s.c.accent : s.c.border,
        opacity: disabled ? 0.5 : pressed ? 0.75 : 1,
      })}
    >
      {props.icon ? <Icon name={props.icon} size={14} color={fg} /> : null}
      <Text style={{ color: fg, fontSize: 13, fontWeight: "500" }}>{props.busy ? `${props.label}…` : props.label}</Text>
    </Pressable>
  );
}

/** A row of mutually exclusive choices. */
export function Choice<T extends string>(props: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
  label?: string;
}) {
  const s = useStyles();
  return (
    <View style={{ gap: 4 }}>
      {props.label ? <Text style={s.label}>{props.label}</Text> : null}
      <View style={s.row} accessibilityRole="radiogroup">
        {props.options.map((option) => {
          const selected = option.value === props.value;
          return (
            <Pressable
              key={option.value}
              accessibilityRole="radio"
              accessibilityState={{ selected, disabled: Boolean(props.disabled) }}
              disabled={props.disabled}
              onPress={() => props.onChange(option.value)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: selected ? s.c.accent : s.c.border,
                backgroundColor: selected ? s.c.accent : s.c.surface2,
                opacity: props.disabled ? 0.5 : 1,
              }}
            >
              <Text style={{ color: selected ? s.c.accentForeground : s.c.foreground, fontSize: 12 }}>{option.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function Field(props: TextInputProps & { label?: string }) {
  const s = useStyles();
  const { label, style, ...rest } = props;
  return (
    <View style={{ gap: 4 }}>
      {label ? <Text style={s.label}>{label}</Text> : null}
      <TextInput
        placeholderTextColor={s.c.foregroundMuted}
        accessibilityLabel={label ?? props.placeholder}
        {...rest}
        style={[s.input, props.multiline ? { minHeight: 80, textAlignVertical: "top" } : null, style]}
      />
    </View>
  );
}

/**
 * A multiline message box that behaves like the main chat composer on desktop and web:
 * Enter sends, Ctrl/Cmd+Enter (or Shift+Enter) inserts a new line. Phones keep Enter as a new line.
 */
export function ChatInput(props: {
  value: string;
  onChangeText: (text: string) => void;
  onSubmit: () => void;
  placeholder: string;
  accessibilityLabel: string;
  onFocus?: () => void;
  /** Desktop and web: receives images or files pasted into the box. */
  onPasteFiles?: (files: PickedFile[]) => void;
}) {
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [testId] = useState(() => `paseo-threads-input-${Math.random().toString(36).slice(2)}`);
  const toast = useToast();
  const pasteRef = useRef(props.onPasteFiles);
  pasteRef.current = props.onPasteFiles;
  useEffect(
    () => onPasteFiles(testId, (files) => pasteRef.current?.(files), (error) => toast.error(errorText(error))),
    [testId, toast],
  );
  // Set once to place the cursor after an inserted line break, then released so typing stays uncontrolled.
  const [cursor, setCursor] = useState<{ start: number; end: number } | undefined>();
  const onKeyPress = (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    // On web, nativeEvent is the DOM KeyboardEvent, so it carries the modifier keys.
    const action = chatKeyAction(event.nativeEvent as ChatKey, props.value, selection);
    if (action.kind === "ignore") return;
    event.preventDefault();
    if (action.kind === "send") return props.onSubmit();
    // Browsers do not add a line for Ctrl+Enter in a textarea, so insert it ourselves.
    props.onChangeText(action.value);
    setCursor({ start: action.cursor, end: action.cursor });
  };
  return (
    <Field
      multiline
      value={props.value}
      onChangeText={props.onChangeText}
      placeholder={props.placeholder}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={Platform.OS === "web" ? "Enter sends. Ctrl+Enter adds a new line. Paste images to attach them." : undefined}
      onFocus={props.onFocus}
      onKeyPress={Platform.OS === "web" ? onKeyPress : undefined}
      testID={testId}
      selection={cursor}
      onSelectionChange={(event) => {
        setSelection(event.nativeEvent.selection);
        setCursor(undefined);
      }}
    />
  );
}

export function Notice({ tone, text }: { tone: "warning" | "danger" | "info"; text: string }) {
  const s = useStyles();
  const color = tone === "danger" ? s.c.statusDanger : tone === "warning" ? s.c.statusWarning : s.c.foregroundMuted;
  return (
    <View style={{ flexDirection: "row", gap: 6, alignItems: "flex-start" }} accessibilityRole="alert">
      <Icon name={tone === "info" ? "Info" : "TriangleAlert"} size={14} color={color} />
      <Text style={{ color, fontSize: 12, lineHeight: 17, flex: 1 }}>{text}</Text>
    </View>
  );
}

export function Badge({ text, tone }: { text: string; tone?: "accent" | "success" | "warning" | "muted" }) {
  const s = useStyles();
  const color =
    tone === "success" ? s.c.statusSuccess : tone === "warning" ? s.c.statusWarning : tone === "accent" ? s.c.accent : s.c.foregroundMuted;
  return (
    <View style={{ borderColor: color, borderWidth: 1, borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1 }}>
      <Text style={{ color, fontSize: 10, fontWeight: "600" }}>{text}</Text>
    </View>
  );
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---------- model catalog ----------

export interface CatalogModel {
  value: string;
  label: string;
  provider: string;
  providerLabel: string;
  /** Whether the provider has a mode that blocks writes; Advice is instructions-only without one. */
  readOnly: boolean;
  thinking: { id: string; label: string }[];
}

/** Every model of every ready provider. Refetched when a picker opens, so newly added providers show up. */
export function useCatalog() {
  const paseo = usePaseo();
  return useQuery({
    queryKey: ["catalog"],
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    queryFn: async (): Promise<CatalogModel[]> => {
      const snapshot = await paseo.providers.snapshot();
      return snapshot.entries
        .filter((entry) => entry.status === "ready" && entry.enabled !== false)
        .flatMap((entry) =>
          (entry.models ?? []).map((model) => ({
            value: `${entry.provider}/${model.id}`,
            label: model.label ?? model.id,
            provider: entry.provider,
            providerLabel: entry.label ?? entry.provider,
            readOnly: readOnlyModeId(entry.modes) !== undefined,
            thinking: (model.thinkingOptions ?? []).map((o) => ({ id: o.id, label: o.label ?? o.id })),
          })),
        );
    },
  });
}

/** How Advice mode is enforced for a model, worded for the UI. */
export function adviceLabel(catalog: CatalogModel[] | undefined, value: string) {
  const found = catalog?.find((m) => m.value === value);
  if (!found || found.readOnly) return "Advice, read-only";
  return `Advice, not enforced: ${found.providerLabel} has no read-only mode, so the agent is only told not to change files`;
}

export function modelLabel(catalog: CatalogModel[] | undefined, value: string) {
  const found = catalog?.find((m) => m.value === value);
  return found ? `${found.providerLabel} · ${found.label}` : value;
}

const MAX_ROWS = 60;

/** Provider tabs, then a searchable model list, then thinking level. Collapsed until pressed. */
export function ModelPicker(props: {
  model: string;
  thinking: string | null;
  onChange: (model: string, thinking: string | null) => void;
  label?: string;
  disabled?: boolean;
  /** Offers an empty value with this label, e.g. "Same as the source agent". */
  emptyLabel?: string;
}) {
  const s = useStyles();
  const catalog = useCatalog();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<string | null>(null);
  const all = catalog.data ?? [];
  const current = all.find((m) => m.value === props.model);
  const providers = [...new Map(all.map((m) => [m.provider, m.providerLabel])).entries()].map(([value, label]) => ({
    value,
    label: `${label} (${all.filter((m) => m.provider === value).length})`,
  }));
  const provider = tab ?? current?.provider ?? providers[0]?.value ?? "";
  const searching = query.trim().length > 0;
  const matches = filterModels(all, provider, query);
  const shown = matches.slice(0, MAX_ROWS);
  const thinkingLabel = current?.thinking.find((t) => t.id === props.thinking)?.label;
  const summary = props.model ? modelLabel(all, props.model) : (props.emptyLabel ?? "Choose a model");
  const pick = (value: string, closes: boolean) => {
    props.onChange(value, null);
    if (closes) setOpen(false);
  };
  return (
    <View style={{ gap: 6 }}>
      {props.label ? <Text style={s.label}>{props.label}</Text> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Model: ${summary}. Change model`}
        accessibilityState={{ expanded: open, disabled: Boolean(props.disabled) }}
        disabled={props.disabled}
        onPress={() => {
          if (!open) void catalog.refetch();
          setOpen(!open);
        }}
        style={[s.input, { flexDirection: "row", alignItems: "center", gap: 6, opacity: props.disabled ? 0.5 : 1 }]}
      >
        <Icon name="Cpu" size={14} color={s.c.foregroundMuted} />
        <Text style={[s.text, { flex: 1 }]} numberOfLines={1}>
          {summary}
          {thinkingLabel ? ` · ${thinkingLabel}` : ""}
        </Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={s.c.foregroundMuted} />
      </Pressable>
      {open ? (
        <View style={[s.card, { padding: 8, gap: 6 }]}>
          {catalog.isLoading ? <Text style={s.muted}>Loading models…</Text> : null}
          {catalog.error ? <Notice tone="danger" text={errorText(catalog.error)} /> : null}
          {providers.length > 1 ? (
            <Choice value={provider} options={providers} onChange={(value) => (setTab(value), setQuery(""))} />
          ) : null}
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search this provider"
            placeholderTextColor={s.c.foregroundMuted}
            accessibilityLabel="Search this provider's models"
            autoFocus={!s.compact}
            style={[s.input, { minHeight: 34, paddingVertical: 5 }]}
          />
          {props.emptyLabel && !searching ? (
            <ModelRow label={props.emptyLabel} selected={!props.model} onPress={() => pick("", true)} />
          ) : null}
          {/* Bounded so an open list inside the pinned side-chat composer cannot push the messages away. */}
          <ScrollView style={{ maxHeight: 260 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {shown.map((model) => (
              <ModelRow
                key={model.value}
                label={model.label}
                selected={model.value === props.model}
                onPress={() => pick(model.value, !model.thinking.length)}
              />
            ))}
          </ScrollView>
          {shown.length < matches.length ? (
            <Text style={[s.muted, { paddingHorizontal: 8 }]}>
              Showing {shown.length} of {matches.length}. Type to narrow.
            </Text>
          ) : null}
          {!catalog.isLoading && matches.length === 0 ? <Text style={s.muted}>No models match.</Text> : null}
        </View>
      ) : null}
      {current?.thinking.length ? (
        <Choice
          label="Thinking"
          value={props.thinking ?? ""}
          options={[{ value: "", label: "Default" }, ...current.thinking.map((t) => ({ value: t.id, label: t.label }))]}
          onChange={(value) => props.onChange(props.model, value || null)}
          disabled={props.disabled}
        />
      ) : null}
    </View>
  );
}

function ModelRow(props: { label: string; detail?: string; selected: boolean; onPress: () => void }) {
  const s = useStyles();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      style={{ paddingVertical: 6, paddingHorizontal: 8, borderRadius: 6, backgroundColor: props.selected ? s.c.surface2 : "transparent" }}
    >
      <Text style={[s.text, { fontWeight: props.selected ? "600" : "400" }]}>{props.label}</Text>
      {props.detail ? <Text style={s.muted}>{props.detail}</Text> : null}
    </Pressable>
  );
}

// ---------- launch options shared by branch, promote and handoff ----------

export interface LaunchOptions {
  model: string;
  thinkingOptionId: string | null;
  workspaceMode: "same" | "worktree";
  allowWhileRunning: boolean;
  /** A repository to branch the worktree from, when the agent's own folder is not one. */
  repoPath?: string;
}

export function LaunchOptionsEditor(props: {
  sourceAgentId: string;
  value: LaunchOptions;
  onChange: (value: LaunchOptions) => void;
}) {
  const s = useStyles();
  const running = useAgent(props.sourceAgentId, (agent) => agent.status === "running");
  const latestRef = useRef({ value: props.value, onChange: props.onChange });
  latestRef.current = { value: props.value, onChange: props.onChange };
  const set = (patch: Partial<LaunchOptions>) => latestRef.current.onChange({ ...latestRef.current.value, ...patch });
  const readGit = useRpc(agentGit);
  const warmWorktree = useRpc(worktreeWarm);
  const git = useQuery({ queryKey: ["agent-git", props.sourceAgentId], queryFn: () => readGit({ agentId: props.sourceAgentId }) });
  const noRepo = git.data?.isRepo === false;
  const [acknowledged, setAcknowledged] = useState(false);
  const [customPath, setCustomPath] = useState("");
  const unlocked = noRepo && acknowledged;
  // A folder outside git can only get a worktree from a repository the user chose explicitly.
  useEffect(() => {
    if (noRepo && props.value.workspaceMode === "worktree" && !(unlocked && props.value.repoPath)) {
      latestRef.current.onChange({ ...latestRef.current.value, workspaceMode: "same" });
    }
  }, [noRepo, props.value.workspaceMode, props.value.repoPath, unlocked]);
  const lastWarmed = useRef<string | null>(null);
  useEffect(() => {
    if (props.value.workspaceMode !== "worktree") return;
    const repo = props.value.repoPath?.trim();
    if (!repo) return;
    const key = `${props.sourceAgentId}|${repo}`;
    if (lastWarmed.current === key) return;
    lastWarmed.current = key;
    void warmWorktree({ sourceAgentId: props.sourceAgentId, repoPath: repo }).catch(() => undefined);
  }, [props.sourceAgentId, props.value.workspaceMode, props.value.repoPath, warmWorktree]);
  const chooseRepo = (repoPath: string) => set({ repoPath, workspaceMode: "worktree" });
  return (
    <View style={{ gap: 10 }}>
      <ModelPicker
        label="Target model"
        model={props.value.model}
        thinking={props.value.thinkingOptionId}
        onChange={(model, thinkingOptionId) => set({ model, thinkingOptionId })}
      />
      <Choice
        label="Workspace"
        value={props.value.workspaceMode}
        options={[
          { value: "same", label: "Same workspace" },
          { value: "worktree", label: "New isolated git worktree" },
        ]}
        disabled={noRepo && !(unlocked && props.value.repoPath)}
        onChange={(workspaceMode) => set({ workspaceMode })}
      />
      {noRepo ? (
        <View style={{ gap: 8 }}>
          <Notice
            tone="info"
            text={`${git.data?.cwd ?? "This agent's folder"} is not a git repository, so it cannot get an isolated worktree of its own.`}
          />
          <Checkbox
            checked={acknowledged}
            label="Use another git repository for the worktree"
            onChange={(on) => {
              setAcknowledged(on);
              if (!on) set({ repoPath: undefined, workspaceMode: "same" });
            }}
          />
          {acknowledged ? (
            <View style={[s.card, { borderColor: s.c.statusWarning, gap: 8 }]}>
              <Notice
                tone="warning"
                text={
                  "Not recommended unless you know what you are doing. The fork opens as a tab here and works in a new git worktree " +
                  "of the chosen repository at its last commit, created inside this folder under .threads-worktrees/. " +
                  "Uncommitted changes in the repository are left out, and its edits stay in the worktree until you merge them back. " +
                  "Paseo can't lock an agent to a subfolder, so the fork is only told to stay inside the worktree."
                }
              />
              {git.data?.nearbyRepos.length ? <Text style={s.label}>Repositories in this folder</Text> : null}
              {git.data?.nearbyRepos.map((repo) => {
                const selected = props.value.repoPath === repo.path;
                return (
                  <Pressable
                    key={repo.path}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`Use ${repo.path}`}
                    onPress={() => chooseRepo(repo.path)}
                    style={{ paddingVertical: 6, paddingHorizontal: 8, borderRadius: 6, backgroundColor: selected ? s.c.surface2 : "transparent" }}
                  >
                    <Text style={[s.text, { fontWeight: selected ? "600" : "400" }]} numberOfLines={1}>
                      {repo.path.slice((git.data?.cwd.length ?? 0) + 1) || repo.path}
                    </Text>
                    {repo.branch ? <Text style={s.muted}>{repo.branch}</Text> : null}
                  </Pressable>
                );
              })}
              {git.data && !git.data.nearbyRepos.length ? <Text style={s.muted}>No git repositories found in this folder.</Text> : null}
              <Field
                label="Or another repository (absolute path)"
                value={customPath}
                onChangeText={setCustomPath}
                placeholder="/path/to/repository"
                autoCapitalize="none"
                autoCorrect={false}
                onSubmitEditing={() => customPath.trim() && chooseRepo(customPath.trim())}
              />
              <View style={s.row}>
                <Button label="Use this path" disabled={!customPath.trim()} onPress={() => chooseRepo(customPath.trim())} />
              </View>
              {props.value.repoPath ? <Text style={s.muted}>Worktree from: {props.value.repoPath}</Text> : null}
            </View>
          ) : null}
        </View>
      ) : null}
      <Text style={s.muted}>
        {props.value.workspaceMode === "same"
          ? "Shares this directory, including uncommitted edits. Best for a sequential baton pass."
          : "Branches from committed HEAD into a new worktree. Your checkout and its uncommitted edits stay untouched."}
      </Text>
      {props.value.workspaceMode === "same" && running ? (
        <View style={{ gap: 6 }}>
          <Notice tone="warning" text="The source agent is running in this directory. Two agents editing the same files can collide." />
          <Choice
            value={props.value.allowWhileRunning ? "yes" : "no"}
            options={[
              { value: "no", label: "Block while it runs" },
              { value: "yes", label: "Run both anyway" },
            ]}
            onChange={(v) => set({ allowWhileRunning: v === "yes" })}
          />
        </View>
      ) : null}
    </View>
  );
}

function Checkbox({ checked, label, onChange }: { checked: boolean; label: string; onChange: (checked: boolean) => void }) {
  const s = useStyles();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      accessibilityLabel={label}
      onPress={() => onChange(!checked)}
      style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      <View
        style={{
          width: 18,
          height: 18,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: checked ? s.c.accent : s.c.border,
          backgroundColor: checked ? s.c.accent : s.c.surface2,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {checked ? <Icon name="Check" size={12} color={s.c.accentForeground} /> : null}
      </View>
      <Text style={[s.text, { flexShrink: 1 }]}>{label}</Text>
    </Pressable>
  );
}

export function useDefaultLaunch(agentId: string): LaunchOptions {
  const agent = useAgent(agentId, (a) => ({ provider: a.provider, model: a.model, thinking: a.thinkingOptionId }));
  return {
    model: agent ? (agent.model ? `${agent.provider}/${agent.model}` : agent.provider) : "",
    thinkingOptionId: agent?.thinking ?? null,
    workspaceMode: "same",
    allowWhileRunning: false,
  };
}
