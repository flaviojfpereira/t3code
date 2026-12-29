import { type AgentToolsList, ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { threadToolRestriction, normalizeThreadToolOverrides } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type M, msg } from "gt-i18n";

export const THREAD_PROFILE_NAME_MAX_CHARS = 80;
export const THREAD_PROFILE_OPENING_INSTRUCTION_MAX_CHARS = 12_000;

export const ThreadProfile = Schema.Struct({
  id: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  name: TrimmedNonEmptyString,
  openingInstruction: Schema.optionalKey(Schema.String),
  toolOverrides: ThreadToolOverrides.pipe(
    Schema.withDecodingDefault(Effect.succeed({} as ThreadToolOverrides)),
  ),
});
export type ThreadProfile = typeof ThreadProfile.Type;

export type ThreadProfileSwitchState = "inherit" | "on" | "off";

const HOST_INCOMPATIBLE_PROFILE_MESSAGE = msg(
  "This host does not support thread profiles. Update the host before launching with a profile.",
);

export const THREAD_PROFILE_SWITCH_NOTE = msg(
  "Enabling a skill makes it available to the agent without invoking it. Independently configured native servers may remain available.",
);

const decodeSingleProfile = Schema.decodeUnknownOption(ThreadProfile);

/** Decodes saved profiles one by one so one unreadable entry cannot hide the rest. */
export function decodeThreadProfiles(raw: unknown): ReadonlyArray<ThreadProfile> {
  if (!Array.isArray(raw)) return [];
  const decoded: ThreadProfile[] = [];
  const seenIds = new Set<string>();
  for (const entry of raw) {
    const parsed = decodeSingleProfile(entry);
    if (Option.isNone(parsed)) continue;
    const profile = parsed.value;
    if (seenIds.has(profile.id)) continue;
    seenIds.add(profile.id);
    const normalized = normalizeThreadToolOverrides(profile.toolOverrides) ?? {};
    const opening = profile.openingInstruction?.trim();
    decoded.push({
      ...profile,
      ...(opening && opening.length > 0 ? { openingInstruction: opening } : {}),
      toolOverrides: normalized,
    });
  }
  return decoded;
}

export function isHostCompatibleForThreadProfiles(
  capabilities: ExecutionEnvironmentDescriptor["capabilities"] | undefined,
): boolean {
  return capabilities?.threadLaunchToolOverrides === true;
}

