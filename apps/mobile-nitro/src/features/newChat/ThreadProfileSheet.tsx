import { RegistryContext, useAtomValue } from "@effect/atom-react";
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
import { T3UIKit } from "app-t3uikit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { renderRoot, Text, TextInput, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

let activeNitroProfileOpener: (() => void) | null = null;

export function registerNitroThreadProfileOpener(opener: () => void): () => void {
  activeNitroProfileOpener = opener;
  return () => {
    if (activeNitroProfileOpener === opener) activeNitroProfileOpener = null;
  };
}

export function canOpenNitroThreadProfileSheet(): boolean {
  return activeNitroProfileOpener !== null;
}

export function openNitroThreadProfileSheet(): void {
  activeNitroProfileOpener?.();
}

interface SheetTarget {
  readonly session: number;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly selectedProfileId: string | null;
  readonly provider: ThreadProfileContext["provider"];
  readonly onSelectProfile: (profileId: string | null) => void;
}

const sheetTargetAtom = Atom.make<SheetTarget | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

export function openThreadProfileSheet(input: Omit<SheetTarget, "session">): void {
  const target = { ...input, session: ++sessions };
  appAtomRegistry.set(sheetTargetAtom, target);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SheetHost />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg("Thread profiles")),
    "",
    () => {},
    () => {
      if (appAtomRegistry.get(sheetTargetAtom)?.session === target.session) {
        appAtomRegistry.set(sheetTargetAtom, null);
      }
    },
  );
}

function dismissSheet(): void {
  appAtomRegistry.set(sheetTargetAtom, null);
  uikit().dismissSheet();
}

