import { type PinnedProjectRuleContext } from "@t3tools/client-runtime/project-rule";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { getCommandPaletteOpener } from "../commandPaletteStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readThreadShell } from "./entities";
import { projectEnvironment } from "./projects";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";

const canAddProjectRuleAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.capabilities.projectFileWriteGuards !== true) return false;
    if (!get(projectEnvironment.writeFile.permissionAtom(environmentId))) return false;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    return sessionHasScope(session, AuthFilesystemReadScope);
  }),
);

export interface ProjectRuleDialogRequest {
  readonly id: number;
  readonly opener: HTMLElement | null;
  readonly context: PinnedProjectRuleContext;
}

export const projectRuleDialogAtom = Atom.make<ProjectRuleDialogRequest | null>(null).pipe(
  Atom.keepAlive,
);

let nextRequestId = 0;

function resolveThreadWorkspaceCwd(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "worktreePath">,
): string | null {
  const project = readProject({
    environmentId: thread.environmentId,
    projectId: thread.projectId,
  });
  const cwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
  return cwd;
}

export function canAddProjectRuleForThread(
  thread:
    | Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "worktreePath">
    | null
    | undefined,
): boolean {
  if (!thread) return false;
  if (resolveThreadWorkspaceCwd(thread) === null) return false;
  return appAtomRegistry.get(canAddProjectRuleAtom(thread.environmentId));
}

/**
 * Pins the invoking thread's environment and `worktreePath ?? project.workspaceRoot` at open time
 * so a worktree switch or thread navigation mid-review cannot redirect writes.
 */
export function openProjectRuleDialog(threadRef: ScopedThreadRef): boolean {
  const thread = readThreadShell(threadRef);
  if (!thread || !appAtomRegistry.get(canAddProjectRuleAtom(thread.environmentId))) return false;
  const workspace = resolveThreadWorkspaceCwd(thread);
  if (!workspace) return false;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(threadRef.environmentId));
  appAtomRegistry.set(projectRuleDialogAtom, {
    id: ++nextRequestId,
    opener: getCommandPaletteOpener(),
    context: {
      threadRef,
      environmentId: threadRef.environmentId,
      environmentLabel: config?.environment.label ?? String(threadRef.environmentId),
      cwd: workspace,
      branch: thread.branch ?? null,
    },
  });
  return true;
}

export function closeProjectRuleDialog(request: ProjectRuleDialogRequest): void {
  if (appAtomRegistry.get(projectRuleDialogAtom) === request) {
    appAtomRegistry.set(projectRuleDialogAtom, null);
  }
}
