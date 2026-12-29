import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { mSource } from "gt-i18n";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  dedupeSlashMenuItems,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  providerSkillInstructions,
  otherAgentSkillMenu,
  hasOtherAgentSkill,
  isProviderWorkspaceSnapshotScanning,
  resolveProviderMentionSkillsForCwd,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
  resolveProvidersForCwd,
} from "./providerSkills.ts";

const provider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [{ name: "global" }],
  skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
  workspaceSnapshots: [
    {
      cwd: "/workspace/project-a",
      checkedAt: "2026-01-01T00:01:00.000Z",
      slashCommands: [{ name: "project" }],
      skills: [{ name: "project", path: "/workspace/project-a/SKILL.md", enabled: true }],
    },
  ],
} satisfies ServerProvider;

describe("providerSkillInstructions", () => {
  it.each([
    [
      "---\nname: verify\ndescription: Verification reminder\n---\nRun the relevant checks.\n",
      "Run the relevant checks.",
    ],
    ["\uFEFF---\r\nname: verify\r\n...\r\nRead the diff.\r\n", "Read the diff."],
    ["Read the diff.\n\n---\n\nRun checks.", "Read the diff.\n\n---\n\nRun checks."],
    ["---\nname: empty\n---\n", null],
  ])("inserts the instruction body from %j", (contents, expected) => {
    expect(providerSkillInstructions({ contents: contents!, truncated: false })).toBe(expected);
  });

  it("restricts external links and mismatched responses only for another agent's files", () => {
    const file = { contents: "Check", truncated: false, relativePath: "review/SKILL.md" };
    expect(providerSkillInstructions({ ...file, readOnly: true })).toBe("Check");
    expect(providerSkillInstructions({ ...file, readOnly: true }, file.relativePath)).toBeNull();
    expect(providerSkillInstructions(file, "other/SKILL.md")).toBeNull();
    expect(providerSkillInstructions(file, file.relativePath)).toBe("Check");
  });

  it("refuses missing or partial instructions", () => {
    expect(providerSkillInstructions({ contents: "partial", truncated: true })).toBeNull();
    expect(providerSkillInstructions({ contents: "", truncated: false, exists: false })).toBeNull();
  });
});

describe("getProviderSkillsForSlashMenu", () => {
  it("keeps an enabled skill when a disabled duplicate appears first", () => {
    const enabledSkill = {
      name: "babysit-pr",
      path: "/Users/matt/.agents/skills/babysit-pr/SKILL.md",
      enabled: true,
    };
    const skills = [
      {
        name: "babysit-pr",
        path: "/Users/matt/.codex/skills/babysit-pr/SKILL.md",
        enabled: false,
      },
      enabledSkill,
    ];

    expect(getProviderSkillsForSlashMenu(skills, true)).toEqual([enabledSkill]);
  });
});

describe("getProviderSlashCommandsForSlashMenu", () => {
  // Claude Code reports each user-invocable skill both as a skill and as a native command.
  const skills = [
    { name: "pstack:bro", path: "/plugins/pstack/skills/bro/SKILL.md", enabled: true },
  ];
  const slashCommands = [{ name: "pstack:bro", description: "(pstack) bro" }, { name: "compact" }];

  it("hides a skill's same-named command when skills are hidden from the slash menu", () => {
    expect(getProviderSkillsForSlashMenu(skills, false)).toEqual([]);
    expect(
      getProviderSlashCommandsForSlashMenu(
        slashCommands,
        skills,
        ProviderDriverKind.make("claudeAgent"),
        false,
      ),
    ).toEqual([{ name: "compact" }]);
  });

  it("keeps the first of two commands with one name, which Pi runs", () => {
    const extension = { name: "review", description: "from an extension" };
    const template = { name: "review", description: "from a prompt template" };

    expect(
      getProviderSlashCommandsForSlashMenu(
        [extension, template],
        [],
        ProviderDriverKind.make("pi"),
      ),
    ).toEqual([extension]);
  });

  it("prefers a matching native Antigravity command and keeps the skill as a fallback", () => {
    const driver = ProviderDriverKind.make("antigravity");
    const skill = { name: "review", path: "/review/SKILL.md", enabled: true };
    const command = { name: "Review" };
    const skillItem = { type: "skill", skill };
    const commandItem = { type: "provider-slash-command", command };

    expect(getProviderSlashCommandsForSlashMenu([command], [skill], driver)).toEqual([command]);
    expect(dedupeSlashMenuItems([skillItem, commandItem])).toEqual([commandItem]);
    expect(dedupeSlashMenuItems([skillItem])).toEqual([skillItem]);
    expect(getProviderSlashCommandsForSlashMenu([command], [skill], driver, false)).toEqual([]);
  });
});

