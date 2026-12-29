import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable } from "@t3tools/contracts/server";
import {
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import {
  isAbsolutePath,
  isHostPath,
  isWindowsAbsolutePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { type M, msg } from "gt-i18n";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { deadlineStore, toServerClock } from "./clock.ts";
import { getProviderClient } from "./providerClients.ts";
import type { RetainedSkillMentions } from "./state/environmentServers.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";

export function providerSkillInstructions(
  file: Pick<ProjectReadFileResult, "contents" | "exists" | "truncated" | "readOnly"> & {
    readonly relativePath?: string;
  },
  expectedPath?: string,
): string | null {
  if (file.exists === false || file.truncated) return null;
  // Workspace-relative reads mark symlinks resolving outside the checkout as readOnly.
  if (expectedPath !== undefined && (file.readOnly || file.relativePath !== expectedPath))
    return null;
  return maskMarkdownFrontmatter(file.contents).trim() || null;
}

/** A provider names a skill it keeps in memory with a URI (`acp://`, OpenCode's `skill://`). */
export function providerSkillHasFile(skill: Pick<ServerProviderSkill, "path">): boolean {
  return !/^[a-z][a-z\d+.-]*:\/\//i.test(skill.path);
}

export type ProviderSkillSourceKind = "app" | "repo" | "project" | "personal" | "system" | "other";

function normalizePathSeparators(pathValue: string): string {
  return pathValue.replaceAll("\\", "/");
}

/** Lowercase before NFC: lowercasing can leave decomposed text, so composing comes last. */
export function providerSkillSearchText(value: string | undefined): string {
  return value?.toLowerCase().normalize("NFC") ?? "";
}

function skillNameKey({ name }: { readonly name: string }) {
  return providerSkillSearchText(name.trim());
}

export function dedupeProviderSkillsByName(
  skills: ReadonlyArray<ServerProviderSkill>,
): ServerProviderSkill[] {
  const seenNames = new Set<string>();
  return skills.filter((skill) => {
    const normalizedName = skillNameKey(skill);
    if (seenNames.has(normalizedName)) {
      return false;
    }
    seenNames.add(normalizedName);
    return true;
  });
}

/**
 * Exclude disabled and agent-only skills (Claude Code's `user-invocable: false`).
 * Skills the agent cannot start on its own can still be invoked by users in the provider's native form.
 */
export function isProviderSkillUserInvocable(
  skill: Pick<ServerProviderSkill, "enabled" | "userInvocable">,
): boolean {
  return skill.enabled && skill.userInvocable !== false;
}

export function getProviderSkillsForSlashMenu(
  skills: ReadonlyArray<ServerProviderSkill>,
  showSkillsInSlashMenu: boolean,
): ServerProviderSkill[] {
  return showSkillsInSlashMenu
    ? dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable))
    : [];
}

/**
 * Claude Code lists each user-invocable skill as a native command too; those stay hidden even when skills are.
 * Providers whose same-named commands run natively keep them, and `dedupeSlashMenuItems` drops the skill instead.
 * Pi can list an extension command and a prompt template under one name. It runs the first, and menus need unique rows.
 */
export function getProviderSlashCommandsForSlashMenu(
  slashCommands: ReadonlyArray<ServerProviderSlashCommand>,
  skills: ReadonlyArray<ServerProviderSkill>,
  driver: ServerProvider["driver"],
  showSkillsInSlashMenu = true,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seenNames = new Set<string>();
  const commands = slashCommands.filter(({ name }) => {
    if (seenNames.has(name)) return false;
    seenNames.add(name);
    return true;
  });
  if (showSkillsInSlashMenu && getProviderClient(driver)?.nativeCommandsShadowSkills) {
    return commands;
  }

  const skillNames = new Set(skills.filter(isProviderSkillUserInvocable).map(skillNameKey));
  return commands.filter((command) => !skillNames.has(skillNameKey(command)));
}

export function dedupeSlashMenuItems<
  T extends {
    readonly type: string;
    readonly command?: string | ServerProviderSlashCommand;
    readonly skill?: ServerProviderSkill;
  },
