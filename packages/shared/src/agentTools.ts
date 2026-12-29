import type { AgentToolsList, ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { mergeProjectDisabledSkills } from "./projectSettings.ts";

type EffectiveTools = Pick<ServerSettings, "disabledSkills" | "mcpServers">;

export function threadToolRestriction(
  kind: "mcpServer" | "skill",
  name: string,
  tools: AgentToolsList,
  settings: ServerSettings,
  provider: Pick<ServerProvider, "driver" | "instanceId" | "version">,
  policy?: ManagedPolicySummary,
) {
  if (kind === "skill") {
    if (isManagedSettingPath(policy, "disabledSkills")) return "locked";
    if (!["claudeAgent", "codex", "opencode", "githubCopilot"].includes(provider.driver))
      return "unsupported";
    const skill = tools.skills.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
    if (!skill) return "missing";
    return skill.providers.includes(provider.instanceId) ? null : "unsupported";
  }
  if (isManagedSettingPath(policy, `mcpServers.${name}`)) return "locked";
  if (!tools.mcpServers.some((entry) => entry.name === name)) return "missing";
  if (
    ![
      "claudeAgent",
      "codex",
      "opencode",
      "githubCopilot",
      "cursor",
      "grok",
      "kiro",
      "antigravity",
      "acpRegistry",
      "fx",
    ].includes(provider.driver)
  )
    return "unsupported";
  if (provider.driver === "opencode") {
    const config = settings.providerInstances[provider.instanceId]?.config;
    if (
      config &&
      typeof config === "object" &&
      "serverUrl" in config &&
      typeof config.serverUrl === "string" &&
      config.serverUrl.trim() &&
      !(Number.parseInt(provider.version?.replace(/^v/i, "") ?? "", 10) >= 2)
    )
      return "unsupported";
  }
  return null;
}

export function hasThreadToolOverrides(overrides: ThreadToolOverrides | undefined): boolean {
  return (
    Object.keys(overrides?.mcpServers ?? {}).length > 0 ||
    Object.keys(overrides?.skills ?? {}).length > 0
  );
}

export function normalizeThreadToolOverrides(
  overrides: ThreadToolOverrides | undefined,
): ThreadToolOverrides | undefined {
  if (!overrides || !hasThreadToolOverrides(overrides)) return undefined;
  return {
    ...(Object.keys(overrides.mcpServers ?? {}).length
      ? { mcpServers: overrides.mcpServers! }
      : {}),
    ...(Object.keys(overrides.skills ?? {}).length ? { skills: overrides.skills! } : {}),
  };
}

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = name.toLowerCase();
  return disabledSkills.some((entry) => entry.toLowerCase() === lowered);
}

/** Whether T3 itself gives agents a server named `name`, on the environment or in any project. */
export function isT3McpServer(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  name: string,
): boolean {
  return (
    Object.hasOwn(settings.mcpServers, name) ||
    Object.values(settings.projectSettingsOverrides).some(
      (project) => project?.mcpServers?.[name]?.transport !== undefined,
    )
  );
}

/**
 * Whether T3's agent sessions skip the agent's own server `name`. A server T3 gives agents has its
 * own switch in `mcpServers`, so the list never reaches it.
 */
export function isAgentMcpServerOff(
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  name: string,
): boolean {
  return settings.disabledAgentMcpServers.includes(name) && !isT3McpServer(settings, name);
}

/** Whether a command server starts with every session. A project's own server has its own choice. */
export function mcpServerStartsEagerly(
  settings: Pick<ServerSettings, "eagerMcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId | null | undefined,
  name: string,
): boolean {
  const own =
    projectId == null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.mcpServers?.[name];
  return (own?.transport && own.eager) ?? settings.eagerMcpServers.includes(name);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([name, on]) => Object.hasOwn(other, name) && other[name] === on)
  );
}

/** Equal overrides whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) && switchesEqual(left?.skills, right?.skills)
  );
}

/**
 * Settings' tools with a thread's overrides applied: the thread wins unless a managed policy locks
 * the setting, in which case the managed restriction always wins (including after policy changes).
 * A server the settings don't define is skipped; skill names match ignoring case.
 */
export function applyThreadToolOverrides<Tools extends EffectiveTools>(
  effective: Tools,
  overrides: ThreadToolOverrides | undefined,
  managedPolicy?: ManagedPolicySummary,
): Tools {
  const servers = overrides?.mcpServers ?? {};
  const skills = overrides?.skills ?? {};
  if (Object.keys(servers).length === 0 && Object.keys(skills).length === 0) return effective;
  const mcpServers = Object.fromEntries(
    Object.entries(effective.mcpServers).map(([name, server]) => [
      name,
      Object.hasOwn(servers, name) && !isManagedSettingPath(managedPolicy, `mcpServers.${name}`)
        ? { ...server, enabled: servers[name]! }
        : server,
    ]),
  ) as Tools["mcpServers"];
  const disabledSkills = isManagedSettingPath(managedPolicy, "disabledSkills")
    ? effective.disabledSkills
    : mergeProjectDisabledSkills(
        effective.disabledSkills,
        Object.fromEntries(Object.entries(skills).map(([name, on]) => [name, !on])),
      );
  return { ...effective, mcpServers, disabledSkills };
}
