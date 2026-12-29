import { useAtomValue } from "@effect/atom-react";
import {
  buildThreadProfileEditorModel,
  deleteThreadProfile,
  evaluateThreadProfile,
  profilesForProject,
  setDraftToolSwitch,
  THREAD_PROFILE_NAME_MAX_CHARS,
  THREAD_PROFILE_OPENING_INSTRUCTION_MAX_CHARS,
  THREAD_PROFILE_SWITCH_NOTE,
  upsertThreadProfile,
  type EvaluatedThreadProfile,
  type ThreadProfile,
  type ThreadProfileContext,
  type ThreadProfileEditorRow,
  type ThreadProfileSwitchState,
} from "@t3tools/client-runtime/thread-profiles";
import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { uuidv4 } from "../../lib/uuid";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

let activeMobileProfileOpener: (() => void) | null = null;

export function registerMobileThreadProfileOpener(opener: () => void): () => void {
  activeMobileProfileOpener = opener;
  return () => {
    if (activeMobileProfileOpener === opener) activeMobileProfileOpener = null;
  };
}

export function canOpenMobileThreadProfileSheet(): boolean {
  return activeMobileProfileOpener !== null;
}

export function openMobileThreadProfileSheet(): void {
  activeMobileProfileOpener?.();
}

function ProfileSwitchSummary(props: { readonly evaluated: EvaluatedThreadProfile }) {
  const gt = useGT();
  const { evaluated } = props;
  if (evaluated.openingInstruction === null && evaluated.switches.length === 0) {
    return (
      <Text className="text-xs text-foreground-muted">
        <T>No opening instruction or tool switches set.</T>
      </Text>
    );
  }
  return (
    <View className="gap-1.5">
      {evaluated.openingInstruction !== null ? (
        <View className="gap-0.5">
          <Text className="text-xs font-medium text-foreground-muted">
            <T>Opening instruction</T>
          </Text>
          <Text className="rounded-lg bg-subtle px-2.5 py-1.5 text-xs text-foreground">
            {evaluated.openingInstruction}
          </Text>
        </View>
      ) : null}
      {evaluated.switches.length > 0 ? (
        <View className="gap-1">
          <Text className="text-xs font-medium text-foreground-muted">
            <T>Explicit tool switches</T>
          </Text>
          <View className="flex-row flex-wrap gap-1.5">
            {evaluated.switches.map((entry) => {
              const kind = entry.kind === "mcpServer" ? gt`MCP` : gt`Skill`;
              const state = entry.requested ? gt`On` : gt`Off`;
              return (
                <View
                  key={`${entry.kind}:${entry.name}`}
                  className={
                    entry.reason === null
                      ? "rounded-full bg-subtle px-2 py-0.5"
                      : "rounded-full bg-danger/15 px-2 py-0.5"
                  }
                >
                  <Text
                    className={
                      entry.reason === null
                        ? "text-xs text-foreground"
                        : "text-xs font-medium text-danger-foreground"
                    }
                  >
                    {`${kind}: ${entry.name} · ${state}${entry.matchesDefault ? ` (${gt`matches default`})` : ""}`}
                  </Text>
                </View>
              );
            })}
          </View>
          {evaluated.switches
            .filter((entry) => entry.reason !== null)
            .map((entry) => (
              <Text
                key={`err:${entry.kind}:${entry.name}`}
                className="text-xs text-danger-foreground"
              >
                {entry.reason}
              </Text>
            ))}
        </View>
      ) : null}
    </View>
  );
}