>(items: T[]): T[] {
  const commands = new Set<string>();
  for (const item of items) {
    if (item.type === "provider-slash-command" && typeof item.command === "object") {
      commands.add(skillNameKey(item.command));
    }
  }
  return items.filter((item) => !item.skill || !commands.has(skillNameKey(item.skill)));
}

export function resolveProviderSkillSourceKind(
  skill: Pick<ServerProviderSkill, "path" | "scope">,
): ProviderSkillSourceKind {
  const normalizedPath = normalizePathSeparators(skill.path);
  if (normalizedPath.includes("/.codex/plugins/") || normalizedPath.includes("/.agents/plugins/")) {
    return "app";
  }

  const normalizedScope = skill.scope?.trim().toLowerCase();
  switch (normalizedScope) {
    case "repo":
    case "repository":
      return "repo";
    case "project":
    case "workspace":
    case "local":
      return "project";
    case "user":
    case "personal":
      return "personal";
    case "system":
      return "system";
    case undefined:
    case "":
      return "other";
    default:
      return "other";
  }
}

function resolveProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string | null | undefined,
) {
  if (!cwd) return undefined;
  return provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
}

function hasCompleteProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(snapshot && !isProviderWorkspaceSnapshotPending(snapshot));
}

function hasCurrentProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
  nowMs: number,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(
    snapshot &&
    !isProviderWorkspaceSnapshotPending(snapshot) &&
    isProviderWorkspaceSnapshotCurrent(snapshot, nowMs),
  );
}

// The agent reloads skills on these, but the composer's per-cwd skill list is cached separately.
const SKILL_RELOAD_COMMANDS = new Set(["/reload-skills", "/reload-plugins"]);

export function isSkillReloadCommand(prompt: string): boolean {
  return SKILL_RELOAD_COMMANDS.has(prompt.trim().toLowerCase());
}

export function resolveProviderSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["skills"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.skills ?? provider.skills;
}

/** A skill a sent message can name. Only the name is known until the thread's folder is scanned. */
export type ProviderMentionSkill = Pick<ServerProviderSkill, "name"> &
  Partial<Pick<ServerProviderSkill, "displayName" | "description" | "shortDescription" | "path">>;

/**
 * The skills sent messages show as chips. A provider that lists skills per folder has none before
 * the folder's scan answers, so the names kept from its last scan stand in until then. Never offer
 * these as commands: the folder's own skills and overrides are not known yet.
 */
export function resolveProviderMentionSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
  retained: ReadonlyArray<RetainedSkillMentions>,
): ReadonlyArray<ProviderMentionSkill> {
  const snapshot = resolveProviderWorkspaceSnapshot(provider, cwd);
  if (snapshot !== undefined) return snapshot.skills;
  if (provider.skills.length > 0) return provider.skills;
  return (
    retained.find((entry) => entry.instanceId === provider.instanceId)?.skills ?? provider.skills
  );
}

export function resolveProviderSlashCommandsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["slashCommands"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.slashCommands ?? provider.slashCommands;
}

/** A project's own provider config can add models that only its workspace snapshot lists. */
function resolveProviderModelsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["models"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.models ?? provider.models;
}

/** Providers keep their identity unless the cwd has its own catalog. */
export function resolveProvidersForCwd<P extends ServerProvider>(
  providers: ReadonlyArray<P>,
  cwd: string | null | undefined,
): ReadonlyArray<P> {
  const resolved = providers.map((provider) => {
    const models = resolveProviderModelsForCwd(provider, cwd);
    return models === provider.models ? provider : { ...provider, models };
  });
  return resolved.every((provider, index) => provider === providers[index]) ? providers : resolved;
}

const WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS = 10_000;
// A cwd that never scans, such as a deleted worktree, would otherwise retry forever.
const WORKSPACE_SNAPSHOT_MAX_ATTEMPTS = 3;

