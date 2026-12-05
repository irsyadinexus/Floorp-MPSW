// SPDX-License-Identifier: MPL-2.0

import {
  getProfileService,
  listProfiles,
  profileForTab,
  type ProfileView,
} from "./bridge.ts";
import {
  noraComponent,
  NoraComponentBase,
} from "#features-chrome/utils/base.ts";

type ProfileMenuPopup = XULElement & {
  openPopup(
    anchor: Element,
    position: string,
    x: number,
    y: number,
    isContext: boolean,
    attributesOverride: boolean,
  ): void;
  readonly state: string;
};

const PROFILE_CHANGED_TOPIC = "floorp-profiles-changed";
const WHATSAPP_URL = "https://web.whatsapp.com/";

@noraComponent(import.meta.hot)
export default class Profiles extends NoraComponentBase {
  private style: HTMLStyleElement | null = null;
  private observer: nsIObserver | null = null;
  private startupObserver: nsIObserver | null = null;
  private tabObserver: MutationObserver | null = null;
  private started = false;

  init(): void {
    listProfiles();
    if (this.started) return;
    const ready = () =>
      Boolean(
        globalThis.gBrowser?.tabContainer &&
          document.getElementById("mainPopupSet"),
      );
    if (ready()) {
      this.setup();
      return;
    }
    const observer: nsIObserver = {
      observe: (subject) => {
        if (subject !== window) return;
        try {
          Services.obs.removeObserver(
            observer,
            "browser-delayed-startup-finished",
          );
        } catch {
          // window teardown may already have removed it
        }
        this.startupObserver = null;
        if (ready()) this.setup();
      },
    };
    this.startupObserver = observer;
    Services.obs.addObserver(observer, "browser-delayed-startup-finished");
  }

  private setup(): void {
    if (this.started || !globalThis.gBrowser?.tabContainer) return;
    this.started = true;

    this.ensureToolbarButton();
    this.ensureStyle();
    this.decorateAllTabs();

    globalThis.gBrowser?.tabContainer?.addEventListener(
      "TabOpen",
      this.onTabOpen,
    );
    globalThis.gBrowser?.tabContainer?.addEventListener(
      "TabSelect",
      this.onTabSelect,
    );

    this.tabObserver = new MutationObserver(() => {
      this.decorateAllTabs();
    });
    const tabContainer = globalThis.gBrowser.tabContainer;
    this.tabObserver.observe(tabContainer, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["usercontextid", "selected"],
    });

    this.observer = {
      observe: () => {
        this.decorateAllTabs();
      },
    };
    Services.obs.addObserver(this.observer, PROFILE_CHANGED_TOPIC);

