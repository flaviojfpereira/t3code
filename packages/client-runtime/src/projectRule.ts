import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ProjectReadFileError,
  ProjectWriteFileError,
  type ProjectFileFailure,
  type ProjectReadFileResult,
  type ProjectWriteFileInput,
} from "@t3tools/contracts/project";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import {
  PROJECT_RULE_CANDIDATE_PATHS,
  isRootAgentsImportStub,
  parseMarkdownRuleHeadings,
  spliceMarkdownRule,
  type MarkdownRuleHeading,
  type MarkdownRulePlacement,
  type ProjectRuleCandidatePath,
  type RuleDiffLine,
} from "@t3tools/shared/projectRuleMarkdown";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import type { createProjectEnvironmentAtoms } from "./state/projectCommands.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./state/runtime.ts";

export type { ProjectRuleCandidatePath };

export interface PinnedProjectRuleContext {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly cwd: string;
  readonly branch?: string | null;
}

export type ProjectRuleProbeOutcome =
  | {
      readonly relativePath: ProjectRuleCandidatePath;
      readonly status: "ok";
      readonly file: ProjectReadFileResult;
      readonly hasUnsavedChanges?: boolean;
    }
  | {
      readonly relativePath: ProjectRuleCandidatePath;
      readonly status: "error";
      readonly failure?: ProjectFileFailure;
    };

type ProjectRuleRejectionReason = "binary" | "truncated" | "read_only" | "unsaved" | "read_error";

interface RejectedProjectRuleTarget {
  readonly relativePath: ProjectRuleCandidatePath;
  readonly reason: ProjectRuleRejectionReason;
}

interface ProjectRuleTargetFile {
  readonly relativePath: ProjectRuleCandidatePath;
  readonly contents: string;
  readonly revision: string;
  readonly headings: ReadonlyArray<MarkdownRuleHeading>;
  readonly collapsedAliases: ReadonlyArray<ProjectRuleCandidatePath>;
}

interface ResolvedProjectRuleCandidates {
  readonly targets: ReadonlyArray<ProjectRuleTargetFile>;
  readonly skippedSymlinks: ReadonlyArray<ProjectRuleCandidatePath>;
  readonly rejectedTargets: ReadonlyArray<RejectedProjectRuleTarget>;
  readonly hasNonEmptyAgentsOverride: boolean;
  readonly ignoredEmptyAgentsOverride: boolean;
  readonly canCreateAgentsMd: boolean;
  readonly initialSelectedPath: ProjectRuleCandidatePath | null;
}

interface ProjectRuleDraftState {
  readonly selectedPath: ProjectRuleCandidatePath | null;
  readonly createMode: boolean;
  readonly placement: MarkdownRulePlacement;
  readonly ruleText: string;
}

export interface ProjectRuleReview {
  readonly mode: "edit" | "create";
  readonly relativePath: ProjectRuleCandidatePath;
  readonly beforeContents: string;
  readonly afterContents: string;
  readonly beforeRevision: string | null;
  readonly afterRevision: string;
  readonly heading: MarkdownRuleHeading | null;
  readonly diffLines: ReadonlyArray<RuleDiffLine>;
}

type ProjectRuleWriteFailureKind = "conflict" | "already_exists" | "symlink" | "other";

const DEFAULT_DRAFT: ProjectRuleDraftState = {
  selectedPath: null,
  createMode: false,
  placement: { kind: "end" },
  ruleText: "",
};

const isProjectReadFileError = Schema.is(ProjectReadFileError);
const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

