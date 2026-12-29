import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  type ResolvedMcpServer,
  type ThreadToolOverrides,
  mcpServerTransportSummary,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderWorkspaceSnapshotCurrent, type ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  applyThreadToolOverrides,
  hasThreadToolOverrides,
  isSkillDisabled,
  isT3McpServer,
  mcpServerStartsEagerly,
  threadToolRestriction,
} from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";

import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  managedPolicy?: ManagedPolicySummary,
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(
    resolveProjectSettings(settings, projectId).settings,
    threadOverrides,
    managedPolicy,
  );
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, { transport }]) => ({
      name,
      transport,
      ...(transport.type === "stdio" && mcpServerStartsEagerly(settings, projectId, name)
        ? { eager: true }
        : {}),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  // A server T3 itself gives the agent has its own switch; the list only reaches the agent's own.
  const agentServersOff = settings.disabledAgentMcpServers.filter(
    (name) => !isT3McpServer(settings, name),
  );
  return agentTools(servers, effective.disabledSkills, agentServersOff);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  const fingerprint =
    servers.length === 0 && disabledSkills.length === 0 && disabledAgentMcpServers.length === 0
      ? ""
      : JSON.stringify({ servers, disabledSkills, disabledAgentMcpServers });
  return {
    servers,
    disabledSkills,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    fingerprint,
  };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
}): AgentToolsList {
  const project = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(project, input.overrides, input.managedPolicy);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}

export const validateServerThreadToolOverrides = Effect.fn("validateServerThreadToolOverrides")(
  function* (input: {
    readonly overrides: ThreadToolOverrides | undefined;
    readonly settings: ServerSettings;
    readonly managedPolicy: ManagedPolicySummary | undefined;
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
    readonly registry: ProviderRegistry.ProviderRegistry["Service"];
    readonly cwd: string | undefined;
    readonly preparingWorktree?: boolean;
  }) {
    const { overrides, settings, projectId, instanceId, registry, managedPolicy, cwd } = input;
    if (!hasThreadToolOverrides(overrides)) return undefined;
    const checkSkills = Object.keys(overrides?.skills ?? {}).length > 0;
    const providers =
      checkSkills && cwd
        ? yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd })
        : yield* registry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    if (!provider?.enabled) return `Provider "${instanceId}" is unavailable for tool overrides.`;
    if (checkSkills && !input.preparingWorktree) {
      const snapshot = provider.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
      if (
        !snapshot ||
        snapshot.fallbackCwd ||
        snapshot.slashCommandsPending ||
        !isProviderWorkspaceSnapshotCurrent(snapshot, yield* Clock.currentTimeMillis)
      ) {
        return "Could not verify skills in the selected checkout.";
      }
    }
    const tools = listAgentTools({
      settings,
      projectId,
      overrides: undefined,
      providers: [provider],
      cwd,
    });
    for (const kind of ["mcpServer", "skill"] as const) {
      const switches = kind === "skill" ? overrides?.skills : overrides?.mcpServers;
      const seen = new Set<string>();
      for (const name of Object.keys(switches ?? {})) {
        if (kind === "skill" && seen.has(name.toLowerCase())) return `Duplicate skill "${name}".`;
        seen.add(name.toLowerCase());
        const reason = threadToolRestriction(kind, name, tools, settings, provider, managedPolicy);
        // A new worktree's skills are known only after checkout and setup.
        if (kind === "skill" && input.preparingWorktree && reason === "missing") continue;
        if (reason)
          return `${kind === "skill" ? "Skill" : "MCP server"} "${name}" is ${reason} for this launch.`;
      }
    }
    return undefined;
  },
);