    globalThis.addEventListener("unload", this.cleanup, { once: true });
  }

  private cleanup = (): void => {
    globalThis.gBrowser?.tabContainer?.removeEventListener(
      "TabOpen",
      this.onTabOpen,
    );
    globalThis.gBrowser?.tabContainer?.removeEventListener(
      "TabSelect",
      this.onTabSelect,
    );
    if (this.observer) {
      try {
        Services.obs.removeObserver(this.observer, PROFILE_CHANGED_TOPIC);
      } catch {
        // window teardown may already have removed it
      }
    }
    if (this.startupObserver) {
      try {
        Services.obs.removeObserver(
          this.startupObserver,
          "browser-delayed-startup-finished",
        );
      } catch {
        // window teardown may already have removed it
      }
      this.startupObserver = null;
    }
    this.tabObserver?.disconnect();
    this.tabObserver = null;
    document.getElementById("floorp-profiles-button")?.remove();
    this.style?.remove();
    this.style = null;
  };

  private ensureStyle(): void {
    if (this.style) return;
    this.style = document.createElement("style");
    this.style.id = "floorp-profiles-style";
    this.style.textContent = `
      tab[floorp-profile-id] > .tab-stack > .tab-content {
        box-shadow: inset 0 2px 0 0 var(--identity-icon-color, transparent);
      }
    `;
    document.documentElement.appendChild(this.style);
  }

  private ensureToolbarButton(): void {
    document.getElementById("floorp-profiles-button")?.remove();
    const button = document.createXULElement("toolbarbutton");
    button.id = "floorp-profiles-button";
    button.setAttribute("label", "Profiles");
    button.setAttribute("tooltiptext", "Browsing profiles");
    button.setAttribute(
      "class",
      "toolbarbutton-1 chromeclass-toolbar-additional",
    );
    button.setAttribute("image", "chrome://global/skin/icons/users.svg");
    const popup = document.createXULElement("menupopup") as ProfileMenuPopup;
    popup.id = "floorp-profiles-toolbar-popup";
    popup.addEventListener("popupshowing", () => {
      this.rebuildMenu(popup);
    });
    button.addEventListener("click", () => {
      if (popup.state === "open") {
        popup.hidePopup();
        return;
      }
      popup.openPopup(button, "bottomleft topleft", 0, 0, true, false);
    });
    button.appendChild(popup);
    const target = document.getElementById("nav-bar-customization-target") ??
      document.getElementById("nav-bar") ??
      document.getElementById("TabsToolbar");
    target?.appendChild(button);
  }

  private addItem(
    popup: ProfileMenuPopup,
    label: string,
    disabled: boolean,
    command?: () => void,
  ): void {
    const item = document.createXULElement("menuitem");
    item.setAttribute("label", label);
    item.setAttribute("class", "menuitem-iconic");
    if (disabled) item.setAttribute("disabled", "true");
    if (command) {
      item.addEventListener("command", () => command(), { once: true });
    }
    popup.appendChild(item);
  }

  private addSeparator(popup: ProfileMenuPopup): void {
    popup.appendChild(document.createXULElement("menuseparator"));
  }

  private rebuildMenu(popup: ProfileMenuPopup): void {
    while (popup.firstChild) popup.firstChild.remove();

    try {
      this.populateMenu(popup);
    } catch (error) {
      this.addItem(
        popup,
        `Profiles unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
        true,
      );
    }
  }

  private populateMenu(popup: ProfileMenuPopup): void {
    const profiles = listProfiles();
    this.addItem(popup, "New tab in profile", true);
    for (const profile of profiles) {
      if (!profile.available) continue;
      this.addItem(
        popup,
        `${profile.name}${profile.isDefault ? " (default)" : ""}`,
        false,
        () => this.openInProfile(profile, "about:newtab"),
      );
    }

    this.addSeparator(popup);
    this.addItem(popup, "WhatsApp Web in profile", true);
    for (const profile of profiles) {
      if (!profile.available) continue;
      this.addItem(
        popup,
        `WhatsApp — ${profile.name}`,
        false,
        () => this.openInProfile(profile, WHATSAPP_URL),
      );
    }

    this.addSeparator(popup);
    this.addItem(popup, "New profile…", false, () => this.createProfile());
  }

  private createProfile(): void {
    const profiles = listProfiles();
    const input = { value: `Profile ${profiles.length}` };
    const accepted = Services.prompt.prompt(
      window as mozIDOMWindow,
      "New profile",
      "Name this browsing profile. Each profile has separate cookies and site data.",
      input,
      "",
      { value: false },
    );
    if (!accepted) return;
    try {
      const profile = getProfileService().create(input.value);
      this.decorateAllTabs();
      this.openInProfile(profile, "about:newtab");
    } catch (error) {
      Services.prompt.alert(
        window as mozIDOMWindow,
        "Could not create profile",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private openInProfile(profile: ProfileView, url: string): void {
    try {
      const tab = globalThis.gBrowser.addTab(url, {
        userContextId: profile.userContextId,
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      });
      globalThis.gBrowser.selectedTab = tab;
    } catch (error) {
      console.error("[profiles] failed to open tab in profile", error);
    }
  }

  private decorateTab(tab: XULElement | null): void {
    if (!tab) return;
    const profile = profileForTab(tab);
    if (profile && profile.userContextId > 0) {
      tab.setAttribute("floorp-profile-id", profile.id);
      tab.setAttribute("floorp-profile-name", profile.name);
    } else {
      tab.removeAttribute("floorp-profile-id");
      tab.removeAttribute("floorp-profile-name");
    }
  }

  private decorateAllTabs(): void {
    const tabs = globalThis.gBrowser?.tabs as XULElement[] | undefined;
    for (const tab of tabs ?? []) this.decorateTab(tab);
  }

  private onTabOpen = (event: Event): void => {
    this.decorateTab(event.target as XULElement);
  };

  private onTabSelect = (event: Event): void => {
    this.decorateTab(event.target as XULElement);
  };
}