export interface ProviderWorkspaceSnapshotRefreshState {
  /**
   * When the last scan was requested. A request inside the TTL (the retry
   * cooldown for a fallback snapshot) is not repeated, so a client clock
   * ahead of the server's cannot loop rescans.
   */
  readonly requestedAt: number | null;
  /** A failed scan is not retried before this time. */
  readonly retryNotBefore: number | null;
  /** Failed scans within the current request TTL. */
  readonly failedAttempts: number;
  readonly hadSnapshot: boolean;
  /** The server published a partial snapshot and is still discovering. */
  readonly snapshotPending: boolean;
}

const initialProviderWorkspaceSnapshotRefreshState: ProviderWorkspaceSnapshotRefreshState = {
  requestedAt: null,
  retryNotBefore: null,
  failedAttempts: 0,
  hadSnapshot: false,
  snapshotPending: false,
};

/**
 * Decides whether a composer looking at `cwd` should ask the server to rescan
 * the provider's workspace, and when to look again if a retry is due while the
 * server still reports the scan as pending.
 */
function planProviderWorkspaceSnapshotRefresh(
  previous: ProviderWorkspaceSnapshotRefreshState,
  provider: ServerProvider | null | undefined,
  cwd: string,
  now: number,
): {
  readonly state: ProviderWorkspaceSnapshotRefreshState;
  readonly refresh: boolean;
  readonly recheckAt: number | null;
} {
  const hasSnapshot = hasCompleteProviderWorkspaceSnapshot(provider, cwd);
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  const pending = Boolean(snapshot && isProviderWorkspaceSnapshotPending(snapshot));
  // Losing a snapshot (the server dropped it) lifts both the TTL and the retry
  // cooldown so the scan happens at once.
  const lost = previous.hadSnapshot && !hasSnapshot;
  const requestedAt = lost ? null : previous.requestedAt;
  const retryNotBefore =
    lost || (previous.retryNotBefore !== null && now >= previous.retryNotBefore)
      ? null
      : previous.retryNotBefore;
  const state = {
    requestedAt,
    retryNotBefore,
    failedAttempts:
      lost || (requestedAt !== null && now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)
        ? 0
        : previous.failedAttempts,
    hadSnapshot: hasSnapshot,
    snapshotPending: pending,
  };
  // A fallback snapshot lists another directory's skills because this cwd's folder was missing.
  // Nothing announces the folder's return, so the next checks ask again; the server answers
  // from its cached scan while the folder is still gone.
  const fallback =
    snapshot?.fallbackCwd !== undefined && state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS;
  const refresh =
    (requestedAt === null ||
      now - requestedAt >=
        (fallback ? WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS : PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)) &&
    (fallback || !hasCurrentProviderWorkspaceSnapshot(provider, cwd, now)) &&
    retryNotBefore === null;
  if (refresh) {
    return { state: { ...state, requestedAt: now }, refresh: true, recheckAt: null };
  }
  return { state, refresh: false, recheckAt: pending ? retryNotBefore : null };
}

/**
 * A scan that failed, or finished without a complete snapshot, cools down
 * before retrying. After the last attempt the request marker stays, so only
 * the TTL (or a snapshot loss) lets the next scan through.
 */
function failProviderWorkspaceSnapshotRefresh(
  state: ProviderWorkspaceSnapshotRefreshState,
  requestedAt: number,
  now: number,
  cooldownMs = WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS,
): ProviderWorkspaceSnapshotRefreshState {
  // A newer request, or a snapshot loss, already superseded this one.
  if (state.requestedAt !== requestedAt) return state;
  const failedAttempts = state.failedAttempts + 1;
  if (failedAttempts >= WORKSPACE_SNAPSHOT_MAX_ATTEMPTS) return { ...state, failedAttempts };
  return {
    ...state,
    requestedAt: null,
    retryNotBefore: cooldownMs === 0 ? null : now + cooldownMs,
    failedAttempts,
  };
}