export function resolveProjectRuleCandidates(
  outcomes: ReadonlyArray<ProjectRuleProbeOutcome>,
): ResolvedProjectRuleCandidates {
  const byPath = new Map(outcomes.map((outcome) => [outcome.relativePath, outcome] as const));
  const skippedSymlinks: ProjectRuleCandidatePath[] = [];
  const rejectedTargets: RejectedProjectRuleTarget[] = [];
  const validByPath = new Map<ProjectRuleCandidatePath, ProjectRuleTargetFile>();
  let ignoredEmptyAgentsOverride = false;
  let missing = 0;

  for (const relativePath of PROJECT_RULE_CANDIDATE_PATHS) {
    const outcome = byPath.get(relativePath);
    if (!outcome) {
      rejectedTargets.push({ relativePath, reason: "read_error" });
      continue;
    }
    if (outcome.status === "error") {
      rejectedTargets.push({
        relativePath,
        reason: outcome.failure === "binary_file" ? "binary" : "read_error",
      });
      continue;
    }
    const { file } = outcome;
    if (file.isSymlink === true) {
      skippedSymlinks.push(relativePath);
      continue;
    }
    if (file.exists === false) {
      if (outcome.hasUnsavedChanges === true) {
        rejectedTargets.push({ relativePath, reason: "unsaved" });
      } else {
        missing++;
      }
      continue;
    }
    if (file.readOnly === true) {
      rejectedTargets.push({ relativePath, reason: "read_only" });
      continue;
    }
    if (file.truncated === true) {
      rejectedTargets.push({ relativePath, reason: "truncated" });
      continue;
    }
    if (outcome.hasUnsavedChanges === true) {
      rejectedTargets.push({ relativePath, reason: "unsaved" });
      continue;
    }
    if (relativePath === "AGENTS.override.md" && file.contents.trim().length === 0) {
      ignoredEmptyAgentsOverride = true;
      continue;
    }
    validByPath.set(relativePath, {
      relativePath,
      contents: file.contents,
      revision: fileContentRevision(file.contents),
      headings: parseMarkdownRuleHeadings(file.contents),
      collapsedAliases: [],
    });
  }

  const claudeTarget = validByPath.get("CLAUDE.md");
  const agentsTarget = validByPath.get("AGENTS.md");
  if (claudeTarget && isRootAgentsImportStub("CLAUDE.md", claudeTarget.contents)) {
    validByPath.delete("CLAUDE.md");
    if (agentsTarget)
      validByPath.set("AGENTS.md", {
        ...agentsTarget,
        collapsedAliases: [...agentsTarget.collapsedAliases, "CLAUDE.md"],
      });
  }

  const targets = [...validByPath.values()];
  return {
    targets,
    skippedSymlinks,
    rejectedTargets,
    hasNonEmptyAgentsOverride: validByPath.has("AGENTS.override.md"),
    ignoredEmptyAgentsOverride,
    canCreateAgentsMd: missing === PROJECT_RULE_CANDIDATE_PATHS.length,
    initialSelectedPath: targets.length === 1 ? targets[0]!.relativePath : null,
  };
}

export function reconcileProjectRuleDraft(
  draft: ProjectRuleDraftState,
  resolved: ResolvedProjectRuleCandidates,
): ProjectRuleDraftState {
  if (draft.createMode) {
    return resolved.canCreateAgentsMd
      ? { ...draft, selectedPath: "AGENTS.md", placement: { kind: "end" } }
      : {
          ...draft,
          createMode: false,
          selectedPath: resolved.initialSelectedPath,
          placement: { kind: "end" },
        };
  }
  const selected =
    draft.selectedPath !== null
      ? (resolved.targets.find((target) => target.relativePath === draft.selectedPath) ?? null)
      : null;
  if (selected === null) {
    return { ...draft, selectedPath: resolved.initialSelectedPath, placement: { kind: "end" } };
  }
  const { placement } = draft;
  if (
    placement.kind === "heading" &&
    !selected.headings.some((heading) => heading.id === placement.headingId)
  ) {
    return { ...draft, placement: { kind: "end" } };
  }
  return draft;
}

export function buildProjectRuleReview(input: {
  readonly draft: ProjectRuleDraftState;
  readonly resolved: ResolvedProjectRuleCandidates;
}): ProjectRuleReview | null {
  const { draft, resolved } = input;
  const target = resolved.targets.find((item) => item.relativePath === draft.selectedPath);
  if (draft.createMode ? !resolved.canCreateAgentsMd : !target) return null;
  const beforeContents = target?.contents ?? "";
  const spliced = spliceMarkdownRule(
    beforeContents,
    draft.ruleText,
    draft.placement,
    target?.headings,
  );
  if (!spliced) return null;
  return {
    mode: draft.createMode ? "create" : "edit",
    relativePath: target?.relativePath ?? "AGENTS.md",
    beforeContents,
    afterContents: spliced.contents,
    beforeRevision: target?.revision ?? null,
    afterRevision: fileContentRevision(spliced.contents),
    heading: spliced.heading,
    diffLines: spliced.previewLines,
  };
}

