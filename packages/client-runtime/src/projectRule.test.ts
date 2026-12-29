import { ProjectWriteFileError, type ProjectReadFileResult } from "@t3tools/contracts/project";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { describe, expect, it } from "vite-plus/test";

import { PROJECT_RULE_CANDIDATE_PATHS } from "@t3tools/shared/projectRuleMarkdown";
import {
  buildProjectRuleReview,
  buildProjectRuleUndoInput,
  buildProjectRuleWriteInput,
  classifyProjectRuleWriteError,
  reconcileProjectRuleDraft,
  resolveProjectRuleCandidates,
  type ProjectRuleCandidatePath,
  type ProjectRuleProbeOutcome,
} from "./projectRule.ts";

function missingOutcome(relativePath: ProjectRuleCandidatePath): ProjectRuleProbeOutcome {
  return {
    relativePath,
    status: "ok",
    file: { relativePath, contents: "", byteLength: 0, truncated: false, exists: false },
  };
}

function fileOutcome(
  relativePath: ProjectRuleCandidatePath,
  contents: string,
  extra?: Partial<ProjectReadFileResult> & { readonly hasUnsavedChanges?: boolean },
): ProjectRuleProbeOutcome {
  const { hasUnsavedChanges, ...fileExtra } = extra ?? {};
  return {
    relativePath,
    status: "ok",
    ...(hasUnsavedChanges !== undefined ? { hasUnsavedChanges } : {}),
    file: {
      relativePath,
      contents,
      byteLength: new TextEncoder().encode(contents).byteLength,
      truncated: false,
      exists: true,
      ...fileExtra,
    },
  };
}

function allMissingExcept(
  overrides: Partial<Record<ProjectRuleCandidatePath, ProjectRuleProbeOutcome>>,
): ReadonlyArray<ProjectRuleProbeOutcome> {
  return PROJECT_RULE_CANDIDATE_PATHS.map((path) => overrides[path] ?? missingOutcome(path));
}

describe("resolveProjectRuleCandidates", () => {
  it("collapses root CLAUDE.md containing only @AGENTS.md into AGENTS.md and preselects it", () => {
    const resolved = resolveProjectRuleCandidates(
      allMissingExcept({
        "AGENTS.md": fileOutcome("AGENTS.md", "# Repo\n\n## Verifying\n\nRun checks.\n"),
        "CLAUDE.md": fileOutcome("CLAUDE.md", "@AGENTS.md\n"),
      }),
    );
    expect(resolved.targets.map((t) => t.relativePath)).toEqual(["AGENTS.md"]);
    expect(resolved.targets[0]?.collapsedAliases).toEqual(["CLAUDE.md"]);
    expect(resolved.initialSelectedPath).toBe("AGENTS.md");
    expect(resolved.canCreateAgentsMd).toBe(false);
  });

  it("never collapses equal contents, nested .claude/CLAUDE.md, or arbitrary imports", () => {
    const resolved = resolveProjectRuleCandidates(
      allMissingExcept({
        "AGENTS.md": fileOutcome("AGENTS.md", "# Same\n"),
        "CLAUDE.md": fileOutcome("CLAUDE.md", "@OTHER.md\n"),
        ".claude/CLAUDE.md": fileOutcome(".claude/CLAUDE.md", "@AGENTS.md\n"),
        "GEMINI.md": fileOutcome("GEMINI.md", "# Same\n"),
      }),
    );
    expect(resolved.targets.map((t) => t.relativePath)).toEqual([
      "AGENTS.md",
      "CLAUDE.md",
      ".claude/CLAUDE.md",
      "GEMINI.md",
    ]);
    expect(resolved.initialSelectedPath).toBeNull();
  });

  it("skips symlink aliases and ignores empty AGENTS.override.md while flagging nonempty override", () => {
    const withEmptyOverrideAndSymlink = resolveProjectRuleCandidates(
      allMissingExcept({
        "AGENTS.md": fileOutcome("AGENTS.md", "# Rules\n"),
        "AGENTS.override.md": fileOutcome("AGENTS.override.md", "   \n"),
        "CLAUDE.md": fileOutcome("CLAUDE.md", "# Rules\n", { isSymlink: true }),
      }),
    );
    expect(withEmptyOverrideAndSymlink.targets.map((t) => t.relativePath)).toEqual(["AGENTS.md"]);
    expect(withEmptyOverrideAndSymlink.skippedSymlinks).toEqual(["CLAUDE.md"]);
    expect(withEmptyOverrideAndSymlink.hasNonEmptyAgentsOverride).toBe(false);
    expect(withEmptyOverrideAndSymlink.ignoredEmptyAgentsOverride).toBe(true);
    expect(withEmptyOverrideAndSymlink.initialSelectedPath).toBe("AGENTS.md");

    const withActiveOverride = resolveProjectRuleCandidates(
      allMissingExcept({
        "AGENTS.md": fileOutcome("AGENTS.md", "# Base\n"),
        "AGENTS.override.md": fileOutcome("AGENTS.override.md", "# Local override\n"),
      }),
    );
    expect(withActiveOverride.targets.map((t) => t.relativePath)).toEqual([
      "AGENTS.md",
      "AGENTS.override.md",
    ]);
    expect(withActiveOverride.hasNonEmptyAgentsOverride).toBe(true);
    expect(withActiveOverride.initialSelectedPath).toBeNull();
  });

  it("rejects binary, truncated, read-only, unsaved, and failed reads and never treats failures as missing", () => {
    const resolved = resolveProjectRuleCandidates(
      allMissingExcept({
        "AGENTS.md": { relativePath: "AGENTS.md", status: "error", failure: "binary_file" },
        "CLAUDE.md": fileOutcome("CLAUDE.md", "# Big\n", { truncated: true }),
        ".claude/CLAUDE.md": fileOutcome(".claude/CLAUDE.md", "# External\n", { readOnly: true }),
        "GEMINI.md": fileOutcome("GEMINI.md", "# Dirty\n", { hasUnsavedChanges: true }),
        ".github/copilot-instructions.md": {
          relativePath: ".github/copilot-instructions.md",
          status: "error",
          failure: "operation_failed",
        },
      }),
    );
    expect(resolved.targets).toEqual([]);
    expect(resolved.canCreateAgentsMd).toBe(false);
    expect(resolved.rejectedTargets.map((r) => [r.relativePath, r.reason])).toEqual([
      ["AGENTS.md", "binary"],
      ["CLAUDE.md", "truncated"],
      [".claude/CLAUDE.md", "read_only"],
      ["GEMINI.md", "unsaved"],
      [".github/copilot-instructions.md", "read_error"],
    ]);

    const allAbsent = resolveProjectRuleCandidates(allMissingExcept({}));
    expect(allAbsent.targets).toEqual([]);
    expect(allAbsent.canCreateAgentsMd).toBe(true);
    for (const outcome of [
      fileOutcome("AGENTS.override.md", ""),
      fileOutcome("CLAUDE.md", "@AGENTS.md"),
      fileOutcome("AGENTS.md", "", { isSymlink: true, exists: false }),
    ]) {
      const result = resolveProjectRuleCandidates(
        allMissingExcept({ [outcome.relativePath]: outcome }),
      );
      expect(result.targets).toEqual([]);
      expect(result.canCreateAgentsMd).toBe(false);
    }
  });
});