function ProfileSwitchSummary(props: { readonly evaluated: EvaluatedThreadProfile }) {
  const theme = useTheme();
  const m = useMessages();
  const { evaluated } = props;
  if (evaluated.openingInstruction === null && evaluated.switches.length === 0) {
    return (
      <Text fontSize={12} color={theme.muted}>
        {m(msg("No opening instruction or tool switches set."))}
      </Text>
    );
  }
  return (
    <View layout={{ gap: 6 }}>
      {evaluated.openingInstruction !== null ? (
        <View layout={{ gap: 3 }}>
          <Text fontSize={12} fontWeight="medium" color={theme.muted}>
            {m(msg("Opening instruction"))}
          </Text>
          <View
            layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6 }}
            style={{ background: theme.subtle, cornerRadius: 8 }}
          >
            <Text fontSize={12} color={theme.foreground} numberOfLines={0}>
              {evaluated.openingInstruction}
            </Text>
          </View>
        </View>
      ) : null}
      {evaluated.switches.length > 0 ? (
        <View layout={{ gap: 4 }}>
          <Text fontSize={12} fontWeight="medium" color={theme.muted}>
            {m(msg("Explicit tool switches"))}
          </Text>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {evaluated.switches.map((entry) => {
              const kind = entry.kind === "mcpServer" ? m(msg("MCP")) : m(msg("Skill"));
              const state = entry.requested ? m(msg("On")) : m(msg("Off"));
              const suffix = entry.matchesDefault ? ` (${m(msg("matches default"))})` : "";
              return (
                <View
                  key={`${entry.kind}:${entry.name}`}
                  layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3 }}
                  style={{
                    background: entry.reason === null ? theme.subtle : theme.dangerBackground,
                    cornerRadius: 999,
                  }}
                >
                  <Text
                    fontSize={12}
                    color={entry.reason === null ? theme.foreground : theme.danger}
                  >
                    {`${kind}: ${entry.name} · ${state}${suffix}`}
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
                fontSize={12}
                color={theme.danger}
                numberOfLines={0}
              >
                {entry.reason!}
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
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  return (
    <View
      layout={{
        gap: 6,
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 8,
        paddingBottom: 8,
        marginBottom: 4,
      }}
      style={{
        background: theme.card,
        borderColor: theme.border,
        cornerRadius: 14,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Pressable
          onPress={props.onOpenPicker}
          layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Icon name="slider.horizontal.3" size={14} color={theme.iconMuted} />
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {m(msg`Profile: ${{ name: props.profile.name }}`)}
          </Text>
        </Pressable>
        <Pressable onPress={() => setExpanded((current) => !current)}>
          <Text fontSize={12} color={theme.muted}>
            {expanded ? m(msg("Hide preview")) : m(msg("Preview"))}
          </Text>
        </Pressable>
        <Pressable
          onPress={props.onClear}
          accessibilityTitle={m(msg("Clear thread profile"))}
          layout={{ padding: 4 }}
        >
          <Icon name="xmark" size={13} color={theme.iconMuted} />
        </Pressable>
      </View>
      {props.evaluated.blockingReason !== null ? (
        <Text fontSize={12} color={theme.danger} numberOfLines={0}>
          {props.evaluated.blockingReason}
        </Text>
      ) : null}
      {expanded ? <ProfileSwitchSummary evaluated={props.evaluated} /> : null}
    </View>
  );
}

function ToolSwitchRow(props: {
  readonly row: ThreadProfileEditorRow;
  readonly onChange: (next: ThreadProfileSwitchState) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { row } = props;
  const defaultLabel =
    row.defaultEnabled === null
      ? m(msg("Missing"))
      : row.defaultEnabled
        ? m(msg("Default: On"))
        : m(msg("Default: Off"));
  const options: ReadonlyArray<{
    readonly value: ThreadProfileSwitchState;
    readonly label: string;
    readonly disabled: boolean;
  }> = [
    { value: "inherit", label: m(msg("Inherit")), disabled: false },
    { value: "on", label: m(msg("On")), disabled: row.unavailableReason !== null },
    { value: "off", label: m(msg("Off")), disabled: row.unavailableReason !== null },
  ];
  return (
    <View
      layout={{ gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 10 }}
      style={{
        background: theme.card,
        borderColor: theme.border,
        cornerRadius: 12,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {row.name}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={1}>
            {defaultLabel}
          </Text>
        </View>
        <View
          layout={{ flexDirection: "row", padding: 2 }}
          style={{
            background: theme.subtle,
            borderColor: theme.border,
            cornerRadius: 8,
          }}
        >
          {options.map((option) => {
            const active = row.state === option.value;
            return (
              <Pressable
                key={option.value}
                onPress={() => {
                  if (!option.disabled) props.onChange(option.value);
                }}
                layout={{ paddingLeft: 9, paddingRight: 9, paddingTop: 4, paddingBottom: 4 }}
                style={{
                  background: active ? theme.card : undefined,
                  cornerRadius: 6,
                  opacity: option.disabled ? 0.4 : 1,
                }}
              >
                <Text
                  fontSize={12}
                  fontWeight={active ? "semibold" : "regular"}
                  color={active ? theme.foreground : theme.muted}
                >
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      {row.subtitle ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {row.subtitle}
        </Text>
      ) : null}
      {row.unavailableReason !== null ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          {row.unavailableReason}
        </Text>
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

function SheetHost() {
  const target = useAtomValue(sheetTargetAtom);
  return target === null ? null : <SheetContent key={target.session} target={target} />;
}

function SheetContent(props: { readonly target: SheetTarget }) {
  const { target } = props;
  const theme = useTheme();
  const m = useMessages();
  const allProfiles = useAtomValue(preferencesAtom, (prefs) => prefs.threadProfiles);
  const config = useAtomValue(serverEnvironment.configValueAtom(target.environmentId));
  const toolsResult = useAtomValue(
    serverEnvironment.toolsList({
      environmentId: target.environmentId,
      input: { projectId: target.projectId },
    }),
  );
  const toolsList = AsyncResult.isSuccess(toolsResult) ? toolsResult.value : undefined;
  const toolsLoading = AsyncResult.isInitial(toolsResult) || toolsResult.waiting;
  const projectProfiles = profilesForProject(allProfiles, target.environmentId, target.projectId);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  const context: ThreadProfileContext = {
    resolve: m,
    toolsList,
    settings: config?.settings,
    managedPolicy: config?.managedPolicy,
    provider: target.provider,
    hostCapabilities: config?.environment.capabilities,
  };

  const handleSave = () => {
    if (editor === null) return;
    if (editor.name.trim().length === 0) {
      setNameError(m(msg("Enter a profile name.")));
      return;
    }
    const result = upsertThreadProfile(
      allProfiles,
      {
        ...(editor.id === undefined ? {} : { id: editor.id }),
        environmentId: target.environmentId,
        projectId: target.projectId,
        name: editor.name,
        openingInstruction: editor.openingInstruction,
        toolOverrides: editor.toolOverrides,
      },
      () => `profile:${randomUUID()}`,
    );
    if (result === null) return;
    void savePreferences({ threadProfiles: result.profiles });
    target.onSelectProfile(result.profile.id);
    dismissSheet();
  };

  const handleDelete = (profileId: string) => {
    void savePreferences({ threadProfiles: deleteThreadProfile(allProfiles, profileId) });
    if (target.selectedProfileId === profileId) {
      target.onSelectProfile(null);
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
    editor !== null ? buildThreadProfileEditorModel(editor.toolOverrides, context) : null;
  const editorEvaluated =
    editor !== null
      ? evaluateThreadProfile(
          { openingInstruction: editor.openingInstruction, toolOverrides: editor.toolOverrides },
          context,
        )
      : null;

  return (
    <ScrollPage lazy gap={12} paddingHorizontal={16}>
      <Text fontSize={13} color={theme.muted} numberOfLines={0}>
        {m(msg`Saved on this device for ${{ project: target.projectName }}.`)}
      </Text>

      {editor === null ? (
        <>
          {projectProfiles.length === 0 ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(msg("No saved profiles for this project yet."))}
            </Text>
          ) : (
            <View layout={{ gap: 10 }}>
              {projectProfiles.map((profile) => {
                const isSelected = profile.id === target.selectedProfileId;
                const evaluated = evaluateThreadProfile(profile, context);
                return (
                  <View
                    key={profile.id}
                    layout={{ gap: 8, padding: 12 }}
                    style={{
                      background: theme.card,
                      borderColor: isSelected ? theme.primary : theme.border,
                      cornerRadius: 12,
                    }}
                  >
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                      <Pressable
                        onPress={() => {
                          target.onSelectProfile(profile.id);
                          dismissSheet();
                        }}
                        layout={{ flex: 1 }}
                      >
                        <Text
                          fontSize={15}
                          fontWeight="semibold"
                          color={theme.foreground}
                          numberOfLines={1}
                        >
                          {profile.name}
                        </Text>
                      </Pressable>
                      <Pressable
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
                        <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
                          {m(msg("Edit"))}
                        </Text>
                      </Pressable>
                      <Pressable onPress={() => handleDelete(profile.id)}>
                        <Text fontSize={13} fontWeight="medium" color={theme.danger}>
                          {m(msg("Delete"))}
                        </Text>
                      </Pressable>
                    </View>
                    <ProfileSwitchSummary evaluated={evaluated} />
                  </View>
                );
              })}
            </View>
          )}
          <View layout={{ flexDirection: "row", justifyContent: "space-between", gap: 10 }}>
            {target.selectedProfileId !== null ? (
              <Button
                label={m(msg("Clear profile"))}
                tone="secondary"
                onPress={() => {
                  target.onSelectProfile(null);
                  dismissSheet();
                }}
              />
            ) : (
              <View />
            )}
            <Button
              label={m(msg("New profile"))}
              tone="primary"
              onPress={() => {
                setNameError(null);
                setEditor({ name: "", openingInstruction: "", toolOverrides: {} });
              }}
            />
          </View>
        </>
      ) : (
        <View layout={{ gap: 12 }}>
          <View layout={{ gap: 4 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {m(msg("Profile name"))}
            </Text>
            <TextInput
              defaultValue={editor.name}
              placeholder={m(msg("e.g. Strict reviewer"))}
              onTextChanged={({ text: value }) => {
                setNameError(null);
                setEditor((current) =>
                  current === null
                    ? null
                    : { ...current, name: value.slice(0, THREAD_PROFILE_NAME_MAX_CHARS) },
                );
              }}
              layout={{ height: 42, paddingLeft: 12, paddingRight: 12 }}
              style={{
                background: theme.card,
                borderColor: theme.border,
                cornerRadius: 10,
              }}
            />
            {nameError !== null ? (
              <Text fontSize={12} color={theme.danger}>
                {nameError}
              </Text>
            ) : null}
          </View>

          <View layout={{ gap: 4 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {m(msg("Opening instruction (optional)"))}
            </Text>
            <TextInput
              defaultValue={editor.openingInstruction}
              placeholder={m(msg("Placed above your task in the first message"))}
              multiline
              onTextChanged={({ text: value }) =>
                setEditor((current) =>
                  current === null
                    ? null
                    : {
                        ...current,
                        openingInstruction: value.slice(
                          0,
                          THREAD_PROFILE_OPENING_INSTRUCTION_MAX_CHARS,
                        ),
                      },
                )
              }
              layout={{ minHeight: 84, padding: 12 }}
              style={{
                background: theme.card,
                borderColor: theme.border,
                cornerRadius: 10,
              }}
            />
          </View>

          <View layout={{ gap: 6 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {m(msg("MCP servers"))}
            </Text>
            {toolsLoading && (editorModel?.mcpServers.length ?? 0) === 0 ? (
              <Text fontSize={12} color={theme.muted}>
                {m(msg("Loading project tools…"))}
              </Text>
            ) : (editorModel?.mcpServers.length ?? 0) === 0 ? (
              <Text fontSize={12} color={theme.muted}>
                {m(msg("No T3-managed MCP servers configured for this project."))}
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

          <View layout={{ gap: 6 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {m(msg("Skills"))}
            </Text>
            {toolsLoading && (editorModel?.skills.length ?? 0) === 0 ? (
              <Text fontSize={12} color={theme.muted}>
                {m(msg("Loading project skills…"))}
              </Text>
            ) : (editorModel?.skills.length ?? 0) === 0 ? (
              <Text fontSize={12} color={theme.muted}>
                {m(msg("No skills discovered for this project."))}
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

          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(THREAD_PROFILE_SWITCH_NOTE)}
          </Text>

          {editorEvaluated !== null ? (
            <View
              layout={{ gap: 6, padding: 12 }}
              style={{ background: theme.subtle, cornerRadius: 12 }}
            >
              <Text fontSize={13} fontWeight="semibold" color={theme.foreground}>
                {m(msg("Launch preview"))}
              </Text>
              <ProfileSwitchSummary evaluated={editorEvaluated} />
            </View>
          ) : null}

          <View layout={{ flexDirection: "row", justifyContent: "space-between", gap: 10 }}>
            <Button
              label={m(msg("Back"))}
              tone="secondary"
              onPress={() => {
                setEditor(null);
                setNameError(null);
              }}
            />
            <Button label={m(msg("Save profile"))} tone="primary" onPress={handleSave} />
          </View>
        </View>
      )}
    </ScrollPage>
  );
}
