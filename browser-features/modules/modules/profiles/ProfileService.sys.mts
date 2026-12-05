// SPDX-License-Identifier: MPL-2.0

/**
 * Container-backed browsing profiles.
 *
 * One profile maps to one ContextualIdentityService container. The container's
 * userContextId is the isolation key used by cookies, localStorage, IndexedDB,
 * caches and service workers. Profile metadata is deliberately stored in a
 * pref (like the workspace store) so every window can resolve a tab's profile
 * synchronously during TabOpen and visibility updates.
 */

export interface Profile {
  id: string;
  name: string;
  color: string;
  icon: string;
  userContextId: number;
  createdAt: number;
}

export interface ProfileView extends Profile {
  available: boolean;
  isDefault: boolean;
}

interface ProfileStore {
  schemaVersion: 1;
  profiles: Profile[];
}

interface NativeContainerIdentity {
  userContextId: number;
  name: string;
  color: string;
  icon: string;
  public: boolean;
}

interface ContextualIdentityServiceLike {
  ensureDataReady(): void;
  getPublicIdentityFromId(id: number): NativeContainerIdentity | null;
  getUserContextLabel(id: number): string;
  create(
    name: string,
    icon: string,
    color: string,
  ): NativeContainerIdentity;
  save(): Promise<void>;
  readonly containerColors: string[];
  readonly containerIcons: string[];
}

const { ContextualIdentityService } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
) as { ContextualIdentityService: ContextualIdentityServiceLike };

export const PROFILE_STORE_PREF = "floorp.profiles.v1.store";
export const PROFILE_CHANGED_TOPIC = "floorp-profiles-changed";
export const PROFILE_TAB_ATTRIBUTE = "floorpProfileId";
export const DEFAULT_PROFILE_ID = "default";
const MAX_PROFILES = 20;

const FALLBACK_COLORS = [
  "blue",
  "green",
  "orange",
  "red",
  "purple",
  "yellow",
  "pink",
  "turquoise",
];
const FALLBACK_ICONS = [
  "briefcase",
  "fingerprint",
  "dollar",
  "cart",
  "circle",
  "chill",
];

function uuid(): string {
  return Services.uuid.generateUUID().toString().replaceAll(/[{}]/g, "");
}

function defaultStore(): ProfileStore {
  return {
    schemaVersion: 1,
    profiles: [
      {
        id: DEFAULT_PROFILE_ID,
        name: "Default",
        color: "gray",
        icon: "circle",
        userContextId: 0,
        createdAt: Date.now(),
      },
    ],
  };
}

function isProfile(value: unknown): value is Profile {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.name === "string" &&
    typeof record.color === "string" &&
    typeof record.icon === "string" &&
    Number.isSafeInteger(record.userContextId) &&
    (record.userContextId as number) >= 0 &&
    Number.isSafeInteger(record.createdAt);
}

function parseStore(raw: string): ProfileStore {
  try {
    const parsed = JSON.parse(raw) as Partial<ProfileStore>;
    if (
      parsed.schemaVersion !== 1 ||
      !Array.isArray(parsed.profiles)
    ) {
      return defaultStore();
    }
    const profiles = parsed.profiles.filter(isProfile);
    if (!profiles.some((profile) => profile.userContextId === 0)) {
      profiles.unshift(defaultStore().profiles[0]);
    }
    return {
      schemaVersion: 1,
      profiles: profiles.slice(0, MAX_PROFILES),
    };
  } catch {
    return defaultStore();
  }
}

function containerAvailable(userContextId: number): boolean {
  if (userContextId === 0) return true;
  try {
    return Boolean(
      ContextualIdentityService.getPublicIdentityFromId(userContextId),
    );
  } catch {
    return false;
  }
}

class ProfileServiceImpl {
  private store: ProfileStore | null = null;

  private data(): ProfileStore {
    if (!this.store) {
      let raw = "";
      try {
        raw = Services.prefs.getStringPref(PROFILE_STORE_PREF, "");
      } catch {
        raw = "";
      }
      this.store = raw ? parseStore(raw) : defaultStore();
      if (!raw) this.persist(this.store);
    }
    return this.store;
  }

  private persist(store: ProfileStore): void {
    try {
      Services.prefs.setStringPref(PROFILE_STORE_PREF, JSON.stringify(store));
    } catch (error) {
      console.error("[profiles] failed to persist profile store", error);
    }
  }

  private view(profile: Profile): ProfileView {
    let name = profile.name;
    if (profile.userContextId > 0) {
      try {
        name = ContextualIdentityService.getUserContextLabel(
          profile.userContextId,
        ) || profile.name;
      } catch {
        // keep the stored name
      }
    }
    return {
      ...profile,
      name,
      available: containerAvailable(profile.userContextId),
      isDefault: profile.userContextId === 0,
    };
  }

  init(): void {
    this.data();
  }

  list(): ProfileView[] {
    return this.data().profiles.map((profile) => this.view(profile));
  }

  get(id: string): ProfileView | null {
    const profile = this.data().profiles.find((entry) => entry.id === id);
    return profile ? this.view(profile) : null;
  }

  getDefault(): ProfileView {
    const profile = this.data().profiles.find((entry) =>
      entry.userContextId === 0
    );
    return this.view(profile ?? defaultStore().profiles[0]);
  }

  profileForUserContext(userContextId: number): ProfileView | null {
    if (!Number.isSafeInteger(userContextId) || userContextId < 0) return null;
    const profile = this.data().profiles.find((entry) =>
      entry.userContextId === userContextId
    );
    return profile ? this.view(profile) : null;
  }

  /** True only for real container profiles; the default container is not one. */
  isProfileUserContext(userContextId: number): boolean {
    return userContextId > 0 && this.profileForUserContext(userContextId) !==
        null;
  }

  create(name: string): ProfileView {
    const store = this.data();
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("Profile name is required.");
    }
    if (store.profiles.length >= MAX_PROFILES) {
      throw new Error(`At most ${MAX_PROFILES} profiles are supported.`);
    }
    if (
      store.profiles.some((profile) =>
        profile.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase()
      )
    ) {
      throw new Error(`A profile named "${trimmed}" already exists.`);
    }

    ContextualIdentityService.ensureDataReady();
    const index = store.profiles.length - 1;
    const colors = ContextualIdentityService.containerColors?.length
      ? ContextualIdentityService.containerColors
      : FALLBACK_COLORS;
    const icons = ContextualIdentityService.containerIcons?.length
      ? ContextualIdentityService.containerIcons
      : FALLBACK_ICONS;
    const color = colors[index % colors.length];
    const icon = icons[index % icons.length];
    const identity = ContextualIdentityService.create(trimmed, icon, color);
    Promise.resolve(ContextualIdentityService.save()).catch(
      (error: unknown) => {
        console.error("[profiles] failed to save container", error);
      },
    );

    const profile: Profile = {
      id: uuid(),
      name: trimmed,
      color: identity.color ?? color,
      icon: identity.icon ?? icon,
      userContextId: identity.userContextId,
      createdAt: Date.now(),
    };
    store.profiles.push(profile);
    this.persist(store);
    this.notify();
    return this.view(profile);
  }

  notify(): void {
    try {
      Services.obs.notifyObservers(
        null as unknown as nsISupports,
        PROFILE_CHANGED_TOPIC,
      );
    } catch (error) {
      console.error("[profiles] failed to notify profile change", error);
    }
  }
}

export const ProfileService = new ProfileServiceImpl();
