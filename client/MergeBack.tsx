import { useComposers, useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { distill, mergeMark, mergePrepare, mergeSend, type MergeSource } from "../shared/contracts";
import { Button, Choice, Field, Notice, errorText, useStyles } from "./ui";

/** Edit or AI-distill findings, then insert them into the parent's draft, send them, or copy them. */
export function MergeBack({ source, onClose }: { source: MergeSource; onClose: () => void }) {
  const s = useStyles();
  const toast = useToast();
  const prepare = useRpc(mergePrepare);
  const runDistill = useRpc(distill);
  const send = useRpc(mergeSend);
  const markMerged = useRpc(mergeMark);
  const [text, setText] = useState("");
  const [edited, setEdited] = useState(false);
  const [behavior, setBehavior] = useState<"queue" | "steer">("queue");

  useEffect(() => setEdited(false), [source.kind, source.id]);

  const prepared = useQuery({
    queryKey: ["merge-prepare", source.kind, source.id],
    queryFn: () => prepare({ source }),
    staleTime: Infinity,
  });
  useEffect(() => {
    if (prepared.data && !edited) setText(prepared.data.text);
  }, [prepared.data, edited]);
  const parentAgentId = prepared.data?.parentAgentId ?? "";
  const [composer] = useComposers({ agentId: parentAgentId });

  const distilling = useMutation({
    mutationFn: () => runDistill({ workspaceAgentId: parentAgentId, purpose: "merge-back", text }),
    onSuccess: (result) => (setText(result.text), setEdited(true)),
  });
  const sending = useMutation({
    mutationFn: () => send({ source, text, behavior }),
    onSuccess: ({ queued }) => {
      toast.show(queued ? "Queued for the parent's next turn" : "Sent to the parent", { variant: "success" });
      onClose();
    },
  });

  async function insert() {
    try {
      if (!composer) throw new Error("the parent agent's composer is not available here");
      const separator = composer.prompt.trim() ? "\n\n" : "";
      composer.insertText(`${separator}${text}`);
    } catch (error) {
      // Never leave the user with nothing: fall back to the clipboard and say why.
      const reason = errorText(error);
      await copyText(text).then(
        () => toast.error(`Couldn't insert into the parent's draft (${reason}). The findings are copied; paste them into its composer.`),
        () => toast.error(`Couldn't insert into the parent's draft: ${reason}`),
      );
      return;
    }
    toast.show("Inserted into the parent's draft", { variant: "success" });
    try {
      await markMerged({ source });
    } catch (e) {
      toast.error(errorText(e));
    }
    onClose();
    await composer.focus().catch(() => undefined);
  }

  async function copy() {
    try {
      await copyText(text);
      await markMerged({ source });
      toast.show("Copied", { variant: "success" });
    } catch {
      toast.error("Could not copy. Select the text and use Copy.");
    }
  }

  const empty = !text.trim();
  const error = prepared.error ?? distilling.error ?? sending.error;
  return (
    <View style={s.card}>
      <View style={s.row}>
        <Text style={[s.title, { flex: 1 }]}>Merge back to parent</Text>
        <Button label="Close" tone="ghost" icon="X" onPress={onClose} />
      </View>
      {prepared.isLoading ? <Text style={s.muted}>Gathering findings…</Text> : null}
      <Field
        multiline
        value={text}
        onChangeText={(v) => (setText(v), setEdited(true))}
        placeholder="Review or edit the findings to send back to the parent…"
        accessibilityLabel="Findings to merge back"
        style={{ minHeight: s.compact ? 140 : 200 }}
      />
      <View style={s.row}>
        <Button
          label={distilling.isPending ? "Distilling" : "AI Distill"}
          icon="Sparkles"
          busy={distilling.isPending}
          disabled={empty || !parentAgentId}
          onPress={() => distilling.mutate()}
        />
        <Button label="Copy" icon="Copy" disabled={empty} onPress={() => void copy()} />
        <Button label="Insert into draft" icon="TextCursorInput" disabled={empty} onPress={() => void insert()} />
      </View>
      <Choice
        label="Send behavior"
        value={behavior}
        options={[
          { value: "queue", label: "Queue after current turn" },
          { value: "steer", label: "Steer the running turn" },
        ]}
        onChange={setBehavior}
      />
      <Button
        label="Send to parent"
        tone="primary"
        icon="Send"
        busy={sending.isPending}
        disabled={empty || !parentAgentId}
        onPress={() => sending.mutate()}
      />
      {error ? <Notice tone="danger" text={errorText(error)} /> : null}
    </View>
  );
}
