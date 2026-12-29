import { useAtomValue } from "@effect/atom-react";
import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import {
  PROJECT_RULE_CODEX_OVERRIDE_NOTE,
  createProjectRuleEditor,
  formatHeadingOptionLabel,
  projectRuleRejectionLabel,
  projectRuleReviewLabel,
  type ProjectRuleReview,
  type ProjectRuleCandidatePath,
} from "@t3tools/client-runtime/project-rule";
import { T, useGT, useMessages } from "gt-react";
import { AlertCircleIcon, FilePlusIcon, InfoIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { useRenderedAppearance } from "../../hooks/useTheme";
import { useDiffThemeName } from "../../lib/diffRendering";
import { DIFF_VIEW_UNSAFE_CSS } from "../diffs/StyledDiffCodeView";
import { PREFERRED_HIGHLIGHTER } from "../../lib/syntaxHighlighting";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  closeProjectRuleDialog,
  projectRuleDialogAtom,
  type ProjectRuleDialogRequest,
} from "../../state/projectRule";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { DialogWindow } from "../DialogWindow";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const PLACEMENT_END_VALUE = "__end__";

function RuleDiffPreview(props: { readonly review: ProjectRuleReview }) {
  const { review } = props;
  const renderedAppearance = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(renderedAppearance);
  const fileDiff = parseDiffFromFile(
    { name: review.relativePath, contents: review.beforeContents },
    { name: review.relativePath, contents: review.afterContents },
    { context: 3 },
  );

  return (
    <div
      className="max-h-72 overflow-auto rounded-lg border border-border/80 bg-background"
      data-slot="project-rule-diff"
    >
      <DiffWorkerPoolProvider>
        <FileDiff
          fileDiff={fileDiff}
          options={{
            disableFileHeader: true,
            diffStyle: "unified",
            theme: diffThemeName,
            themeType: renderedAppearance,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            unsafeCSS: DIFF_VIEW_UNSAFE_CSS,
          }}
        />
      </DiffWorkerPoolProvider>
    </div>
  );
}

export function ProjectRuleDialogHost() {
  const request = useAtomValue(projectRuleDialogAtom);
  if (request === null) return null;
  const close = () => closeProjectRuleDialog(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ProjectRuleDialogContent request={request} onClose={close} />
    </DialogWindow>
  );
}

