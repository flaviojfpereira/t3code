import { useAtomValue } from "@effect/atom-react";
import {
  PROJECT_RULE_CODEX_OVERRIDE_NOTE,
  createProjectRuleEditor,
  formatHeadingOptionLabel,
  projectRuleRejectionLabel,
  projectRuleReviewLabel,
} from "@t3tools/client-runtime/project-rule";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { FieldRow } from "../settings/controls.tsx";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openTabDetail } from "../../navigation/rootNavigation.ts";
import type { DetailRoutes } from "../../routes.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, showToast } from "../../ui/uikit.ts";
import {
  useHardwareKeyboardCommand,
  type HardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands.ts";

const SHEET_HARDWARE_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = ["ruleSubmit", "ruleBack"];

export function useCanAddProjectRule(environmentId: EnvironmentId | null): boolean {
  const capable = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectFileWriteGuards === true,
  );
  const canWrite = useAtomValue(projectEnvironment.writeFile.permissionAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  return capable && canWrite && canRead;
}

export function ThreadProjectRuleSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadProjectRule"];
  const { environmentId, threadId } = params;
  const thread = useAtomValue(
    environmentThreadShells.threadWorkspaceAtom({ environmentId, threadId }),
  );
  const project = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId));
  const [pinnedContext] = useState(() => ({
    threadRef: { environmentId, threadId },
    environmentId,
    cwd: thread?.worktreePath ?? project?.workspaceRoot ?? "",
    environmentLabel:
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.label ??
      environmentId,
  }));
  const [editor] = useState(() =>
    createProjectRuleEditor(
      appAtomRegistry,
      projectEnvironment,
      serverEnvironment.configValueAtom(environmentId),
      pinnedContext,
    ),
  );
  const {
    loading,
    resolved,
    draft,
    saving,
    writeError,
    review,
    activeTarget,
    hostSupported,
    canReview,
    placementLabel,
    showingCreateOffer,
    showingEditor,
    step,
  } = useAtomValue(editor.view);
  const { updateDraft, enterReview, back } = editor;
  useEffect(() => {
    void editor.load();
  }, [editor]);

  const close = () => {
    if (!saving && navigation.isFocused()) navigation.goBack();
  };
  const handleSave = async () => {
    const saved = await editor.save();
    if (!saved) return;
    const { undo, path } = saved;
    const label = undo ? m(msg("Undo")) : m(msg("Open file"));
    const onPress = () => {
      if (!undo) {
        openTabDetail("Chats", "ThreadFile", { ...pinnedContext.threadRef, path });
        return;
      }
      void undo().then((error) => {
        if (error) alert(m(msg("Could not undo rule")), m(error));
      });
    };
    const dispose = showToast({
      message: m(saved.title),
      actionTitle: label,
      onAction: onPress,
      onDismiss: () => {},
    });
    setTimeout(dispose, 6000);
    if (navigation.isFocused()) navigation.goBack();
  };
  useHardwareKeyboardCommand(SHEET_HARDWARE_COMMANDS, (command) => {
    if (command === "ruleSubmit") {
      if (review) void handleSave();
      else if (canReview) enterReview();
    } else if (command === "ruleBack") {
      if (review) back();
      else close();
    } else return false;
    return true;
  });
  return (
    <ScrollPage
      gap={14}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {pinnedContext ? (
        <View
          key="context"
          layout={{ gap: 2, padding: 12, borderWidth: 1 }}
          style={{
            background: theme.groupedCard,
            borderColor: theme.border,
            cornerRadius: 12,
          }}
        >
          <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
            {pinnedContext.environmentLabel}
          </Text>
          <Text fontSize={12} color={theme.secondary} numberOfLines={2}>
            {pinnedContext.cwd}
          </Text>
          {draft.createMode || activeTarget ? (
            <Text fontSize={12} color={theme.primary}>
              {draft.selectedPath ?? activeTarget?.relativePath ?? ""}
            </Text>
          ) : null}
        </View>
      ) : null}

      {loading ? (
        <View key="loading" layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <ActivityIndicator />
          <Text fontSize={14} color={theme.secondary}>
            {m(msg("Checking instruction files…"))}
          </Text>
        </View>
      ) : null}

      {resolved && !showingEditor && !showingCreateOffer ? (
        <Text>{m(msg("No writable rule file available"))}</Text>
      ) : null}
      {resolved?.hasNonEmptyAgentsOverride ? (
        <Text key="override" fontSize={12} color={theme.secondary} numberOfLines={0}>
          {m(PROJECT_RULE_CODEX_OVERRIDE_NOTE)}
        </Text>
      ) : null}

      {showingCreateOffer ? (
        <View key="create-offer" layout={{ gap: 10 }}>
          <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
            {m(msg("No project rule file was found in this checkout."))}
          </Text>
          <Button
            label={m(msg("Create AGENTS.md"))}
            tone="primary"
            fullWidth
            disabled={!hostSupported}
            onPress={() =>
              updateDraft((current) => ({
                ...current,
                createMode: true,
                selectedPath: "AGENTS.md",
                placement: { kind: "end" },
              }))
            }
          />
        </View>
      ) : null}

      {step === "compose" && showingEditor ? (
        <View key="compose" layout={{ gap: 12 }}>
          {!draft.createMode && resolved && resolved.targets.length > 1 ? (
            <GroupedSection>
              <Pressable
                onPress={async () => {
                  const index = await chooseOption(
                    m(msg("Choose rule file")),
                    resolved.targets.map((target) => ({
                      title: target.relativePath,
                      selected: target.relativePath === draft.selectedPath,
                    })),
                  );
                  const picked = resolved.targets[index];
                  if (picked) {
                    updateDraft((current) => ({
                      ...current,
                      selectedPath: picked.relativePath,
                      placement: { kind: "end" },
                    }));
                  }
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={12} color={theme.secondary}>
                    {m(msg("Rule file"))}
                  </Text>
                  <Text fontSize={14} color={theme.foreground}>
                    {draft.selectedPath ?? m(msg("Choose a rule file…"))}
                  </Text>
                </View>
                <Icon name="chevron.down" size={14} color={theme.iconMuted} />
              </Pressable>
            </GroupedSection>
          ) : null}

          {!draft.createMode && activeTarget ? (
            <GroupedSection>
              <Pressable
                onPress={async () => {
                  const options = [
                    { title: m(msg("At the end")), selected: draft.placement.kind === "end" },
                    ...activeTarget.headings.map((heading) => ({
                      title: formatHeadingOptionLabel(heading),
                      selected:
                        draft.placement.kind === "heading" &&
                        draft.placement.headingId === heading.id,
                    })),
                  ];
                  const index = await chooseOption(m(msg("Placement")), options);
                  if (index === 0) {
                    updateDraft((current) => ({ ...current, placement: { kind: "end" } }));
                  } else if (index > 0) {
                    const heading = activeTarget.headings[index - 1];
                    if (heading) {
                      updateDraft((current) => ({
                        ...current,
                        placement: { kind: "heading", headingId: heading.id },
                      }));
                    }
                  }
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={12} color={theme.secondary}>
                    {m(msg("Placement"))}
                  </Text>
                  <Text fontSize={14} color={theme.foreground} numberOfLines={2}>
                    {placementLabel ?? m(msg("At the end"))}
                  </Text>
                </View>
                <Icon name="chevron.down" size={14} color={theme.iconMuted} />
              </Pressable>
            </GroupedSection>
          ) : null}

          <GroupedSection>
            <FieldRow
              autoFocus
              multiline
              placeholder={m(msg("Write or paste a rule in Markdown…"))}
              defaultValue={draft.ruleText}
              onChange={(ruleText) => updateDraft((current) => ({ ...current, ruleText }))}
            />
          </GroupedSection>
        </View>
      ) : null}

      {step === "review" && review !== null ? (
        <View key="review" layout={{ gap: 8 }}>
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {projectRuleReviewLabel(review, m)}
          </Text>
          <View
            layout={{ borderWidth: 1, paddingTop: 6, paddingBottom: 6 }}
            style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 12 }}
          >
            {review.diffLines.map((line) => (
              <View
                key={line.lineNumber}
                layout={{
                  flexDirection: "row",
                  paddingLeft: 10,
                  paddingRight: 10,
                  paddingTop: 2,
                  paddingBottom: 2,
                }}
              >
                <Text fontSize={12} color={theme.secondary} layout={{ width: 32 }}>
                  {String(line.lineNumber)}
                </Text>
                <Text
                  fontSize={12}
                  color={line.kind === "add" ? theme.done : theme.secondary}
                  layout={{ width: 14 }}
                >
                  {line.kind === "add" ? "+" : " "}
                </Text>
                <Text
                  fontSize={12}
                  color={line.kind === "add" ? theme.done : theme.foreground}
                  layout={{ flex: 1 }}
                  numberOfLines={0}
                >
                  {line.text}
                </Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {!loading &&
      resolved &&
      (resolved.skippedSymlinks.length > 0 || resolved.rejectedTargets.length > 0) ? (
        <View key="notes" layout={{ gap: 4 }}>
          {resolved.skippedSymlinks.map((symlinkPath) => (
            <Text
              key={`symlink:${symlinkPath}`}
              fontSize={12}
              color={theme.secondary}
              numberOfLines={0}
            >
              {m(msg`Skipped ${{ path: symlinkPath }} (symbolic link).`)}
            </Text>
          ))}
          {resolved.rejectedTargets.map((rejected) => (
            <Text
              key={`rejected:${rejected.relativePath}`}
              fontSize={12}
              color={theme.secondary}
              numberOfLines={0}
            >
              {`${rejected.relativePath}: ${m(projectRuleRejectionLabel(rejected.reason))}`}
            </Text>
          ))}
        </View>
      ) : null}

      {writeError !== null ? (
        <View key="error" layout={{ gap: 8 }}>
          <Text fontSize={13} color={theme.danger} numberOfLines={0}>
            {m(writeError)}
          </Text>

          <Button label={m(msg("Reload file"))} compact onPress={() => void editor.load()} />
        </View>
      ) : null}

      {step === "review" ? (
        <View key="review-actions" layout={{ flexDirection: "row", gap: 10 }}>
          <View layout={{ flex: 1 }}>
            <Button label={m(msg("Back"))} fullWidth disabled={saving} onPress={back} />
          </View>
          <View layout={{ flex: 1 }}>
            <Button
              label={
                saving
                  ? m(msg("Saving…"))
                  : review?.mode === "create"
                    ? m(msg("Create AGENTS.md"))
                    : m(msg("Save"))
              }
              tone="primary"
              fullWidth
              disabled={saving || !hostSupported || review === null}
              onPress={() => void handleSave()}
            />
          </View>
        </View>
      ) : showingEditor ? (
        <Button
          key="compose-action"
          label={m(msg("Review"))}
          tone="primary"
          fullWidth
          disabled={!canReview}
          onPress={enterReview}
        />
      ) : null}
    </ScrollPage>
  );
}