export function profilesForProject(
  profiles: ReadonlyArray<ThreadProfile>,
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ReadonlyArray<ThreadProfile> {
  return profiles
    .filter((profile) => profile.environmentId === environmentId && profile.projectId === projectId)
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function findThreadProfile(
  profiles: ReadonlyArray<ThreadProfile>,
  environmentId: EnvironmentId | null | undefined,
  projectId: ProjectId | null | undefined,
  profileId: string | null | undefined,
): ThreadProfile | null {
  if (!environmentId || !projectId || !profileId) return null;
  return (
    profiles.find(
      (profile) =>
        profile.id === profileId &&
        profile.environmentId === environmentId &&
        profile.projectId === projectId,
    ) ?? null
  );
}

export interface UpsertThreadProfileDraft {
  readonly id?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly openingInstruction?: string | undefined;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
}

export function upsertThreadProfile(
  profiles: ReadonlyArray<ThreadProfile>,
  draft: UpsertThreadProfileDraft,
  createId: () => string,
): { readonly profiles: ReadonlyArray<ThreadProfile>; readonly profile: ThreadProfile } | null {
  const name = draft.name.trim().slice(0, THREAD_PROFILE_NAME_MAX_CHARS);
  if (name.length === 0) return null;
  const trimmedInstruction = draft.openingInstruction
    ?.trim()
    .slice(0, THREAD_PROFILE_OPENING_INSTRUCTION_MAX_CHARS);
  const toolOverrides = normalizeThreadToolOverrides(draft.toolOverrides) ?? {};
  const id = draft.id?.trim() || createId();
  const profile: ThreadProfile = {
    id,
    environmentId: draft.environmentId,
    projectId: draft.projectId,
    name,
    ...(trimmedInstruction && trimmedInstruction.length > 0
      ? { openingInstruction: trimmedInstruction }
      : {}),
    toolOverrides,
  };
  const existingIndex = profiles.findIndex((entry) => entry.id === id);
  if (
    existingIndex !== -1 &&
    (profiles[existingIndex]?.projectId !== draft.projectId ||
      profiles[existingIndex]?.environmentId !== draft.environmentId)
  )
    return null;
  const next =
    existingIndex === -1
      ? [...profiles, profile]
      : profiles.map((entry, index) => (index === existingIndex ? profile : entry));
  return { profiles: next, profile };
}

export function deleteThreadProfile(
  profiles: ReadonlyArray<ThreadProfile>,
  profileId: string,
): ReadonlyArray<ThreadProfile> {
  return profiles.filter((profile) => profile.id !== profileId);
}

/**
 * Composes the first user message by prepending the profile's opening instruction above the task.
 * Never mutates the caller's draft; returns `taskText` untouched when no instruction is set.
 */
export function composeThreadProfileMessage(
  openingInstruction: string | null | undefined,
  taskText: string,
): string {
  const instruction = openingInstruction?.trim() ?? "";
  if (instruction.length === 0) return taskText;
  if (taskText.trim().length === 0) return instruction;
  return `${instruction}\n\n${taskText}`;
}

export function setDraftToolSwitch(
  overrides: ThreadToolOverrides | undefined,
  kind: "mcpServer" | "skill",
  name: string,
  state: ThreadProfileSwitchState,
): ThreadToolOverrides {
  const mcpServers = { ...overrides?.mcpServers };
  const skills = { ...overrides?.skills };
  if (kind === "mcpServer") {
    if (state === "inherit") delete mcpServers[name];
    else mcpServers[name] = state === "on";
  } else {
    const lowered = name.toLowerCase();
    for (const existingKey of Object.keys(skills)) {
      if (existingKey.toLowerCase() === lowered) delete skills[existingKey];
    }
    if (state !== "inherit") skills[name] = state === "on";
  }
  return normalizeThreadToolOverrides({ mcpServers, skills }) ?? {};
}

function readDraftToolSwitch(
  overrides: ThreadToolOverrides | undefined,
  kind: "mcpServer" | "skill",
  name: string,
): ThreadProfileSwitchState {
  if (kind === "mcpServer") {
    const map = overrides?.mcpServers;
    if (!map || !Object.hasOwn(map, name)) return "inherit";
    return map[name] ? "on" : "off";
  }
  const lowered = name.toLowerCase();
  for (const [key, value] of Object.entries(overrides?.skills ?? {})) {
    if (key.toLowerCase() === lowered) return value ? "on" : "off";
  }
  return "inherit";
}

export interface ThreadProfileContext {
  readonly resolve: M;
  readonly toolsList: AgentToolsList | undefined;
  readonly settings: ServerSettings | undefined;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly provider: Pick<ServerProvider, "instanceId" | "driver" | "version"> | null;
  readonly hostCapabilities: ExecutionEnvironmentDescriptor["capabilities"] | undefined;
}

type ToolKind = "mcpServer" | "skill";

function restriction(kind: ToolKind, name: string, context: ThreadProfileContext) {
  const { toolsList, provider, settings, managedPolicy, resolve } = context;
  if (!toolsList || !settings || !provider) return resolve(msg("Project tools are unavailable."));
  switch (threadToolRestriction(kind, name, toolsList, settings, provider, managedPolicy)) {
    case "locked":
      return resolve(msg("Locked by your organization."));
    case "missing":
      return resolve(msg("This tool is missing from the project."));
    case "unsupported":
      return resolve(msg("This provider cannot apply this switch."));
    case null:
      return null;
  }
}

export function evaluateThreadProfile(
  profile: Pick<ThreadProfile, "openingInstruction" | "toolOverrides">,
  context: ThreadProfileContext,
) {
  const { toolOverrides } = profile;
  const switches = (["mcpServer", "skill"] as const).flatMap((kind) =>
    Object.entries((kind === "skill" ? toolOverrides.skills : toolOverrides.mcpServers) ?? {}).map(
      ([name, requested]) => {
        const tool =
          kind === "skill"
            ? context.toolsList?.skills.find(
                (entry) => entry.name.toLowerCase() === name.toLowerCase(),
              )
            : context.toolsList?.mcpServers.find((entry) => entry.name === name);
        return {
          kind,
          name,
          requested,
          matchesDefault: tool?.settingsEnabled === requested,
          reason: restriction(kind, name, context),
        };
      },
    ),
  );
  return {
    openingInstruction: profile.openingInstruction?.trim() || null,
    switches,
    blockingReason: !isHostCompatibleForThreadProfiles(context.hostCapabilities)
      ? context.resolve(HOST_INCOMPATIBLE_PROFILE_MESSAGE)
      : (switches.find((entry) => entry.reason !== null)?.reason ?? null),
  };
}
export type EvaluatedThreadProfile = ReturnType<typeof evaluateThreadProfile>;

export function buildThreadProfileEditorModel(
  overrides: ThreadToolOverrides,
  context: ThreadProfileContext,
) {
  function rows(kind: ToolKind) {
    const tools =
      (kind === "skill" ? context.toolsList?.skills : context.toolsList?.mcpServers) ?? [];
    const key = (name: string) => (kind === "skill" ? name.toLowerCase() : name);
    const available = new Map(tools.map((tool) => [key(tool.name), tool]));
    const names = new Set(available.keys());
    for (const name of Object.keys(
      (kind === "skill" ? overrides.skills : overrides.mcpServers) ?? {},
    )) {
      if (!available.has(key(name))) names.add(name);
    }
    return [...names].map((id) => {
      const tool = available.get(id);
      const name = tool?.name ?? id;
      return {
        kind,
        name,
        state: readDraftToolSwitch(overrides, kind, name),
        defaultEnabled: tool?.settingsEnabled ?? null,
        subtitle: tool && "summary" in tool ? tool.summary : tool?.description,
        definedBy: tool && "definedBy" in tool ? tool.definedBy : undefined,
        unavailableReason: restriction(kind, name, context),
      };
    });
  }
  return { mcpServers: rows("mcpServer"), skills: rows("skill") };
}
export type ThreadProfileEditorRow = ReturnType<
  typeof buildThreadProfileEditorModel
>["skills"][number];