describe("workspace provider snapshots", () => {
  it("uses the cwd snapshot after a provider session has populated it", () => {
    expect(resolveProviderSkillsForCwd(provider, "/workspace/project-a")).toEqual([
      { name: "project", path: "/workspace/project-a/SKILL.md", enabled: true },
    ]);
    expect(resolveProviderSlashCommandsForCwd(provider, "/workspace/project-a")).toEqual([
      { name: "project" },
    ]);
  });

  it("links sent messages by retained name until the folder's own scan answers", () => {
    const retained = [
      {
        instanceId: provider.instanceId,
        checkedAt: "2026-01-01T00:02:00.000Z",
        skills: [{ name: "land" }],
      },
    ];
    const perFolder = { ...provider, skills: [] } satisfies ServerProvider;

    // The name alone: another folder's file and description may not be this folder's.
    expect(resolveProviderMentionSkillsForCwd(perFolder, "/workspace/project-b", retained)).toEqual(
      [{ name: "land" }],
    );
    expect(resolveProviderSkillsForCwd(perFolder, "/workspace/project-b")).toEqual([]);
    expect(resolveProviderMentionSkillsForCwd(perFolder, "/workspace/project-a", retained)).toBe(
      provider.workspaceSnapshots[0]?.skills,
    );
    expect(resolveProviderMentionSkillsForCwd(provider, "/workspace/project-b", retained)).toBe(
      provider.skills,
    );
  });

  it("keeps the machine snapshot before this cwd has a provider snapshot", () => {
    expect(resolveProviderSkillsForCwd(provider, "/workspace/project-b")).toEqual(provider.skills);
    expect(resolveProviderSlashCommandsForCwd(provider, null)).toEqual(provider.slashCommands);
  });

  it("lists a project's own models only for that project", () => {
    const projectModel = {
      slug: "uni/medium-gpt",
      name: "Medium GPT",
      isCustom: false,
      capabilities: null,
    } satisfies ServerProvider["models"][number];
    const withProjectModels = {
      ...provider,
      workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
        ...snapshot,
        models: [projectModel],
      })),
    } satisfies ServerProvider;
    const providers = [provider, withProjectModels];

    expect(resolveProvidersForCwd(providers, "/workspace/project-a").map((p) => p.models)).toEqual([
      [],
      [projectModel],
    ]);
    expect(resolveProvidersForCwd(providers, "/workspace/project-a")[0]).toBe(provider);
    expect(resolveProvidersForCwd(providers, "/workspace/project-b")).toBe(providers);
  });
});

