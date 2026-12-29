import {
  decodeThreadProfiles,
  deleteThreadProfile,
  upsertThreadProfile,
  type ThreadProfile,
  type UpsertThreadProfileDraft,
} from "@t3tools/client-runtime/thread-profiles";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { randomUUID } from "./lib/utils";

const THREAD_PROFILE_STORAGE_KEY = "t3code:thread-profiles:v1";

interface PersistedThreadProfileState {
  readonly profiles: ReadonlyArray<ThreadProfile>;
}

interface ThreadProfileStoreState {
  readonly profiles: ReadonlyArray<ThreadProfile>;
  /** Ephemeral per-draft selection only; never persisted so fresh drafts never auto-select a profile. */
  readonly selectedProfileIdByDraftKey: Readonly<Record<string, string>>;
  readonly saveProfile: (draft: UpsertThreadProfileDraft) => ThreadProfile | null;
  readonly removeProfile: (profileId: string) => void;
  readonly selectProfileForDraft: (draftKey: string, profileId: string | null) => void;
}

export const useThreadProfileStore = create<ThreadProfileStoreState>()(
  persist(
    (set) => ({
      profiles: [],
      selectedProfileIdByDraftKey: {},
      saveProfile: (draft) => {
        let saved: ThreadProfile | null = null;
        set((state) => {
          const result = upsertThreadProfile(state.profiles, draft, randomUUID);
          if (result === null) return state;
          saved = result.profile;
          return { profiles: result.profiles };
        });
        return saved;
      },
      removeProfile: (profileId) =>
        set((state) => {
          const nextProfiles = deleteThreadProfile(state.profiles, profileId);
          const nextSelected = Object.fromEntries(
            Object.entries(state.selectedProfileIdByDraftKey).filter(
              ([, selectedId]) => selectedId !== profileId,
            ),
          );
          return {
            profiles: nextProfiles,
            selectedProfileIdByDraftKey: nextSelected,
          };
        }),
      selectProfileForDraft: (draftKey, profileId) =>
        set((state) => {
          if (profileId === null) {
            if (!(draftKey in state.selectedProfileIdByDraftKey)) return state;
            const { [draftKey]: _removed, ...rest } = state.selectedProfileIdByDraftKey;
            return { selectedProfileIdByDraftKey: rest };
          }
          if (state.selectedProfileIdByDraftKey[draftKey] === profileId) return state;
          return {
            selectedProfileIdByDraftKey: {
              ...state.selectedProfileIdByDraftKey,
              [draftKey]: profileId,
            },
          };
        }),
    }),
    {
      name: THREAD_PROFILE_STORAGE_KEY,
      version: 1,
      merge: (saved, state) => ({
        ...state,
        profiles: decodeThreadProfiles(
          (saved as PersistedThreadProfileState | undefined)?.profiles,
        ),
      }),
      partialize: (state): PersistedThreadProfileState => ({
        profiles: state.profiles,
      }),
    },
  ),
);

let activeProfileOpener: (() => void) | null = null;

export function registerThreadProfileDialogOpener(opener: () => void): () => void {
  activeProfileOpener = opener;
  return () => {
    if (activeProfileOpener === opener) activeProfileOpener = null;
  };
}

export function requestOpenThreadProfileDialog(): void {
  activeProfileOpener?.();
}