/**
 * A scan is in flight, or the server is still discovering, for a cwd without a
 * complete snapshot, so its skills and commands may still arrive. A failed scan
 * clears `requestedAt`, and exhausted attempts end it, so this cannot stay true
 * for a scan that will not finish.
 */
export function isProviderWorkspaceSnapshotScanning(
  state: ProviderWorkspaceSnapshotRefreshState | undefined,
): boolean {
  return (
    state !== undefined &&
    (state.requestedAt !== null || state.snapshotPending) &&
    !state.hadSnapshot &&
    state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS
  );
}

type WorkspaceSnapshotStatus = "absent" | "pending" | "complete";

function resolveWorkspaceSnapshotStatus(
  provider: ServerProvider | undefined,
  cwd: string,
): WorkspaceSnapshotStatus {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  if (!snapshot) return "absent";
  return isProviderWorkspaceSnapshotPending(snapshot) ? "pending" : "complete";
}

interface ProviderWorkspaceSnapshotRefreshTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}

/**
 * Keeps one environment/provider/cwd workspace snapshot fresh while mounted:
 * reading scans when it is missing or stale, and refreshing re-checks (the
 * composer does as the user types). It owns the retry timer, so the timer dies
 * with the last subscriber.
 */
export function createProviderWorkspaceSnapshotRefreshAtomFamily(input: {
  readonly providers: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly refreshProviders: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly instanceId: ProviderInstanceId; readonly cwd: string };
    },
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >;
}) {
  // Plain-object keys compare structurally (Effect `Equal`/`Hash`).
  const family = Atom.family((target: ProviderWorkspaceSnapshotRefreshTarget) => {
    const { environmentId, instanceId, cwd } = target;
    const key = `${environmentId}:${instanceId}:${cwd}`;
    const findProvider = (providers: ReadonlyArray<ServerProvider> | null) =>
      providers?.find((provider) => provider.instanceId === instanceId);
    const statusAtom = Atom.make((get) =>
      resolveWorkspaceSnapshotStatus(findProvider(get(input.providers(environmentId))), cwd),
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-status:${key}`));
    type Update = (
      state: ProviderWorkspaceSnapshotRefreshState,
    ) => ProviderWorkspaceSnapshotRefreshState;
    const refreshAtom: Atom.Writable<ProviderWorkspaceSnapshotRefreshState, Update> = Atom.writable(
      (get): ProviderWorkspaceSnapshotRefreshState => {
        get(statusAtom);
        // `once`: unrelated provider updates must not trigger a check.
        const provider = findProvider(get.once(input.providers(environmentId)));
        // oxlint-disable-next-line effecttsgo/global-date -- atom read functions are synchronous, so the refresh plan reads the wall clock directly
        const now = Date.now();
        const previous = get.self<ProviderWorkspaceSnapshotRefreshState>();
        const plan = planProviderWorkspaceSnapshotRefresh(
          previous._tag === "Some" ? previous.value : initialProviderWorkspaceSnapshotRefreshState,
          provider,
          cwd,
          now,
        );
        if (plan.recheckAt !== null) {
          get.addFinalizer(deadlineStore(plan.recheckAt).subscribe(() => get.refreshSelf()));
        }
        if (!plan.refresh) return plan.state;
        const registry = get.registry;
        // Outlives this build on purpose: a rebuild must not drop the retry.
        // Once nothing subscribes, the retry state dies with the node; writing
        // would recreate and rebuild it, which scans again with no subscriber.
        const retry = (cooldownMs?: number) => {
          const node = registry.getNodes().get(refreshAtom);
          if (node === undefined || node.canBeRemoved) return;
          registry.set(refreshAtom, (state) =>
            // oxlint-disable-next-line effecttsgo/global-date -- the retry callback runs outside Effect and stamps when the failure happened
            failProviderWorkspaceSnapshotRefresh(state, now, Date.now(), cooldownMs),
          );
        };
        const retryLater = () => retry();
        void runAtomCommand(
          registry,
          input.refreshProviders,
          { environmentId, input: { instanceId, cwd } },
          { reportFailure: false },
        ).then((result) => {
          const refreshedProvider =
            result._tag === "Success" ? findProvider(result.value.providers) : undefined;
          const snapshot =
            refreshedProvider && resolveProviderWorkspaceSnapshot(refreshedProvider, cwd);
          // A new server timestamp proves progress even when the client clock is ahead.
          // oxlint-disable-next-line effecttsgo/global-date
          const completedAt = Date.now();
          const refreshed =
            hasCompleteProviderWorkspaceSnapshot(refreshedProvider, cwd) &&
            (hasCurrentProviderWorkspaceSnapshot(refreshedProvider, cwd, completedAt) ||
              snapshot?.checkedAt !==
                (provider && resolveProviderWorkspaceSnapshot(provider, cwd))?.checkedAt);
          if (!refreshed) return retryLater();
          // A reply is dropped when the provider changed while it was in flight, such as a
          // SessionStart rescan; ask again at once for the snapshot that change produced.
          const held = findProvider(registry.get(input.providers(environmentId)));
          if (!hasCompleteProviderWorkspaceSnapshot(held, cwd)) retry(0);
        }, retryLater);
        return plan.state;
      },
      (ctx, update: Update) => {
        ctx.setSelf(update(ctx.get(refreshAtom)));
        ctx.refreshSelf();
      },
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-refresh:${key}`));
    return refreshAtom;
  });
  return (
    target: ProviderWorkspaceSnapshotRefreshTarget,
  ): Atom.Atom<ProviderWorkspaceSnapshotRefreshState> =>
    family({ environmentId: target.environmentId, instanceId: target.instanceId, cwd: target.cwd });
}

