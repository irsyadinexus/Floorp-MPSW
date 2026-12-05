// SPDX-License-Identifier: MPL-2.0

/** Chrome-side access to the privileged profile registry. */

export interface ProfileView {
  id: string;
  name: string;
  color: string;
  icon: string;
  userContextId: number;
  createdAt: number;
  available: boolean;
  isDefault: boolean;
}

interface ProfileServiceLike {
  init(): void;
  list(): ProfileView[];
  get(id: string): ProfileView | null;
  getDefault(): ProfileView;
  profileForUserContext(userContextId: number): ProfileView | null;
  isProfileUserContext(userContextId: number): boolean;
  create(name: string): ProfileView;
  notify(): void;
}

function browserUserContextId(browser: unknown): number {
  if (
    browser === null || typeof browser !== "object" ||
    !("userContextId" in browser)
  ) {
    return 0;
  }
  const value = browser.userContextId;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;
}

export function getProfileService(): ProfileServiceLike {
  return (ChromeUtils.importESModule(
    "resource://noraneko/modules/profiles/ProfileService.sys.mjs",
  ) as { ProfileService: ProfileServiceLike }).ProfileService;
}

export function listProfiles(): ProfileView[] {
  try {
    const service = getProfileService();
    service.init();
    return service.list();
  } catch (error) {
    console.error("[profiles] failed to list profiles", error);
    return [];
  }
}

export function profileForUserContext(
  userContextId: number,
): ProfileView | null {
  try {
    return getProfileService().profileForUserContext(userContextId);
  } catch {
    return null;
  }
}

export function isProfileUserContext(userContextId: number): boolean {
  try {
    return getProfileService().isProfileUserContext(userContextId);
  } catch {
    return false;
  }
}

export function userContextIdForTab(tab: XULElement | null): number {
  if (!tab) return 0;
  try {
    const browser = globalThis.gBrowser.getBrowserForTab(tab);
    const fromBrowser = browserUserContextId(browser);
    if (fromBrowser > 0) return fromBrowser;
  } catch {
    // fall through to the tab attribute
  }
  const fromAttribute = Number(tab.getAttribute("usercontextid") ?? 0);
  return Number.isSafeInteger(fromAttribute) && fromAttribute > 0
    ? fromAttribute
    : 0;
}

export function profileForTab(tab: XULElement | null): ProfileView | null {
  const userContextId = userContextIdForTab(tab);
  return userContextId > 0 ? profileForUserContext(userContextId) : null;
}
