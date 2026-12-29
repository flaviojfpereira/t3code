import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  PROJECT_RULE_CODEX_OVERRIDE_NOTE,
  createProjectRuleEditor,
  formatHeadingOptionLabel,
  projectRuleRejectionLabel,
  projectRuleReviewLabel,
} from "@t3tools/client-runtime/project-rule";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Platform, Pressable, ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { Toast } from "../../components/ui/Toast";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProject } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import {
  useHardwareKeyboardCommand,
  type HardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands";

type ProjectRuleRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

const SHEET_HARDWARE_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = ["ruleSubmit", "ruleBack"];
const noticeAtom = Atom.make<{
  message: string;
  action: { label: string; onPress: () => void };
} | null>(null);
const dismissNotice = () => appAtomRegistry.set(noticeAtom, null);

export function ProjectRuleSavedToastOverlay() {
  const notice = useAtomValue(noticeAtom);
  const insets = useSafeAreaInsets();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the toast timeout when it is replaced or dismissed
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(dismissNotice, 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  if (!notice) return null;
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 16,
        right: 16,
        bottom: Math.max(insets.bottom, 16) + 12,
      }}
    >
      <Toast tone="success" {...notice} dismissMode="swipe" onDismiss={dismissNotice} />
    </View>
  );
}

export function useCanAddProjectRule(environmentId: EnvironmentId | null): boolean {
  const capable = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectFileWriteGuards === true,
  );
  const canWrite = useAtomValue(projectEnvironment.writeFile.permissionAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  return capable && canWrite && canRead;
}