function skillScore(skill: ServerProviderSkill, label: string, query: string) {
  const match = (value: string | undefined, base: number, fuzzyBase?: number) =>
    scoreQueryMatch({
      value: providerSkillSearchText(value),
      query,
      exactBase: base,
      prefixBase: base + 2,
      boundaryBase: base + 4,
      includesBase: base + 6,
      ...(fuzzyBase === undefined ? {} : { fuzzyBase }),
      ...(base === 0 ? { boundaryMarkers: ["-", "_", "/"] } : {}),
    }) ?? Infinity;
  return Math.min(
    match(skill.name, 0, 100),
    match(label, 1, 110),
    match(skill.shortDescription, 20),
    match(skill.description, 30),
  );
}

function skillQuery(query: string) {
  return providerSkillSearchText(normalizeSearchQuery(query, { trimLeadingPattern: /^\p{Sc}+/u }));
}

const SKILL_RESULT_LIMIT = 20;

export function mobileSkillMatches(
  skills: ServerProvider["skills"],
  query: string,
  expand: boolean,
) {
  const enabled = dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable)).filter(
    (skill) => !expand || providerSkillHasFile(skill),
  );
  const term = skillQuery(query);
  if (!term) return enabled.slice(0, SKILL_RESULT_LIMIT);
  const ranked: Array<{ item: ServerProviderSkill; score: number; tieBreaker: string }> = [];
  for (const skill of enabled) {
    const label = providerSkillSearchText(skill.displayName ?? skill.name);
    const score = skillScore(skill, label, term);
    if (score !== Infinity) {
      insertRankedSearchResult(
        ranked,
        { item: skill, score, tieBreaker: `${label}\u0000${skill.name}` },
        SKILL_RESULT_LIMIT,
      );
    }
  }
  return ranked.map(({ item }) => item);
}

export interface OtherAgentSearch {
  readonly key: string;
  readonly openedAt: number;
  readonly pending: readonly ProviderInstanceId[];
}

export type OtherAgentItem = {
  readonly id: string;
  readonly label: string;
  readonly description: string;
} & (
  | {
      readonly type: "other-agent-search";
      readonly retry?: ProviderInstanceId;
    }
  | {
      readonly type: "other-agent-skill";
      readonly relativePath: string;
      readonly providersLabel: string;
      readonly sourceKey: string;
    }
);