describe("provider workspace snapshot refresh atom", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const cwd = "/workspace/project-a";
  const environmentId = EnvironmentId.make("env");
  const withSnapshot = (
    checkedAt: string,
    slashCommandsPending?: boolean,
    fallbackCwd?: string,
  ): ReadonlyArray<ServerProvider> => [
    {
      ...provider,
      workspaceSnapshots: [
        {
          ...provider.workspaceSnapshots[0]!,
          ...(fallbackCwd === undefined ? {} : { fallbackCwd }),
          checkedAt,
          ...(slashCommandsPending ? { slashCommandsPending } : {}),
        },
      ],
    },
  ];
  const noSnapshot: ReadonlyArray<ServerProvider> = [{ ...provider, workspaceSnapshots: [] }];

  type Response = () =>
    | ReadonlyArray<ServerProvider>
    | null
    | Promise<ReadonlyArray<ServerProvider> | null>;

  function setup(
    initialProviders: ReadonlyArray<ServerProvider>,
    initialResponses?: Response[],
    // The client drops a reply whose provider changed while it was in flight.
    options?: { readonly droppedReplies?: number },
  ) {
    let droppedReplies = options?.droppedReplies ?? 0;
    const providersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>(initialProviders);
    const responses: Response[] = [...(initialResponses ?? [])];
    const run = vi.fn(() =>
      Effect.promise(async () => (responses.shift() ?? (() => null))()).pipe(
        Effect.flatMap((providers) => {
          if (providers === null) return Effect.fail("offline");
          if (droppedReplies > 0) droppedReplies -= 1;
          else registry.set(providersAtom, providers);
          return Effect.succeed({ providers });
        }),
      ),
    );
    const family = createProviderWorkspaceSnapshotRefreshAtomFamily({
      providers: () => providersAtom,
      refreshProviders: { label: "refresh", run },
    });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId, instanceId: provider.instanceId, cwd });
    const unmount = registry.mount(atom);
    return { registry, atom, family, providersAtom, responses, run, unmount };
  }

  it("scans a missing snapshot once and skips a repeat inside the TTL", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, family, responses, run, unmount } = setup(noSnapshot);
    // A second composer on the same target shares the scan.
    registry.mount(family({ environmentId, instanceId: provider.instanceId, cwd }))();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: { instanceId: provider.instanceId, cwd },
    });
    responses.push(() => withSnapshot("2026-01-01T00:00:00.000Z"));
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("does not rescan a current snapshot, and rescans once it ages past the TTL", () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:01:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z"));
    expect(run).not.toHaveBeenCalled();
    vi.setSystemTime(Date.parse("2026-01-01T00:05:00.000Z"));
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("asks again for a fallback snapshot on a later check, inside the TTL", async () => {
    const start = "2026-01-01T00:00:00.000Z";
    vi.useFakeTimers({ now: Date.parse(start) });
    const fallback = withSnapshot(start, false, "/workspace");
    const { registry, atom, run, unmount } = setup(fallback, [
      () => fallback,
      () => withSnapshot("2026-01-01T00:00:10.000Z"),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);

    // Time alone asks nothing: only a check does.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    registry.refresh(atom);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);

    // The folder's own snapshot is held for the TTL again.
    await vi.advanceTimersByTimeAsync(10_000);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("cools down a failed scan, then retries on its own while the scan stays pending", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true));
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops retrying after three failed scans until the TTL lapses", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    registry.refresh(atom);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(Date.parse("2026-01-01T00:10:00.000Z"));
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(4);
    unmount();
  });

  it("reports skills loading while a missing snapshot is scanned, until it arrives", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const scanned = withSnapshot("2026-01-01T00:00:00.000Z");
    const { registry, atom, providersAtom, unmount } = setup(noSnapshot, [() => scanned]);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(true);
    registry.set(providersAtom, scanned);
    await vi.advanceTimersByTimeAsync(0);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    unmount();
  });
});