function ProjectRuleDialogContent(props: {
  readonly request: ProjectRuleDialogRequest;
  readonly onClose: () => void;
}) {
  const { request, onClose } = props;
  const { context } = request;
  const gt = useGT();
  const m = useMessages();
  const [editor] = useState(() =>
    createProjectRuleEditor(
      appAtomRegistry,
      projectEnvironment,
      serverEnvironment.configValueAtom(context.environmentId),
      context,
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
  const { updateDraft, enterReview, back: backToCompose } = editor;
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read fresh instruction files from the pinned host on open
  useEffect(() => {
    void editor.load();
  }, [editor]);

  const cancelAndClose = () => {
    if (!saving) onClose();
  };
  const handleSave = async () => {
    const saved = await editor.save();
    if (!saved) return;
    onClose();
    const { undo, path } = saved;
    const toastId = toastManager.add({
      type: "success",
      title: m(saved.title),
      description: context.environmentLabel,
      actionProps: {
        children: undo ? gt`Undo` : gt`Open file`,
        onClick: () => {
          toastManager.close(toastId);
          if (!undo) {
            useRightPanelStore.getState().openFile(context.threadRef, path);
            return;
          }
          void undo().then((error) =>
            toastManager.add(
              error
                ? { type: "error", title: m(error) }
                : { type: "success", title: gt`Undid rule change in ${{ path }}` },
            ),
          );
        },
      },
    });
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === "Enter"
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (step === "compose") enterReview();
      else void handleSave();
      return;
    }
    if (
      event.key === "Escape" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      step === "review" &&
      !(event.target instanceof Element && event.target.closest('[data-slot="select-popup"]'))
    ) {
      event.preventDefault();
      event.stopPropagation();
      backToCompose();
    }
  };

  const selectedPathLabel = draft.createMode ? "AGENTS.md" : (activeTarget?.relativePath ?? null);
  const placementValue =
    draft.placement.kind === "heading" ? draft.placement.headingId : PLACEMENT_END_VALUE;

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (details.reason === "escape-key" && details.event.repeat) return details.cancel();
        if (!open) cancelAndClose();
      }}
    >
      <DialogPopup
        className="max-w-2xl"
        initialFocus={textareaRef}
        {...(request.opener && { finalFocus: () => request.opener })}
        showCloseButton={!saving}
        onKeyDownCapture={handleDialogKeyDown}
      >
        <DialogHeader>
          <DialogTitle>
            {step === "review" ? <T>Review project rule</T> : <T>Add project rule</T>}
          </DialogTitle>
          <DialogDescription>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <bdi>{context.environmentLabel}</bdi>
              <span aria-hidden>·</span>
              <span dir="ltr" className="font-mono break-all">
                {context.branch ? `${context.branch} (${context.cwd})` : context.cwd}
              </span>
              {selectedPathLabel ? (
                <>
                  <span aria-hidden>·</span>
                  <span dir="ltr" className="font-mono text-foreground">
                    {selectedPathLabel}
                  </span>
                </>
              ) : null}
            </span>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            {!hostSupported ? (
              <Alert variant="warning" size="compact">
                <AlertCircleIcon />
                <AlertTitle>
                  <T>Host update required</T>
                </AlertTitle>
                <AlertDescription>
                  <T>Update this environment's host server before writing project rules.</T>
                </AlertDescription>
              </Alert>
            ) : null}

            {loading ? (
              <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Spinner />
                <span>
                  <T>Checking instruction files…</T>
                </span>
              </div>
            ) : null}

            {resolved?.hasNonEmptyAgentsOverride ? (
              <Alert variant="info" size="compact">
                <InfoIcon />
                <AlertDescription>{m(PROJECT_RULE_CODEX_OVERRIDE_NOTE)}</AlertDescription>
              </Alert>
            ) : null}

            {showingCreateOffer ? (
              <div className="space-y-3 rounded-lg border border-border/80 bg-muted/30 p-4">
                <p className="text-sm text-foreground">
                  <T>No project rule file was found in this checkout.</T>
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!hostSupported}
                  onClick={() => {
                    updateDraft((current) => ({
                      ...current,
                      createMode: true,
                      selectedPath: "AGENTS.md",
                      placement: { kind: "end" },
                    }));
                  }}
                >
                  <FilePlusIcon className="size-3.5" />
                  <T>Create AGENTS.md</T>
                </Button>
              </div>
            ) : null}

            {!loading &&
            resolved &&
            resolved.targets.length === 0 &&
            !resolved.canCreateAgentsMd ? (
              <Alert variant="warning" size="compact">
                <AlertCircleIcon />
                <AlertTitle>
                  <T>No writable rule file available</T>
                </AlertTitle>
                <AlertDescription>
                  <T>Check the files listed below, then try again.</T>
                </AlertDescription>
              </Alert>
            ) : null}

            {step === "compose" && showingEditor ? (
              <div className="space-y-3">
                {!draft.createMode && resolved && resolved.targets.length > 1 ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="project-rule-file">
                      <T>Rule file</T>
                    </Label>
                    <Select
                      value={draft.selectedPath}
                      onValueChange={(value) => {
                        updateDraft((current) => ({
                          ...current,
                          selectedPath: value as ProjectRuleCandidatePath,
                          placement: { kind: "end" },
                        }));
                      }}
                    >
                      <SelectTrigger id="project-rule-file">
                        <SelectValue placeholder={gt`Choose a rule file…`} />
                      </SelectTrigger>
                      <SelectPopup>
                        {resolved.targets.map((target) => (
                          <SelectItem key={target.relativePath} value={target.relativePath}>
                            <span dir="ltr" className="font-mono">
                              {target.relativePath}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : activeTarget && activeTarget.collapsedAliases.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <Badge variant="outline">
                      <span dir="ltr" className="font-mono">
                        {activeTarget.relativePath}
                      </span>
                    </Badge>
                    <span>
                      <T>Includes root CLAUDE.md (@AGENTS.md)</T>
                    </span>
                  </div>
                ) : null}

                {!draft.createMode && activeTarget ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="project-rule-placement">
                      <T>Placement</T>
                    </Label>
                    <Select
                      value={placementValue}
                      onValueChange={(value) => {
                        updateDraft((current) => ({
                          ...current,
                          placement:
                            value === PLACEMENT_END_VALUE || !value
                              ? { kind: "end" }
                              : { kind: "heading", headingId: value },
                        }));
                      }}
                    >
                      <SelectTrigger id="project-rule-placement">
                        <SelectValue>{placementLabel ?? gt`At the end`}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value={PLACEMENT_END_VALUE}>
                          <T>At the end</T>
                        </SelectItem>
                        {activeTarget.headings.map((heading) => (
                          <SelectItem key={heading.id} value={heading.id}>
                            {formatHeadingOptionLabel(heading)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <Label htmlFor="project-rule-text">
                    <T>Rule (Markdown)</T>
                  </Label>
                  <Textarea
                    autoFocus
                    ref={textareaRef}
                    id="project-rule-text"
                    rows={5}
                    placeholder={gt`Write or paste a rule in Markdown…`}
                    value={draft.ruleText}
                    disabled={saving}
                    onChange={(event) => {
                      const value = event.target.value;
                      updateDraft((current) => ({ ...current, ruleText: value }));
                    }}
                  />
                </div>
              </div>
            ) : null}

            {step === "review" && review !== null ? (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">{projectRuleReviewLabel(review, m)}</p>
                <RuleDiffPreview review={review} />
              </div>
            ) : null}

            {!loading &&
            resolved &&
            (resolved.skippedSymlinks.length > 0 || resolved.rejectedTargets.length > 0) ? (
              <div className="space-y-1 text-xs text-muted-foreground">
                {resolved.skippedSymlinks.map((symlinkPath) => (
                  <p key={`symlink:${symlinkPath}`}>
                    {gt`Skipped ${{ path: symlinkPath }} (symbolic link).`}
                  </p>
                ))}
                {resolved.rejectedTargets.map((rejected) => (
                  <p key={`rejected:${rejected.relativePath}`}>
                    <span dir="ltr" className="font-mono">
                      {rejected.relativePath}
                    </span>
                    {": "}
                    {m(projectRuleRejectionLabel(rejected.reason))}
                  </p>
                ))}
              </div>
            ) : null}

            {writeError !== null ? (
              <Alert variant="error" size="compact">
                <AlertCircleIcon />
                <AlertDescription>
                  <div className="space-y-2">
                    <p>{m(writeError)}</p>
                    <Button size="xs" variant="outline" onClick={() => void editor.load()}>
                      <RefreshCwIcon className="size-3" />
                      <T>Reload file</T>
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          {step === "review" ? (
            <>
              <Button variant="outline" disabled={saving} onClick={backToCompose}>
                <T>Back</T>
              </Button>
              <Button
                key="save"
                autoFocus
                disabled={saving || !hostSupported || review === null}
                onClick={() => void handleSave()}
              >
                {saving ? (
                  <T>Saving…</T>
                ) : review?.mode === "create" ? (
                  <T>Create AGENTS.md</T>
                ) : (
                  <T>Save</T>
                )}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" disabled={saving} onClick={cancelAndClose}>
                <T>Cancel</T>
              </Button>
              {showingEditor ? (
                <Button disabled={!canReview} onClick={enterReview}>
                  <T>Review</T>
                </Button>
              ) : null}
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