function projectSkillPath(skill: ServerProviderSkill, cwd: string) {
  const source = resolveProviderSkillSourceKind(skill);
  if (source !== "project" && source !== "repo") return null;
  const path = isAbsolutePath(skill.path) ? workspaceRelativeFilePath(skill.path, cwd) : skill.path;
  if (!path || path.startsWith("\\")) return null;
  // A relative read must stay relative after removing dot segments, including on a remote Windows host.
  const parts = (isWindowsAbsolutePath(cwd) ? path.replaceAll("\\", "/") : path).split("/");
  const relative = parts.filter((part) => part && part !== ".").join("/");
  if (
    !relative ||
    parts.includes("..") ||
    isHostPath(relative) ||
    /[:\\]/.test(relative) ||
    /^\.(?:agents|codex)\/plugins\//.test(relative)
  )
    return null;
  return relative;
}

function currentSkillSnapshot(provider: ServerProvider, cwd: string, openedAt: number) {
  const snapshot = resolveProviderWorkspaceSnapshot(provider, cwd);
  return snapshot &&
    snapshot.fallbackCwd === undefined &&
    !isProviderWorkspaceSnapshotPending(snapshot) &&
    isProviderWorkspaceSnapshotCurrent(snapshot, openedAt)
    ? snapshot
    : undefined;
}

export function otherAgentSkillMenu(input: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly projectId: ProjectId | null;
  readonly draftKey: string | null;
  readonly rangeStart: number;
  readonly query: string;
  readonly providers: readonly ServerProvider[];
  readonly selectedInstanceId: ProviderInstanceId | undefined;
  readonly settings: ServerSettings | null;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly threadToolOverrides: ThreadToolOverrides | undefined;
  readonly search: OtherAgentSearch | null;
  readonly resolve: M;
}) {
  const { environmentId, cwd, projectId, draftKey, selectedInstanceId, settings, search, resolve } =
    input;
  if (!environmentId || !cwd || !projectId || !draftKey || !selectedInstanceId || !settings)
    return null;
  const sources = input.providers.filter(
    (provider) =>
      provider.instanceId !== selectedInstanceId &&
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.status !== "disabled" &&
      provider.status !== "error" &&
      provider.auth.status !== "unauthenticated" &&
      isManagedDriverAllowed(input.managedPolicy, provider.driver) &&
      resolveReportedProviderEnabled(settings, projectId, provider),
  );
  if (!sources.length) return null;

  const key = JSON.stringify([
    environmentId,
    projectId,
    cwd,
    draftKey,
    selectedInstanceId,
    input.rangeStart,
  ]);
  const context = { key, environmentId, cwd, sources };
  if (search?.key !== key) {
    const open: OtherAgentItem = {
      type: "other-agent-search",
      id: "other-agent-skills:open",
      label: resolve(msg("From other agents")),
      description: resolve(msg("Search this checkout for project skills")),
    };
    return { ...context, open: false, scanning: false, items: [open] as OtherAgentItem[] };
  }
  const actions: OtherAgentItem[] = [];
  const grouped = new Map<
    string,
    { skill: ServerProviderSkill; relativePath: string; names: string[]; revisions: string[] }
  >();
  const pathKey = (path: string) => (isWindowsAbsolutePath(cwd) ? path.toLowerCase() : path);
  const current = input.providers.find((provider) => provider.instanceId === selectedInstanceId);
  const own = new Set<string>();
  if (current) {
    for (const skill of resolveProviderSkillsForCwd(current, cwd)) {
      const path = projectSkillPath(skill, cwd);
      if (path && isProviderSkillUserInvocable(skill)) own.add(pathKey(path));
    }
  }
  const disabled = applyThreadToolOverrides(
    resolveProjectSettings(settings, projectId).settings,
    input.threadToolOverrides,
  ).disabledSkills;
  for (const provider of sources) {
    const snapshot = currentSkillSnapshot(provider, cwd, search.openedAt);
    if (!snapshot) {
      if (!search.pending.includes(provider.instanceId)) {
        actions.push({
          type: "other-agent-search",
          retry: provider.instanceId,
          id: `other-skill-retry:${provider.instanceId}`,
          label: resolveProviderInstanceDisplayName(provider),
          description: resolve(msg({ context: "skill scan state" })`Unknown`),
        });
      }
      continue;
    }
    const name = resolveProviderInstanceDisplayName(provider);
    for (const skill of snapshot.skills) {
      if (!isProviderSkillUserInvocable(skill) || isSkillDisabled(disabled, skill.name)) continue;
      const relativePath = projectSkillPath(skill, cwd);
      if (!relativePath) continue;
      const id = pathKey(relativePath);
      if (own.has(id)) continue;
      let group = grouped.get(id);
      if (!group) {
        group = { skill, relativePath, names: [], revisions: [] };
        grouped.set(id, group);
      }
      if (!group.names.includes(name)) group.names.push(name);
      group.revisions.push(JSON.stringify([provider.instanceId, snapshot.checkedAt, skill.name]));
    }
  }
  const query = skillQuery(input.query);
  const ranked: Array<{ item: OtherAgentItem; score: number; tieBreaker: string }> = [];
  for (const { skill, relativePath, names, revisions } of grouped.values()) {
    const label = formatProviderSkillDisplayName(skill);
    const providersLabel = names.join(", ");
    const description = `${providersLabel} · ${relativePath}`;
    const score = query ? skillScore(skill, label, query) : 0;
    if (score === Infinity && !providerSkillSearchText(description).includes(query)) continue;
    const item: OtherAgentItem = {
      type: "other-agent-skill",
      id: `other-skill:${relativePath}`,
      label,
      description,
      relativePath,
      providersLabel,
      sourceKey: JSON.stringify([key, relativePath, revisions]),
    };
    insertRankedSearchResult(
      ranked,
      { item, score, tieBreaker: `${label}\u0000${relativePath}` },
      SKILL_RESULT_LIMIT,
    );
  }
  return {
    ...context,
    open: true,
    scanning: search.pending.length > 0,
    items: [...ranked.map(({ item }) => item), ...actions],
  };
}