export function buildProjectRuleWriteInput(
  review: ProjectRuleReview,
  pinnedCwd: string,
): ProjectWriteFileInput {
  return {
    cwd: pinnedCwd,
    relativePath: review.relativePath,
    contents: review.afterContents,
    ...(review.beforeRevision === null
      ? { createOnly: true }
      : { ifRevisions: [review.beforeRevision] }),
    rejectSymlinks: true,
  };
}

export function buildProjectRuleUndoInput(
  review: ProjectRuleReview,
  cwd: string,
): ProjectWriteFileInput {
  return {
    cwd,
    relativePath: review.relativePath,
    contents: review.beforeContents,
    ifRevisions: [review.afterRevision],
    rejectSymlinks: true,
  };
}

export function classifyProjectRuleWriteError(error: unknown): ProjectRuleWriteFailureKind {
  if (!isProjectWriteFileError(error)) return "other";
  switch (error.failure) {
    case "changed_on_disk":
      return "conflict";
    case "file_already_exists":
      return "already_exists";
    case "symlink_not_allowed":
      return "symlink";
    default:
      return "other";
  }
}

interface EditorState {
  readonly draft: ProjectRuleDraftState;
  readonly resolved: ResolvedProjectRuleCandidates | null;
  readonly review: ProjectRuleReview | null;
  readonly saving: boolean;
  readonly writeError: ReturnType<typeof projectRuleWriteFailureMessage> | null;
}

export function createProjectRuleEditor(
  registry: AtomRegistry.AtomRegistry,
  projects: Pick<
    ReturnType<typeof createProjectEnvironmentAtoms>,
    "readFile" | "writeFile" | "optimisticFile"
  >,
  config: Atom.Atom<ServerConfig | null>,
  context: PinnedProjectRuleContext,
) {
  const { environmentId, cwd } = context;
  const state = Atom.make<EditorState>({
    draft: DEFAULT_DRAFT,
    resolved: null,
    review: null,
    saving: false,
    writeError: null,
  });
  const update = (patch: Partial<EditorState>) =>
    registry.update(state, (current) => ({ ...current, ...patch }));
  const supported = () =>
    registry.get(config)?.environment.capabilities.projectFileWriteGuards === true;
  const unsaved = (relativePath: string) =>
    registry.get(projects.optimisticFile({ environmentId, cwd, relativePath }))?.saved === false;

  async function load() {
    update({ resolved: null, review: null, writeError: null });
    if (!cwd || !supported()) {
      update({ resolved: resolveProjectRuleCandidates([]) });
      return;
    }
    const outcomes = await Promise.all(
      PROJECT_RULE_CANDIDATE_PATHS.map(async (relativePath): Promise<ProjectRuleProbeOutcome> => {
        const result = await executeAtomQuery(
          registry,
          projects.readFile({
            environmentId,
            input: { cwd, relativePath, allowMissing: true, checkSymlink: true },
          }),
          { refresh: true, reportFailure: false },
        );
        if (result._tag === "Success")
          return {
            relativePath,
            status: "ok",
            file: result.value,
            hasUnsavedChanges: unsaved(relativePath),
          };
        const error = squashAtomCommandFailure(result);
        return {
          relativePath,
          status: "error",
          ...(isProjectReadFileError(error) && error.failure ? { failure: error.failure } : {}),
        };
      }),
    );
    const resolved = resolveProjectRuleCandidates(outcomes);
    update({ resolved, draft: reconcileProjectRuleDraft(registry.get(state).draft, resolved) });
  }

  async function write(input: ProjectWriteFileInput) {
    if (!supported() || unsaved(input.relativePath)) return "other" as const;
    const result = await runAtomCommand(
      registry,
      projects.writeFile,
      { environmentId, input },
      { reportFailure: false },
    );
    if (result._tag === "Failure")
      return classifyProjectRuleWriteError(squashAtomCommandFailure(result));
    registry.refresh(
      projects.readFile({ environmentId, input: { cwd, relativePath: input.relativePath } }),
    );
    return null;
  }

  async function save() {
    const { review, saving } = registry.get(state);
    if (!review || saving) return null;
    update({ saving: true, writeError: null });
    const failure = await write(buildProjectRuleWriteInput(review, cwd));
    if (failure) {
      update({
        saving: false,
        writeError: projectRuleWriteFailureMessage(failure, review.relativePath),
      });
      return null;
    }
    const path = review.relativePath;
    return {
      path,
      title: review.mode === "create" ? msg`Created ${{ path }}` : msg`Saved rule to ${{ path }}`,
      undo:
        review.mode === "create"
          ? null
          : async () => {
              const failed = await write(buildProjectRuleUndoInput(review, cwd));
              if (!failed) return null;
              return failed === "conflict" || failed === "symlink"
                ? msg`Could not undo because ${{ path }} changed on disk.`
                : msg("Could not undo rule");
            },
    };
  }
  return {
    view: Atom.make((get) => {
      const current = get(state);
      const { draft, resolved, review, saving } = current;
      const activeTarget = resolved?.targets.find((t) => t.relativePath === draft.selectedPath);
      const placement = draft.placement;
      const heading =
        placement.kind === "heading"
          ? activeTarget?.headings.find((h) => h.id === placement.headingId)
          : null;
      const hostSupported = get(config)?.environment.capabilities.projectFileWriteGuards === true;
      return {
        ...current,
        activeTarget,
        hostSupported,
        loading: !resolved,
        canReview:
          hostSupported &&
          !saving &&
          Boolean((activeTarget || draft.createMode) && draft.ruleText.trim()),
        placementLabel: heading ? formatHeadingOptionLabel(heading) : null,
        showingCreateOffer: resolved?.canCreateAgentsMd && !draft.createMode,
        showingEditor: resolved && (resolved.targets.length > 0 || draft.createMode),
        step: review ? "review" : "compose",
      };
    }),
    load,
    save,
    updateDraft: (change: (current: ProjectRuleDraftState) => ProjectRuleDraftState) =>
      update({ draft: change(registry.get(state).draft), writeError: null }),
    back: () => {
      if (!registry.get(state).saving) update({ review: null, writeError: null });
    },
    enterReview: () => {
      const { draft, resolved, saving } = registry.get(state);
      if (resolved && !saving && supported())
        update({ review: buildProjectRuleReview({ draft, resolved }), writeError: null });
    },
  };
}

