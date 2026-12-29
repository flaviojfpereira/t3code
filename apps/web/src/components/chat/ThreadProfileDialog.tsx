import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  buildThreadProfileEditorModel,
  evaluateThreadProfile,
  profilesForProject,
  setDraftToolSwitch,
  THREAD_PROFILE_NAME_MAX_CHARS,
  THREAD_PROFILE_OPENING_INSTRUCTION_MAX_CHARS,
  THREAD_PROFILE_SWITCH_NOTE,
  type EvaluatedThreadProfile,
  type ThreadProfile,
  type ThreadProfileContext,
  type ThreadProfileEditorRow,
  type ThreadProfileSwitchState,
} from "@t3tools/client-runtime/thread-profiles";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  PencilIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import { useThreadProfileStore } from "~/threadProfileStore";

function SwitchPreviewList({ evaluated }: { readonly evaluated: EvaluatedThreadProfile }) {
  const gt = useGT();
  if (evaluated.openingInstruction === null && evaluated.switches.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>No opening instruction or tool switches set.</T>
      </p>
    );
  }
  return (
    <div className="space-y-2">
      {evaluated.openingInstruction !== null ? (
        <div className="space-y-1">
          <div className="font-medium text-muted-foreground text-xs">
            <T>Opening instruction</T>
          </div>
          <p className="whitespace-pre-wrap rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 text-foreground text-xs">
            {evaluated.openingInstruction}
          </p>
        </div>
      ) : null}
      {evaluated.switches.length > 0 ? (
        <div className="space-y-1">
          <div className="font-medium text-muted-foreground text-xs">
            <T>Explicit tool switches</T>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {evaluated.switches.map((entry) => {
              const stateLabel = entry.requested ? gt`On` : gt`Off`;
              const kindLabel = entry.kind === "mcpServer" ? gt`MCP` : gt`Skill`;
              return (
                <Badge
                  key={`${entry.kind}:${entry.name}`}
                  variant={entry.reason === null ? "secondary" : "error"}
                  size="sm"
                >
                  <span>
                    {kindLabel}: {entry.name} · {stateLabel}
                    {entry.matchesDefault ? ` (${gt`matches default`})` : ""}
                  </span>
                </Badge>
              );
            })}
          </div>
          {evaluated.switches.some((entry) => entry.reason !== null) ? (
            <div className="space-y-1 pt-0.5">
              {evaluated.switches
                .filter((entry) => entry.reason !== null)
                .map((entry) => (
                  <p
                    key={`reason:${entry.kind}:${entry.name}`}
                    className="flex items-start gap-1.5 text-destructive text-xs"
                  >
                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                    <span>{entry.reason}</span>
                  </p>
                ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Removable chip and preview rendered above the draft composer only when a profile is active. */
export function ThreadProfileChipPreview({
  profile,
  evaluated,
  onOpenPicker,
  onClear,
}: {
  readonly profile: ThreadProfile;
  readonly evaluated: EvaluatedThreadProfile;
  readonly onOpenPicker: () => void;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      data-thread-profile-preview="true"
      className="mb-2.5 rounded-xl border border-border/70 bg-muted/35 px-3 py-2 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onOpenPicker}
            className="inline-flex min-w-0 items-center gap-1.5 rounded-md font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring"
          >
            <SlidersHorizontalIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">
              <T>
                Profile: <Var>{profile.name}</Var>
              </T>
            </span>
          </button>
          {evaluated.blockingReason !== null ? (
            <Badge variant="error" size="sm">
              <T>Blocked</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <T>Hide preview</T> : <T>Preview</T>}
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Clear thread profile`}
            onClick={onClear}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>
      {evaluated.blockingReason !== null ? (
        <p className="mt-1.5 flex items-start gap-1.5 text-destructive text-xs">
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>{evaluated.blockingReason}</span>
        </p>
      ) : null}
      {expanded ? (
        <div className="mt-2 border-border/50 border-t pt-2">
          <SwitchPreviewList evaluated={evaluated} />
        </div>
      ) : null}
    </div>
  );
}

function ToolSwitchRow({
  row,
  onChange,
}: {
  readonly row: ThreadProfileEditorRow;
  readonly onChange: (state: ThreadProfileSwitchState) => void;
}) {
  const gt = useGT();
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
    <div className="space-y-1.5 rounded-lg border border-border/60 px-3 py-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate font-medium text-foreground text-sm">{row.name}</span>
            <span className="text-muted-foreground text-xs">{defaultLabel}</span>
            {row.definedBy === "project" ? (
              <Badge variant="outline" size="sm">
                <T>Project</T>
              </Badge>
            ) : null}
          </div>
          {row.subtitle ? (
            <p className="mt-0.5 truncate text-muted-foreground text-xs">{row.subtitle}</p>
          ) : null}
        </div>
        <div
          role="group"
          aria-label={row.name}
          className="inline-flex shrink-0 rounded-md border border-border/70 bg-muted/30 p-0.5"
        >
          {options.map((option) => {
            const active = row.state === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                disabled={option.disabled}
                onClick={() => onChange(option.value)}
                className={cn(
                  "rounded px-2 py-0.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                  option.disabled && "cursor-not-allowed opacity-45 hover:text-muted-foreground",
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>
      {row.unavailableReason !== null ? (
        <p className="text-muted-foreground text-xs">{row.unavailableReason}</p>
      ) : null}
    </div>
  );
}

type EditorDraft = {
  readonly id?: string | undefined;
  readonly name: string;
  readonly openingInstruction: string;
  readonly toolOverrides: ThreadToolOverrides;
};

export function ThreadProfileDialog({
  open,
  onOpenChange,
  environmentId,
  projectId,
  projectName,
  selectedProfileId,
  onSelectProfile,
  context,
  toolsLoading,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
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
  const allProfiles = useThreadProfileStore((state) => state.profiles);
  const saveProfile = useThreadProfileStore((state) => state.saveProfile);
  const removeProfile = useThreadProfileStore((state) => state.removeProfile);
  const projectProfiles = profilesForProject(allProfiles, environmentId, projectId);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setEditor(null);
      setNameError(null);
    }
    onOpenChange(nextOpen);
  };

  const startCreate = () => {
    setNameError(null);
    setEditor({
      name: "",
      openingInstruction: "",
      toolOverrides: {},
    });
  };

  const startEdit = (profile: ThreadProfile) => {
    setNameError(null);
    setEditor({
      id: profile.id,
      name: profile.name,
      openingInstruction: profile.openingInstruction ?? "",
      toolOverrides: profile.toolOverrides,
    });
  };

  const handleSave = () => {
    if (editor === null) return;
    if (editor.name.trim().length === 0) {
      setNameError(gt`Enter a profile name.`);
      return;
    }
    const saved = saveProfile({
      ...(editor.id === undefined ? {} : { id: editor.id }),
      environmentId,
      projectId,
      name: editor.name,
      openingInstruction: editor.openingInstruction,
      toolOverrides: editor.toolOverrides,
    });
    if (saved !== null) {
      onSelectProfile(saved.id);
      setEditor(null);
      setNameError(null);
      onOpenChange(false);
    }
  };

  const handleDelete = (profileId: string) => {
    removeProfile(profileId);
    if (selectedProfileId === profileId) {
      onSelectProfile(null);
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
          {
            openingInstruction: editor.openingInstruction,
            toolOverrides: editor.toolOverrides,
          },
          context,
        )
      : null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {editor === null ? (
              <T>Thread profiles</T>
            ) : editor.id === undefined ? (
              <T>New profile</T>
            ) : (
              <T>Edit profile</T>
            )}
          </DialogTitle>
          <DialogDescription>
            <T>
              Saved on this device for <Var>{projectName}</Var>. Applies only to this new thread
              when sent.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ScrollArea className="max-h-[65vh]">
            <div className="space-y-4 pe-1">
              {editor === null ? (
                <>
                  {projectProfiles.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border/70 px-4 py-6 text-center text-muted-foreground text-sm">
                      <T>
                        No saved profiles for this project yet. Create one to try a different
                        opening instruction and tool switches in a new thread.
                      </T>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {projectProfiles.map((profile) => {
                        const isSelected = profile.id === selectedProfileId;
                        const evaluated = evaluateThreadProfile(profile, context);
                        return (
                          <div
                            key={profile.id}
                            className={cn(
                              "space-y-2 rounded-lg border px-3 py-2.5",
                              isSelected ? "border-primary/60 bg-accent/30" : "border-border/70",
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                onClick={() => {
                                  onSelectProfile(profile.id);
                                  onOpenChange(false);
                                }}
                              >
                                <span className="truncate font-medium text-foreground text-sm">
                                  {profile.name}
                                </span>
                                {isSelected ? (
                                  <Badge variant="secondary" size="sm">
                                    <CheckIcon className="size-3" />
                                    <T>Selected</T>
                                  </Badge>
                                ) : null}
                                {evaluated.blockingReason !== null ? (
                                  <Badge variant="error" size="sm">
                                    <T>Needs attention</T>
                                  </Badge>
                                ) : null}
                              </button>
                              <div className="flex shrink-0 items-center gap-1">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={gt`Edit ${{ name: profile.name }}`}
                                  onClick={() => startEdit(profile)}
                                >
                                  <PencilIcon className="size-3.5" />
                                </Button>
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={gt`Delete ${{ name: profile.name }}`}
                                  onClick={() => handleDelete(profile.id)}
                                >
                                  <Trash2Icon className="size-3.5" />
                                </Button>
                              </div>
                            </div>
                            <SwitchPreviewList evaluated={evaluated} />
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="thread-profile-name"
                      className="block font-medium text-foreground text-xs"
                    >
                      <T>Profile name</T>
                    </label>
                    <Input
                      id="thread-profile-name"
                      value={editor.name}
                      maxLength={THREAD_PROFILE_NAME_MAX_CHARS}
                      placeholder={gt`e.g. Strict reviewer`}
                      onChange={(event) => {
                        setNameError(null);
                        setEditor((current) =>
                          current === null ? null : { ...current, name: event.target.value },
                        );
                      }}
                    />
                    {nameError !== null ? (
                      <p className="text-destructive text-xs">{nameError}</p>
                    ) : null}
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="thread-profile-instruction"
                      className="block font-medium text-foreground text-xs"
                    >
                      <T>Opening instruction (optional)</T>
                    </label>
                    <Textarea
                      id="thread-profile-instruction"
                      value={editor.openingInstruction}
                      maxLength={THREAD_PROFILE_OPENING_INSTRUCTION_MAX_CHARS}
                      rows={3}
                      placeholder={gt`Placed above your task in the first message`}
                      onChange={(event) =>
                        setEditor((current) =>
                          current === null
                            ? null
                            : { ...current, openingInstruction: event.target.value },
                        )
                      }
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="font-medium text-foreground text-xs">
                      <T>MCP servers</T>
                    </div>
                    {toolsLoading && (editorModel?.mcpServers.length ?? 0) === 0 ? (
                      <p className="text-muted-foreground text-xs">
                        <T>Loading project tools…</T>
                      </p>
                    ) : (editorModel?.mcpServers.length ?? 0) === 0 ? (
                      <p className="text-muted-foreground text-xs">
                        <T>No T3-managed MCP servers configured for this project.</T>
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {editorModel!.mcpServers.map((row) => (
                          <ToolSwitchRow
                            key={`mcp:${row.name}`}
                            row={row}
                            onChange={(next) => changeSwitch(row, next)}
                          />
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <div className="font-medium text-foreground text-xs">
                      <T>Skills</T>
                    </div>
                    {toolsLoading && (editorModel?.skills.length ?? 0) === 0 ? (
                      <p className="text-muted-foreground text-xs">
                        <T>Loading project skills…</T>
                      </p>
                    ) : (editorModel?.skills.length ?? 0) === 0 ? (
                      <p className="text-muted-foreground text-xs">
                        <T>No skills discovered for this project.</T>
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {editorModel!.skills.map((row) => (
                          <ToolSwitchRow
                            key={`skill:${row.name}`}
                            row={row}
                            onChange={(next) => changeSwitch(row, next)}
                          />
                        ))}
                      </div>
                    )}
                  </div>

                  <p className="text-muted-foreground text-xs">{m(THREAD_PROFILE_SWITCH_NOTE)}</p>

                  {editorEvaluated !== null ? (
                    <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/25 p-3">
                      <div className="font-medium text-foreground text-xs">
                        <T>Launch preview</T>
                      </div>
                      <SwitchPreviewList evaluated={editorEvaluated} />
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </ScrollArea>
        </DialogPanel>
        <DialogFooter>
          {editor === null ? (
            <div className="flex w-full items-center justify-between gap-2">
              <div>
                {selectedProfileId !== null ? (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      onSelectProfile(null);
                      onOpenChange(false);
                    }}
                  >
                    <T>Clear profile</T>
                  </Button>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                  <T>Close</T>
                </Button>
                <Button type="button" onClick={startCreate}>
                  <PlusIcon className="size-4" />
                  <T>New profile</T>
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex w-full items-center justify-between gap-2">
              <div>
                {editor.id !== undefined ? (
                  <Button
                    type="button"
                    variant="destructive-outline"
                    onClick={() => handleDelete(editor.id!)}
                  >
                    <Trash2Icon className="size-4" />
                    <T>Delete</T>
                  </Button>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setEditor(null);
                    setNameError(null);
                  }}
                >
                  <T>Back</T>
                </Button>
                <Button type="button" onClick={handleSave}>
                  <T>Save profile</T>
                </Button>
              </div>
            </div>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
