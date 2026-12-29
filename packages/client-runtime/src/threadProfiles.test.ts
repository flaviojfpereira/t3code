import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";
import {
  buildThreadProfileEditorModel,
  composeThreadProfileMessage,
  decodeThreadProfiles,
  deleteThreadProfile,
  evaluateThreadProfile,
  findThreadProfile,
  profilesForProject,
  setDraftToolSwitch,
  upsertThreadProfile,
  type ThreadProfileContext,
} from "./threadProfiles.ts";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("project");
const instanceId = ProviderInstanceId.make("codex");
const context = {
  resolve: mSource,
  settings: DEFAULT_SERVER_SETTINGS,
  managedPolicy: undefined,
  hostCapabilities: { repositoryIdentity: true, threadLaunchToolOverrides: true },
  provider: { instanceId, driver: ProviderDriverKind.make("codex"), version: null },
  toolsList: {
    skills: [{ name: "Review", providers: [instanceId], settingsEnabled: true, enabled: true }],
    mcpServers: [
      {
        name: "docs",
        summary: "docs",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: false,
      },
    ],
  },
} satisfies ThreadProfileContext;
const draft = {
  environmentId,
  projectId,
  name: "Review",
  openingInstruction: "  Check risks. ",
  toolOverrides: { skills: { review: true }, mcpServers: { docs: false } },
};

it("keeps profiles local to one project and copies the first message and switches at launch", () => {
  const { profile, profiles } = upsertThreadProfile([], draft, () => "one")!;
  expect(decodeThreadProfiles([null, { ...profile, secret: "omit" }, profile])).toEqual(profiles);
  expect(profilesForProject(profiles, EnvironmentId.make("remote"), projectId)).toEqual([]);
  expect(
    findThreadProfile(profiles, environmentId, ProjectId.make("other"), profile.id),
  ).toBeNull();
  const task = "Check my diff";
  const send = () => composeThreadProfileMessage(profile.openingInstruction, task);
  expect(send()).toBe("Check risks.\n\nCheck my diff");
  const edited = upsertThreadProfile(
    profiles,
    {
      ...profile,
      openingInstruction: "Changed",
      toolOverrides: setDraftToolSwitch(profile.toolOverrides, "skill", "Review", "inherit"),
    },
    () => "two",
  )!;
  expect(edited.profile.toolOverrides).toEqual({ mcpServers: { docs: false } });
  expect(deleteThreadProfile(edited.profiles, profile.id)).toEqual([]);
  expect(profile.toolOverrides).toEqual(draft.toolOverrides);
  expect(send()).toBe("Check risks.\n\nCheck my diff");
  expect(composeThreadProfileMessage(undefined, task)).toBe(task);
});

it("previews explicit defaults and keeps invalid switches visible for removal", () => {
  const preview = evaluateThreadProfile(draft, context);
  expect(preview.blockingReason).toBeNull();
  expect(preview.switches.map((s) => [s.name, s.matchesDefault])).toEqual([
    ["docs", true],
    ["review", true],
  ]);
  expect(
    evaluateThreadProfile(draft, { ...context, hostCapabilities: undefined }).blockingReason,
  ).toMatch(/host/);
  expect(
    evaluateThreadProfile(draft, {
      ...context,
      provider: { ...context.provider, driver: ProviderDriverKind.make("cursor") },
    }).blockingReason,
  ).toMatch(/provider/);
  expect(
    evaluateThreadProfile(draft, {
      ...context,
      managedPolicy: { organization: "ACME", lockedSettings: ["mcpServers.docs.enabled"] },
    }).blockingReason,
  ).toMatch(/Locked/);
  const missing = { ...context, toolsList: { ...context.toolsList, skills: [] } };
  expect(evaluateThreadProfile(draft, missing).blockingReason).toMatch(/missing/);
  expect(buildThreadProfileEditorModel(draft.toolOverrides, missing).skills).toMatchObject([
    { name: "review", state: "on", defaultEnabled: null },
  ]);
});