describe("other agents' project skills", () => {
  const cwd = "D:\\work\\project";
  const projectId = ProjectId.make("project");
  const skill = {
    name: "review",
    enabled: true,
    scope: "project",
    path: cwd + "\\.claude\\skills\\review\\SKILL.md",
  };
  const snapshot = { cwd, checkedAt: provider.checkedAt, slashCommands: [], skills: [skill] };
  const claude = {
    ...provider,
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    workspaceSnapshots: [snapshot],
    skills: [skill],
  };
  const second = { ...claude, instanceId: ProviderInstanceId.make("work"), displayName: "Work" };
  const input: Parameters<typeof otherAgentSkillMenu>[0] = {
    environmentId: EnvironmentId.make("remote"),
    projectId,
    cwd,
    draftKey: "draft",
    rangeStart: 0,
    query: "review",
    providers: [provider, claude, second],
    selectedInstanceId: provider.instanceId,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [second.instanceId]: { driver: second.driver, enabled: true } },
    },
    managedPolicy: undefined,
    threadToolOverrides: undefined,
    resolve: mSource,
    search: null,
  };
  const search = {
    key: otherAgentSkillMenu(input)!.key,
    openedAt: Date.parse(snapshot.checkedAt),
    pending: [],
  };

  it("groups matching files on a remote checkout, preserving different paths and rejecting stale choices", () => {
    const providers = [
      provider,
      claude,
      {
        ...second,
        workspaceSnapshots: [
          {
            ...snapshot,
            skills: [
              { ...skill, path: "d:/work/project/./.claude/skills/review/SKILL.md" },
              { ...skill, path: ".work/review/SKILL.md" },
            ],
          },
        ],
      },
    ];
    const menu = otherAgentSkillMenu({ ...input, providers, search });
    expect(menu?.items.map((item) => item.description)).toEqual([
      "Claude, Work · .claude/skills/review/SKILL.md",
      "Work · .work/review/SKILL.md",
    ]);
    const first = menu?.items[0];
    if (first?.type !== "other-agent-skill") throw new Error("Missing skill");
    expect(hasOtherAgentSkill(menu, first.sourceKey)).toBe(true);
    for (const change of [
      { draftKey: "another" },
      { cwd: "D:/elsewhere" },
      { selectedInstanceId: second.instanceId },
      {
        providers: [
          provider,
          {
            ...claude,
            workspaceSnapshots: [{ ...snapshot, checkedAt: "2026-03-01T00:00:00.000Z" }],
          },
        ],
      },
    ]) {
      expect(
        hasOtherAgentSkill(
          otherAgentSkillMenu({ ...input, providers, search, ...change }),
          first.sourceKey,
        ),
      ).toBe(false);
    }
  });

  it("offers retry for missing, expired, fallback and partial scans without using machine skills", () => {
    for (const workspaceSnapshots of [
      [],
      [{ ...snapshot, cwd: "elsewhere" }],
      [{ ...snapshot, checkedAt: "2000-01-01T00:00:00.000Z" }],
      [{ ...snapshot, fallbackCwd: "elsewhere" }],
      [{ ...snapshot, slashCommandsPending: true }],
    ]) {
      const providers = [provider, { ...claude, workspaceSnapshots }];
      expect(otherAgentSkillMenu({ ...input, providers })?.items).toMatchObject([
        { type: "other-agent-search", label: "From other agents" },
      ]);
      expect(otherAgentSkillMenu({ ...input, providers, search })?.items).toMatchObject([
        { retry: claude.instanceId, label: "Claude" },
      ]);
    }
  });

  it("limits the ranked results after searching the full catalog", () => {
    const skills = Array.from({ length: 25 }, (_, i) => ({
      ...skill,
      name: "review-" + i,
      path: "review-" + i + "/SKILL.md",
    }));
    const providers = [
      provider,
      { ...claude, workspaceSnapshots: [{ ...snapshot, skills: [...skills, skill] }] },
    ];
    const menu = otherAgentSkillMenu({ ...input, providers, search });
    expect(menu?.items).toHaveLength(20);
    expect(menu?.items[0]?.label).toBe("review");
  });

  it("requires an enabled, allowed source and a user-invocable project file", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: { [second.instanceId]: { enabled: false } },
          disabledSkills: { blocked: true, restored: true },
        },
      },
      providerInstances: input.settings!.providerInstances,
    };
    const skills = [
      { ...skill, scope: "user" },
      { ...skill, scope: undefined },
      { ...skill, userInvocable: false },
      { ...skill, enabled: false },
      { ...skill, name: "blocked" },
      { ...skill, name: "hidden" },
      ...[
        "acp://skill/review",
        "pi:skill:review",
        "../review",
        "~/.claude/review",
        "D:/elsewhere/review",
        "./~/review",
        ".agents/plugins/review",
      ].map((path) => ({ ...skill, path })),
    ];
    const providers = [
      provider,
      { ...claude, workspaceSnapshots: [{ ...snapshot, skills }] },
      second,
    ];
    const menu = otherAgentSkillMenu({
      ...input,
      providers,
      settings,
      search,
      query: "",
      threadToolOverrides: { skills: { hidden: false } },
    });
    expect(menu?.items).toEqual([]);
    expect(
      otherAgentSkillMenu({
        ...input,
        providers,
        settings,
        search,
        managedPolicy: {
          organization: "Org",
          lockedSettings: [],
          limits: { providers: { allowedDrivers: [provider.driver] } },
        },
      }),
    ).toBeNull();
    expect(
      otherAgentSkillMenu({
        ...input,
        providers: [provider, { ...claude, availability: "unavailable" }],
        search,
      }),
    ).toBeNull();
    expect(
      otherAgentSkillMenu({
        ...input,
        providers: [
          provider,
          {
            ...claude,
            workspaceSnapshots: [{ ...snapshot, skills: [{ ...skill, name: "restored" }] }],
          },
        ],
        settings,
        search,
        query: "",
        threadToolOverrides: { skills: { restored: true } },
      })?.items,
    ).toMatchObject([{ label: "restored" }]);
  });
});