/** Removable chip and preview rendered above the draft composer only when a profile is active. */
export function ThreadProfileChipPreview(props: {
  readonly profile: ThreadProfile;
  readonly evaluated: EvaluatedThreadProfile;
  readonly onOpenPicker: () => void;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="mb-1.5 gap-1.5 rounded-2xl border border-border bg-card px-3 py-2">
      <View className="flex-row items-center justify-between gap-2">
        <Pressable
          accessibilityRole="button"
          className="min-w-0 flex-1 flex-row items-center gap-1.5"
          onPress={props.onOpenPicker}
        >
          <SymbolView
            name="slider.horizontal.3"
            size={14}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
          <Text className="min-w-0 shrink text-xs font-medium text-foreground" numberOfLines={1}>
            <T>
              Profile: <Var>{props.profile.name}</Var>
            </T>
          </Text>
        </Pressable>
        <View className="flex-row items-center gap-2">
          <Pressable accessibilityRole="button" onPress={() => setExpanded((current) => !current)}>
            <Text className="text-xs text-foreground-muted">
              {expanded ? gt`Hide preview` : gt`Preview`}
            </Text>
          </Pressable>
          <Pressable
            accessibilityLabel={gt`Clear thread profile`}
            accessibilityRole="button"
            hitSlop={8}
            onPress={props.onClear}
          >
            <SymbolView
              name="xmark"
              size={13}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        </View>
      </View>
      {props.evaluated.blockingReason !== null ? (
        <Text className="text-xs text-danger-foreground">{props.evaluated.blockingReason}</Text>
      ) : null}
      {expanded ? <ProfileSwitchSummary evaluated={props.evaluated} /> : null}
    </View>
  );
}