export function projectRuleReviewLabel(review: ProjectRuleReview, m: M) {
  if (review.mode === "create") return m(msg("Create AGENTS.md"));
  if (!review.heading) return m(msg`At the end of ${{ path: review.relativePath }}`);
  const heading = formatHeadingOptionLabel(review.heading);
  const next = review.heading.nextHeading;
  return next
    ? m(msg`After ${{ heading }}, before ${{ next: next.title + " (L" + next.line + ")" }}`)
    : m(msg`After ${{ heading }}`);
}

function formatHeadingBreadcrumb(heading: Pick<MarkdownRuleHeading, "breadcrumb">): string {
  return heading.breadcrumb.join(" › ");
}

export function formatHeadingOptionLabel(
  heading: Pick<MarkdownRuleHeading, "breadcrumb" | "line">,
): string {
  return `${formatHeadingBreadcrumb(heading)} (L${heading.line})`;
}

export const PROJECT_RULE_CODEX_OVERRIDE_NOTE = msg(
  "Codex reads AGENTS.override.md instead of AGENTS.md in this folder.",
);

export function projectRuleRejectionLabel(reason: ProjectRuleRejectionReason) {
  switch (reason) {
    case "binary":
      return msg("Binary or non-UTF-8 file");
    case "truncated":
      return msg("File exceeds the 1 MiB text read limit");
    case "read_only":
      return msg("Read-only file");
    case "unsaved":
      return msg("Has unsaved edits in T3 Code");
    case "read_error":
      return msg("Could not be read");
  }
}

function projectRuleWriteFailureMessage(kind: ProjectRuleWriteFailureKind, relativePath: string) {
  switch (kind) {
    case "conflict":
      return msg`${{ path: relativePath }} changed on disk before saving. Your draft was kept. Reload and review again.`;
    case "already_exists":
      return msg`${{ path: relativePath }} was created by another writer before saving. Your draft was kept. Reload and review again.`;
    case "symlink":
      return msg`${{ path: relativePath }} is a symbolic link and cannot be written here. Your draft was kept.`;
    case "other":
      return msg`Could not save ${{ path: relativePath }}. Your draft was kept.`;
  }
}
