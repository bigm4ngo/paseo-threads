import { useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { threadsSettings, type ThreadsSettings } from "../shared/contracts";
import { ModelPicker, StylesProvider } from "./ui";

const CONTEXT = [0, 4, 8, 12, 20, 40].map((n) => ({ value: String(n), label: n ? `${n} messages` : "None" }));
const IDLE = [0, 5, 15, 30, 60, 240].map((n) => ({ value: String(n), label: n ? `After ${n} minutes` : "Never" }));

export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(threadsSettings);
  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready") {
    return <Text style={{ color: theme.colors.statusDanger }}>{String(settings.error ?? "Settings unavailable.")}</Text>;
  }
  const values = settings.values;
  const save = (patch: Partial<ThreadsSettings>) => void settings.save({ ...values, ...patch }, settings.revision);
  return (
    <>
      <SettingsSection title="Side chats">
        <SettingsCard>
          <SettingsSelect
            label="Context from the main session"
            hint="Recent messages a new side-chat agent receives."
            value={String(values.contextMessages)}
            options={CONTEXT}
            onValueChange={(v) => save({ contextMessages: Number(v) })}
          />
          <SettingsSelect
            label="Archive idle side-chat agents"
            hint="Transcripts stay; the agent wakes again on the next message."
            value={String(values.idleMinutes)}
            options={IDLE}
            onValueChange={(v) => save({ idleMinutes: Number(v) })}
          />
          <SettingsRow label="Default model" hint="New side chats start on this model. You can still switch per chat from the side-chat composer.">
            <StylesProvider theme={theme} compact={layout.compact}>
              <ModelPicker
                model={values.sideModel}
                thinking={values.sideThinkingOptionId || null}
                emptyLabel="Same as the main chat"
                onChange={(sideModel, thinking) => save({ sideModel, sideThinkingOptionId: thinking ?? "" })}
              />
            </StylesProvider>
          </SettingsRow>
          <SettingsSwitch
            label="Allow interactive cards in side chats"
            hint="Some plugins teach agents to answer with interactive cards that only the main chat view can draw. Off: side-chat agents follow only Threads' instructions and answer in plain text. On: they keep other plugins' instructions, and a card shows in the side chat as a placeholder with Open, which shows the reply in its own tab. Applies to side agents started after the change."
            value={values.sideInteractiveCards}
            onValueChange={(sideInteractiveCards) => save({ sideInteractiveCards })}
          />
          <SettingsSwitch
            label="Attach side-chat agents to their parent"
            hint="Archiving the parent agent then archives its side-chat agents too."
            value={values.attachToParent}
            onValueChange={(attachToParent) => save({ attachToParent })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Forks">
        <SettingsCard>
          <SettingsSwitch
            label="Hide Paseo's built-in Fork button"
            hint="Desktop and web only. Hides “Fork chat from here” under assistant turns so forks go through Threads and appear in the Fork Tree. Not available on iOS or Android."
            value={values.hideNativeFork}
            onValueChange={(hideNativeFork) => save({ hideNativeFork })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="AI Distill">
        <SettingsCard>
          <SettingsRow label="Model" hint="Used only by AI Distill, which condenses merge-back findings and handoff packets. Runs as a hidden helper agent in the provider's read-only mode, archived when it finishes. Providers without a read-only mode (such as Pi) are only told not to use tools.">
            <StylesProvider theme={theme} compact={layout.compact}>
              <ModelPicker
                model={values.distillModel}
                thinking={values.distillThinkingOptionId || null}
                emptyLabel="Same as the source agent"
                onChange={(distillModel, thinking) => save({ distillModel, distillThinkingOptionId: thinking ?? "" })}
              />
            </StylesProvider>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