function ToolSwitchRow(props: {
  readonly row: ThreadProfileEditorRow;
  readonly onChange: (next: ThreadProfileSwitchState) => void;
}) {
  const gt = useGT();
  const { row } = props;
  const defaultLabel =
    row.defaultEnabled === null
      ? gt`Missing`
      : row.defaultEnabled
        ? gt`Default: On`
        : gt`Default: Off`;
  const options: ReadonlyArray<{
    readonly value: ThreadProfileSwitchState;
    readonly label: string;
    readonly disabled: boolean;
  }> = [
    { value: "inherit", label: gt`Inherit`, disabled: false },
    { value: "on", label: gt`On`, disabled: row.unavailableReason !== null },
    { value: "off", label: gt`Off`, disabled: row.unavailableReason !== null },
  ];
  return (
    <View className="gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5">
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1">
          <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
            {row.name}
          </Text>
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {defaultLabel}
          </Text>
        </View>
        <View className="flex-row rounded-lg border border-border bg-subtle p-0.5">
          {options.map((option) => {
            const active = row.state === option.value;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityState={{ selected: active, disabled: option.disabled }}
                disabled={option.disabled}
                onPress={() => props.onChange(option.value)}
                className={
                  active
                    ? "rounded-md bg-card px-2.5 py-1"
                    : option.disabled
                      ? "rounded-md px-2.5 py-1 opacity-40"
                      : "rounded-md px-2.5 py-1"
                }
              >
                <Text
                  className={
                    active
                      ? "text-xs font-semibold text-foreground"
                      : "text-xs text-foreground-muted"
                  }
                >
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      {row.subtitle ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {row.subtitle}
        </Text>
      ) : null}
      {row.unavailableReason !== null ? (
        <Text className="text-xs text-foreground-muted">{row.unavailableReason}</Text>
      ) : null}
    </View>
  );
}

interface EditorDraft {
  readonly id?: string | undefined;
  readonly name: string;
  readonly openingInstruction: string;
  readonly toolOverrides: ThreadToolOverrides;
}

export function ThreadProfileSheet(props: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly selectedProfileId: string | null;
  readonly onSelectProfile: (profileId: string | null) => void;
  readonly context: ThreadProfileContext;
  readonly toolsLoading: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, {
    label: "save thread profiles",
    reportFailure: true,
  });
  const allProfiles = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.threadProfiles ?? [])
    : [];
  const projectProfiles = profilesForProject(allProfiles, props.environmentId, props.projectId);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  const close = () => {
    setEditor(null);
    setNameError(null);
    props.onClose();
  };

  const handleSave = async () => {
    if (editor === null) return;
    if (editor.name.trim().length === 0) {
      setNameError(gt`Enter a profile name.`);
      return;
    }
    const result = upsertThreadProfile(
      allProfiles,
      {
        ...(editor.id === undefined ? {} : { id: editor.id }),
        environmentId: props.environmentId,
        projectId: props.projectId,
        name: editor.name,
        openingInstruction: editor.openingInstruction,
        toolOverrides: editor.toolOverrides,
      },
      () => `profile:${uuidv4()}`,
    );
    if (result === null) return;
    const saved = await savePreferences({ threadProfiles: result.profiles });
    if (saved._tag === "Failure") {
      setNameError(gt`Could not save profile.`);
      return;
    }
    props.onSelectProfile(result.profile.id);
    close();
  };

  const handleDelete = (profileId: string) => {
    const next = deleteThreadProfile(allProfiles, profileId);
    void savePreferences({ threadProfiles: next });
    if (props.selectedProfileId === profileId) {
      props.onSelectProfile(null);
    }
    if (editor?.id === profileId) {
      setEditor(null);
    }
  };

  const changeSwitch = (row: ThreadProfileEditorRow, next: ThreadProfileSwitchState) => {
    setEditor(
      (current) =>
        current && {
          ...current,
          toolOverrides: setDraftToolSwitch(current.toolOverrides, row.kind, row.name, next),
        },
    );
  };
  const editorModel =
    editor !== null ? buildThreadProfileEditorModel(editor.toolOverrides, props.context) : null;
  const editorEvaluated =
    editor !== null
      ? evaluateThreadProfile(
          { openingInstruction: editor.openingInstruction, toolOverrides: editor.toolOverrides },
          props.context,
        )
      : null;

  return (
    <Sheet
      onClose={close}
      fullHeight
      title={
        editor === null
          ? gt`Thread profiles`
          : editor.id === undefined
            ? gt`New profile`
            : gt`Edit profile`
      }
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-3 p-4"
      >
        <Text className="text-sm text-foreground-muted">{gt`Saved on this device for ${{ project: props.projectName }}.`}</Text>

        {editor === null ? (
          <>
            {projectProfiles.length === 0 ? (
              <Text className="py-4 text-center text-sm text-foreground-muted">
                <T>No saved profiles for this project yet.</T>
              </Text>
            ) : (
              <View className="gap-2">
                {projectProfiles.map((profile) => {
                  const isSelected = profile.id === props.selectedProfileId;
                  const evaluated = evaluateThreadProfile(profile, props.context);
                  return (
                    <View
                      key={profile.id}
                      className={
                        isSelected
                          ? "gap-2 rounded-xl border border-primary bg-card px-3 py-2.5"
                          : "gap-2 rounded-xl border border-border bg-card px-3 py-2.5"
                      }
                    >
                      <View className="flex-row items-center justify-between gap-2">
                        <Pressable
                          accessibilityRole="button"
                          className="min-w-0 flex-1"
                          onPress={() => {
                            props.onSelectProfile(profile.id);
                            close();
                          }}
                        >
                          <Text className="text-sm font-semibold text-foreground" numberOfLines={1}>
                            {profile.name}
                          </Text>
                        </Pressable>
                        <View className="flex-row items-center gap-3">
                          <Pressable
                            accessibilityLabel={gt`Edit ${{ name: profile.name }}`}
                            accessibilityRole="button"
                            onPress={() => {
                              setNameError(null);
                              setEditor({
                                id: profile.id,
                                name: profile.name,
                                openingInstruction: profile.openingInstruction ?? "",
                                toolOverrides: profile.toolOverrides,
                              });
                            }}
                          >
                            <Text className="text-xs font-medium text-primary">
                              <T>Edit</T>
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityLabel={gt`Delete ${{ name: profile.name }}`}
                            accessibilityRole="button"
                            onPress={() => handleDelete(profile.id)}
                          >
                            <Text className="text-xs font-medium text-danger-foreground">
                              <T>Delete</T>
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                      <ProfileSwitchSummary evaluated={evaluated} />
                    </View>
                  );
                })}
              </View>
            )}
            <View className="flex-row items-center justify-between gap-2 pt-2">
              {props.selectedProfileId !== null ? (
                <Button
                  label={gt`Clear profile`}
                  tone="text"
                  onPress={() => {
                    props.onSelectProfile(null);
                    close();
                  }}
                />
              ) : (
                <View />
              )}
              <Button
                label={gt`New profile`}
                onPress={() => {
                  setNameError(null);
                  setEditor({ name: "", openingInstruction: "", toolOverrides: {} });
                }}
              />
            </View>
          </>
        ) : (
          <View className="gap-3">
            <View className="gap-1">
              <Text className="text-xs font-medium text-foreground">
                <T>Profile name</T>
              </Text>
              <TextInput
                value={editor.name}
                maxLength={THREAD_PROFILE_NAME_MAX_CHARS}
                placeholder={gt`e.g. Strict reviewer`}
                onChangeText={(name) => {
                  setNameError(null);
                  setEditor((current) => (current === null ? null : { ...current, name }));
                }}
                className="rounded-xl border border-border bg-card px-3 py-2 text-sm text-foreground"
              />
              {nameError !== null ? (
                <Text className="text-xs text-danger-foreground">{nameError}</Text>
              ) : null}
            </View>

            <View className="gap-1">
              <Text className="text-xs font-medium text-foreground">
                <T>Opening instruction (optional)</T>
              </Text>
              <TextInput
                value={editor.openingInstruction}
                maxLength={THREAD_PROFILE_OPENING_INSTRUCTION_MAX_CHARS}
                placeholder={gt`Placed above your task in the first message`}
                multiline
                onChangeText={(openingInstruction) =>
                  setEditor((current) =>
                    current === null ? null : { ...current, openingInstruction },
                  )
                }
                className="min-h-[76px] rounded-xl border border-border bg-card px-3 py-2 text-sm text-foreground"
              />
            </View>

            <View className="gap-1.5">
              <Text className="text-xs font-medium text-foreground">
                <T>MCP servers</T>
              </Text>
              {props.toolsLoading && (editorModel?.mcpServers.length ?? 0) === 0 ? (
                <Text className="text-xs text-foreground-muted">
                  <T>Loading project tools…</T>
                </Text>
              ) : (editorModel?.mcpServers.length ?? 0) === 0 ? (
                <Text className="text-xs text-foreground-muted">
                  <T>No T3-managed MCP servers configured for this project.</T>
                </Text>
              ) : (
                editorModel!.mcpServers.map((row) => (
                  <ToolSwitchRow
                    key={`mcp:${row.name}`}
                    row={row}
                    onChange={(next) => changeSwitch(row, next)}
                  />
                ))
              )}
            </View>

            <View className="gap-1.5">
              <Text className="text-xs font-medium text-foreground">
                <T>Skills</T>
              </Text>
              {props.toolsLoading && (editorModel?.skills.length ?? 0) === 0 ? (
                <Text className="text-xs text-foreground-muted">
                  <T>Loading project skills…</T>
                </Text>
              ) : (editorModel?.skills.length ?? 0) === 0 ? (
                <Text className="text-xs text-foreground-muted">
                  <T>No skills discovered for this project.</T>
                </Text>
              ) : (
                editorModel!.skills.map((row) => (
                  <ToolSwitchRow
                    key={`skill:${row.name}`}
                    row={row}
                    onChange={(next) => changeSwitch(row, next)}
                  />
                ))
              )}
            </View>

            <Text className="text-xs text-foreground-muted">{m(THREAD_PROFILE_SWITCH_NOTE)}</Text>

            {editorEvaluated !== null ? (
              <View className="gap-1.5 rounded-xl border border-border bg-subtle p-3">
                <Text className="text-xs font-semibold text-foreground">
                  <T>Launch preview</T>
                </Text>
                <ProfileSwitchSummary evaluated={editorEvaluated} />
              </View>
            ) : null}

            <View className="flex-row items-center justify-between gap-2 pt-2">
              <Button
                label={gt`Back`}
                tone="text"
                onPress={() => {
                  setEditor(null);
                  setNameError(null);
                }}
              />
              <Button label={gt`Save profile`} onPress={handleSave} />
            </View>
          </View>
        )}
      </ScrollView>
    </Sheet>
  );
}