export function ThreadProjectRuleSheet({ route }: StaticScreenProps<ProjectRuleRouteParams>) {
  const { environmentId, threadId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const thread = useAtomValue(
    environmentThreadShells.threadWorkspaceAtom({ environmentId, threadId }),
  );
  const project = useProject(thread ? scopeProjectRef(environmentId, thread.projectId) : null);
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read fresh instruction files from the pinned host on open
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
      dismissNotice();
      if (!undo) {
        navigation.navigate("ThreadFile", { ...pinnedContext.threadRef, path: [path] });
        return;
      }
      void undo().then((error) => {
        if (error) Dialog.alert(m(msg("Could not undo rule")), m(error));
      });
    };
    appAtomRegistry.set(noticeAtom, { message: m(saved.title), action: { label, onPress } });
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
  const title = review ? gt`Review project rule` : gt`Add project rule`;
  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) }}
      keyboardShouldPersistTaps="handled"
    >
      {pinnedContext ? (
        <View className="gap-0.5 rounded-xl border border-subtle-strong bg-subtle px-3 py-2.5">
          <Text className="text-xs font-t3-medium text-foreground">
            {pinnedContext.environmentLabel}
          </Text>
          <Text className="font-mono text-xs text-foreground-secondary" numberOfLines={2}>
            {pinnedContext.cwd}
          </Text>
          {draft.createMode || activeTarget ? (
            <Text className="font-mono text-xs text-primary">{draft.selectedPath}</Text>
          ) : null}
        </View>
      ) : null}

      {loading ? (
        <View className="flex-row items-center gap-2 py-6">
          <AppActivityIndicator size="small" />
          <Text className="text-sm text-foreground-secondary">
            <T>Checking instruction files…</T>
          </Text>
        </View>
      ) : null}

      {resolved && !showingEditor && !showingCreateOffer ? (
        <Text>{m(msg("No writable rule file available"))}</Text>
      ) : null}
      {resolved?.hasNonEmptyAgentsOverride ? (
        <Text className="rounded-xl border border-subtle-strong bg-subtle p-3 text-xs text-foreground-secondary">
          {m(PROJECT_RULE_CODEX_OVERRIDE_NOTE)}
        </Text>
      ) : null}

      {showingCreateOffer ? (
        <View className="gap-3 rounded-xl border border-subtle-strong bg-subtle p-4">
          <Text className="text-sm text-foreground">
            <T>No project rule file was found in this checkout.</T>
          </Text>
          <Button
            label={gt`Create AGENTS.md`}
            tone="primary"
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
        <View className="gap-3">
          {!draft.createMode && resolved && resolved.targets.length > 1 ? (
            <Pressable
              onPress={() =>
                void Dialog.choose(
                  gt`Choose rule file`,
                  resolved.targets.map((target) => ({
                    text: target.relativePath,
                    onPress: () =>
                      updateDraft((current) => ({
                        ...current,
                        selectedPath: target.relativePath,
                        placement: { kind: "end" },
                      })),
                  })),
                )
              }
              className="flex-row items-center justify-between rounded-xl border border-subtle-strong bg-surface px-3.5 py-3"
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-xs text-foreground-secondary">
                  <T>Rule file</T>
                </Text>
                <Text className="font-mono text-sm text-foreground">
                  {draft.selectedPath ?? gt`Choose a rule file…`}
                </Text>
              </View>
              <SymbolView
                name="chevron.down"
                size={14}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          ) : null}

          {!draft.createMode && activeTarget ? (
            <Pressable
              onPress={() =>
                void Dialog.choose(gt`Placement`, [
                  {
                    text: gt`At the end`,
                    onPress: () =>
                      updateDraft((current) => ({ ...current, placement: { kind: "end" } })),
                  },
                  ...activeTarget.headings.map((heading) => ({
                    text: formatHeadingOptionLabel(heading),
                    onPress: () =>
                      updateDraft((current) => ({
                        ...current,
                        placement: { kind: "heading", headingId: heading.id },
                      })),
                  })),
                ])
              }
              className="flex-row items-center justify-between rounded-xl border border-subtle-strong bg-surface px-3.5 py-3"
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-xs text-foreground-secondary">
                  <T>Placement</T>
                </Text>
                <Text className="text-sm text-foreground" numberOfLines={2}>
                  {placementLabel ?? m(msg("At the end"))}
                </Text>
              </View>
              <SymbolView
                name="chevron.down"
                size={14}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          ) : null}

          <TextInput
            autoFocus
            multiline
            textAlignVertical="top"
            placeholder={gt`Write or paste a rule in Markdown…`}
            value={draft.ruleText}
            editable={!saving}
            onChangeText={(text) => {
              updateDraft((current) => ({ ...current, ruleText: text }));
            }}
            className="min-h-32 rounded-xl border border-subtle-strong bg-surface px-3.5 py-3 text-sm text-foreground"
          />
        </View>
      ) : null}

      {step === "review" && review !== null ? (
        <View className="gap-2">
          <Text className="text-xs text-foreground-secondary">
            {projectRuleReviewLabel(review, m)}
          </Text>
          <View className="overflow-hidden rounded-xl border border-subtle-strong bg-surface">
            {review.diffLines.map((line) => (
              <View
                key={line.lineNumber}
                className={
                  line.kind === "add"
                    ? "flex-row bg-success/15 px-2.5 py-0.5"
                    : "flex-row px-2.5 py-0.5"
                }
              >
                <Text className="w-8 font-mono text-xs text-foreground-muted">
                  {line.lineNumber}
                </Text>
                <Text
                  className={
                    line.kind === "add"
                      ? "w-4 font-mono text-xs text-success-foreground"
                      : "w-4 font-mono text-xs text-foreground-muted"
                  }
                >
                  {line.kind === "add" ? "+" : " "}
                </Text>
                <Text
                  className={
                    line.kind === "add"
                      ? "flex-1 font-mono text-xs text-foreground"
                      : "flex-1 font-mono text-xs text-foreground-secondary"
                  }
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
        <View className="gap-1">
          {resolved.skippedSymlinks.map((symlinkPath) => (
            <Text key={`symlink:${symlinkPath}`} className="text-xs text-foreground-secondary">
              {gt`Skipped ${{ path: symlinkPath }} (symbolic link).`}
            </Text>
          ))}
          {resolved.rejectedTargets.map((rejected) => (
            <Text
              key={`rejected:${rejected.relativePath}`}
              className="text-xs text-foreground-secondary"
            >
              {`${rejected.relativePath}: ${m(projectRuleRejectionLabel(rejected.reason))}`}
            </Text>
          ))}
        </View>
      ) : null}

      {writeError !== null ? (
        <View className="gap-2 rounded-xl border border-danger-border bg-danger p-3">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {m(writeError)}
          </Text>

          <Button label={gt`Reload file`} tone="text" onPress={() => void editor.load()} />
        </View>
      ) : null}

      {step === "review" ? (
        <View className="flex-row gap-2">
          <View className="flex-1">
            <Button label={gt`Back`} tone="secondary" disabled={saving} onPress={back} />
          </View>
          <View className="flex-1">
            <Button
              label={review?.mode === "create" ? gt`Create AGENTS.md` : gt`Save`}
              tone="primary"
              loading={saving}
              disabled={!hostSupported || review === null}
              onPress={() => void handleSave()}
            />
          </View>
        </View>
      ) : showingEditor ? (
        <Button
          label={gt`Review`}
          tone="primary"
          fullWidth
          disabled={!canReview}
          onPress={enterReview}
        />
      ) : null}
    </ScrollView>
  );

  return Platform.OS === "ios" ? (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader presentation="native" title={title} onClose={close} />
      {content}
    </View>
  ) : (
    <View collapsable={false} className="flex-1 bg-header">
      <AppBar sheet title={title} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