describe("review, revision-guarded save/undo, and draft recovery", () => {
  it("builds revision-guarded edit and undo inputs and exclusive create input pinned to cwd", () => {
    const before = "# Rules\n\n## Verifying\n\nRun checks.\n\n## Taste\n\nKeep small.\n";
    const resolved = resolveProjectRuleCandidates(
      allMissingExcept({ "AGENTS.md": fileOutcome("AGENTS.md", before) }),
    );
    const verifying = resolved.targets[0]!.headings[1]!;
    const review = buildProjectRuleReview({
      resolved,
      draft: {
        selectedPath: "AGENTS.md",
        createMode: false,
        placement: { kind: "heading", headingId: verifying.id },
        ruleText: "- Run `vp run check:changed`.",
      },
    });
    expect(review).not.toBeNull();
    expect(review!.beforeRevision).toBe(fileContentRevision(before));

    const writeInput = buildProjectRuleWriteInput(review!, "/worktrees/pinned-a");
    expect(writeInput).toEqual({
      cwd: "/worktrees/pinned-a",
      relativePath: "AGENTS.md",
      contents: review!.afterContents,
      ifRevisions: [fileContentRevision(before)],
      rejectSymlinks: true,
    });

    const undoInput = buildProjectRuleUndoInput(review!, "/worktrees/pinned-a");
    expect(undoInput).toEqual({
      cwd: "/worktrees/pinned-a",
      relativePath: "AGENTS.md",
      contents: before,
      ifRevisions: [review!.afterRevision],
      rejectSymlinks: true,
    });

    const absent = resolveProjectRuleCandidates(allMissingExcept({}));
    const createReview = buildProjectRuleReview({
      resolved: absent,
      draft: {
        selectedPath: "AGENTS.md",
        createMode: true,
        placement: { kind: "end" },
        ruleText: "# Rules\n\n- Use focused tests.",
      },
    });
    expect(buildProjectRuleWriteInput(createReview!, "/worktrees/pinned-b")).toEqual({
      cwd: "/worktrees/pinned-b",
      relativePath: "AGENTS.md",
      contents: "# Rules\n\n- Use focused tests.\n",
      createOnly: true,
      rejectSymlinks: true,
    });
  });

  it("classifies write errors and preserves the draft when the selected heading disappears", () => {
    expect(
      classifyProjectRuleWriteError(
        new ProjectWriteFileError({
          cwd: "/repo",
          relativePath: "AGENTS.md",
          failure: "changed_on_disk",
        }),
      ),
    ).toBe("conflict");
    expect(
      classifyProjectRuleWriteError(
        new ProjectWriteFileError({
          cwd: "/repo",
          relativePath: "AGENTS.md",
          failure: "file_already_exists",
        }),
      ),
    ).toBe("already_exists");
    expect(
      classifyProjectRuleWriteError(
        new ProjectWriteFileError({
          cwd: "/repo",
          relativePath: "CLAUDE.md",
          failure: "symlink_not_allowed",
        }),
      ),
    ).toBe("symlink");

    const resolved = resolveProjectRuleCandidates(
      allMissingExcept({ "AGENTS.md": fileOutcome("AGENTS.md", "# Rules\n") }),
    );
    const reconciled = reconcileProjectRuleDraft(
      {
        selectedPath: "AGENTS.md",
        createMode: false,
        placement: { kind: "heading", headingId: "stale-id" },
        ruleText: "- Still here.",
      },
      resolved,
    );
    expect(reconciled.placement).toEqual({ kind: "end" });
    expect(reconciled.ruleText).toBe("- Still here.");
  });
});