export type OtherAgentSkillMenu = ReturnType<typeof otherAgentSkillMenu>;

export function scanOtherAgentSkills(
  registry: AtomRegistry.AtomRegistry,
  refresh: Parameters<
    typeof createProviderWorkspaceSnapshotRefreshAtomFamily
  >[0]["refreshProviders"],
  menu: OtherAgentSkillMenu,
  action: Extract<OtherAgentItem, { type: "other-agent-search" }>,
  setSearch: (update: (previous: OtherAgentSearch | null) => OtherAgentSearch | null) => void,
) {
  if (!menu || !menu.items.includes(action)) return;
  const { key, environmentId, cwd } = menu;
  // Check age once per explicit search, so typing cannot expire the results under the cursor.
  // oxlint-disable-next-line effecttsgo/global-date -- synchronous menu action
  const openedAt = toServerClock(environmentId, Date.now());
  const pending = action.retry
    ? [action.retry]
    : menu.sources
        .filter((provider) => !currentSkillSnapshot(provider, cwd, openedAt))
        .map((provider) => provider.instanceId);
  setSearch((previous) =>
    previous?.key === key
      ? { ...previous, pending: [...previous.pending, ...pending] }
      : { key, openedAt, pending },
  );
  for (const instanceId of pending) {
    // The command coalesces concurrent scans and publishes completed snapshots in the environment.
    void runAtomCommand(
      registry,
      refresh,
      { environmentId, input: { instanceId, cwd } },
      { reportFailure: false },
    ).then(() =>
      setSearch((previous) =>
        previous?.key === key
          ? { ...previous, pending: previous.pending.filter((id) => id !== instanceId) }
          : previous,
      ),
    );
  }
}

export function hasOtherAgentSkill(menu: OtherAgentSkillMenu, sourceKey: string) {
  return (
    menu?.items.some(
      (item) => item.type === "other-agent-skill" && item.sourceKey === sourceKey,
    ) === true
  );
}
