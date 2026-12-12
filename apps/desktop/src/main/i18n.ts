import type { TextDirection } from "@rakazo/core/text-direction";
import { textDirectionForLocale } from "@rakazo/core/text-direction";
import { translate } from "@rakazo/core/translate";
import { matchUiLocale } from "@rakazo/core/ui-locale";
import type { DesktopCatalogTag, DesktopMessages } from "./locale-catalogs.js";
import { desktopCatalogTags, loadDesktopCatalog } from "./locale-catalogs.js";

export type DesktopLocale = "en" | DesktopCatalogTag;
// English wording overrides (RAKAZO NEXT writing refonte): keys stay the original
// English text so every locale catalog remains valid; values are the displayed text.
const ENGLISH_MESSAGES: DesktopMessages = {
  "Check for Updates…": "Check for Updates…",
  "Computer Access…": "Computer Access…",
  "Revoke Local Computer Access": "Revoke access to this computer",
  "Change Zeyluna Server…": "Change Zeyluna server…",
  "Switch Server": "Switch Server",
  "Add Server…": "Add Server…",
  "Quick Ask": "Quick Ask",
  "Open Zeyluna": "Open Zeyluna",
  "Recent Bots": "Recent agents",
  "{name}, unread": "{name} (unread)",
  "1 unread chat": "1 unread conversation",
  "{count} unread chats": "{count} unread conversations",
  "Quit and Stop Bots": "Quit and stop all agents",
  "Copy Link Address": "Copy Link Address",
  "Paste and Match Style": "Paste and Match Style",
  "Start Speaking": "Start Speaking",
  "Stop Speaking": "Stop Speaking",
  "Toggle Full Screen": "Toggle Full Screen",
  "Bring All to Front": "Bring All to Front",
  "Checking for Updates…": "Checking for Updates…",
  "Downloading Update…": "Downloading the update…",
  "Restart to Update…": "Restart to complete the update…",
  "Downloading Zeyluna {version}…": "Downloading Zeyluna {version}…",
  "Zeyluna {version} is ready to install.": "Zeyluna {version} is ready to be installed.",
  Later: "Remind me later",
  "Could not install the update.": "The update could not be installed.",
  "Could not check for updates.": "The update check could not be completed.",
  "Zeyluna is up to date.": "Zeyluna is up to date.",
  "Automatic updates are turned off for this install.":
    "Automatic updates are disabled for this installation.",
  "Automatic updates only run in an installed build.":
    "Automatic updates require an installed version of the application.",
  "No desktop releases are published for this build yet.":
    "No desktop release is available for this version yet.",
  "Move Zeyluna to Applications to install updates.":
    "Move Zeyluna to the Applications folder to install updates.",
  "Free up disk space to install updates.": "Free up disk space before installing updates.",
  "This update could not be verified. Reinstall Zeyluna from a trusted download.":
    "This update could not be verified. Reinstall Zeyluna from a trusted source.",
  "The update could not be completed. Try again later.":
    "The update could not be completed. Please try again later.",
  "Could not reach the update server.": "The update server could not be reached.",
  "Allow local computer access?": "Allow access to this computer?",
  "Allow bots to use this computer?": "Allow agents to use this computer?",
  "Let a bot browse through this computer?":
    "Allow an agent to browse the web through this computer?",
  "Approved sites": "Approved sites",
  "Bots on {host} can run commands, read and change files, and launch apps with your account’s permissions. You can revoke access in Settings.":
    "Agents on {host} can run commands, read and modify files, and open applications with the permissions of your account. You can withdraw this access in Settings.",
  "Bots on this local instance can run commands, read and change files, and launch apps with your account’s permissions. You can turn it off in Settings.":
    "Agents in this local instance can run commands, read and modify files, and open applications with the permissions of your account. You can disable this access in Settings.",
  "Local computer access requires an app-managed local instance.":
    "Access to this computer requires a local instance managed by the application.",
  "Local server is unavailable": "The local server is unavailable",
  "A sign-in attempt is already active. Cancel it and retry.":
    "A sign-in attempt is already in progress. Cancel it, then try again.",
  "Could not open browser sign-in. Close other sign-in attempts and retry.":
    "Browser sign-in could not be opened. Close any other sign-in attempts, then try again.",
  "Sign-in callback rejected. Return to Zeyluna to retry.":
    "The sign-in response was rejected. Return to Zeyluna to try again.",
  "You can close this tab and return to Zeyluna.":
    "You may now close this tab and return to Zeyluna.",
  "Set up Zeyluna": "Set up Zeyluna",
  "Quit Zeyluna": "Quit Zeyluna",
  "Welcome to Zeyluna": "Welcome to Zeyluna",
  "Choose where Zeyluna runs.": "Select where Zeyluna should run.",
  "Existing instance": "Connect to an existing instance",
  "Check connection": "Test the connection",
  "Getting ready…": "Preparing…",
  "Downloading Zeyluna…": "Downloading Zeyluna…",
  "Starting Zeyluna…": "Starting Zeyluna…",
  "Almost ready…": "Finalising setup…",
  "Zeyluna is ready.": "Zeyluna is ready.",
  "Zeyluna answered at {url}.": "Zeyluna responded at {url}.",
  "Enter a server address first.": "Enter a server address to continue.",
  "Could not save that address.": "That address could not be saved.",
  "Could not save that address. Try again.": "That address could not be saved. Please try again.",
  "Could not follow the local stack. Try again.":
    "The local services could not be monitored. Please try again.",
  "Could not start the local stack. Try again.":
    "The local services could not be started. Please try again.",
  "Could not run the connection check. Try again.":
    "The connection test could not be run. Please try again.",
  "Setup bridge unavailable.": "The setup service is unavailable.",
  "Setup could not start. Quit Zeyluna and try again.":
    "Setup could not start. Quit Zeyluna, then try again.",
  "Enter a server address.": "Please enter a server address.",
  "Enter a valid http:// or https:// address.": "Please enter a valid http:// or https:// address.",
  "Enter a valid server address. Public servers require HTTPS; a new local instance must use localhost.":
    "Please enter a valid server address. Public servers require HTTPS, and a new local instance must use localhost.",
  "Invalid custom headers": "The custom headers are not valid",
  "That address redirects elsewhere. Enter the final Zeyluna server address.":
    "That address redirects elsewhere. Enter the final Zeyluna server address.",
  "That address did not respond like a Zeyluna server.":
    "That address did not respond as a Zeyluna server.",
  "The server answered with HTTP {status}.": "The server responded with HTTP status {status}.",
  "Timed out reaching that address.": "The connection to that address timed out.",
  "Nothing is listening at that address yet.": "No service is responding at that address yet.",
  "That host could not be found.": "That host could not be located.",
  "The server's HTTPS certificate was rejected.": "The server’s HTTPS certificate was rejected.",
  "Could not reach that address.": "That address could not be reached.",
  "A connection attempt is already running.": "A connection attempt is already in progress.",
  "Could not open that server. {detail}": "That server could not be opened. {detail}",
  "Could not reconnect to the saved server. {detail}":
    "The connection to the saved server could not be restored. {detail}",
  "The server page did not become ready.": "The server page did not finish loading.",
  "Page failed to load.": "The page could not be loaded.",
  "Renderer stopped ({reason}).": "Renderer stopped ({reason}).",
  "Renderer stopped after load.": "Renderer stopped after load.",
  "Could not open that server. Renderer stopped.": "Could not open that server. Renderer stopped.",
  "Could not open that server. Renderer stopped. The previous instance was restored for the next launch.":
    "Could not open that server. Renderer stopped. The previous instance was restored for the next launch.",
  "Could not open that server. The previous instance was left unchanged.":
    "That server could not be opened. The previous instance remains unchanged.",
  "Could not save setup. The previous instance was restored.":
    "The setup could not be saved. The previous instance has been restored.",
  "Connected, but could not save setup for the next launch. Try Continue again.":
    "The connection succeeded, but the setup could not be saved for the next launch. Select Continue to try again.",
  "The app-managed Zeyluna services are not ready. Retry setup.":
    "The Zeyluna services managed by the application are not ready. Run setup again.",
  "Could not check Docker Compose. Check the output below, then retry.":
    "Docker Compose could not be checked. Review the output below, then try again.",
  "This user cannot access Docker. Add it to the docker group (sudo usermod -aG docker $USER), then sign out and back in.":
    "This user account does not have access to Docker. Add it to the docker group (sudo usermod -aG docker $USER), then sign out and sign in again.",
  "The start was interrupted. Retry to continue.":
    "Startup was interrupted. Try again to continue.",
  "Images for {tag} are not published yet. Try again in a few minutes.":
    "The images for {tag} have not been published yet. Please try again in a few minutes.",
  "Could not bind a local port after retrying. Retry to choose another port.":
    "No local port could be reserved after several attempts. Try again to select another port.",
  "Docker has no free network address pools. Remove unused Docker networks or expand Docker’s address pools, then retry.":
    "Docker has no free network address pools remaining. Remove unused Docker networks or extend its address pools, then try again.",
  "Could not reach the image registry. Check the internet connection, then retry.":
    "The image registry could not be reached. Check the internet connection, then try again.",
  "Docker stopped answering. Start Docker, then retry.":
    "Docker is no longer responding. Start Docker, then try again.",
  "Docker Compose is missing. Install Docker Desktop or the docker-compose-plugin, then retry.":
    "Docker Compose is missing. Install Docker Desktop or the docker-compose-plugin, then try again.",
  "Downloading Zeyluna images failed. Check the output below, then retry.":
    "The Zeyluna images could not be downloaded. Review the output below, then try again.",
  "Zeyluna services did not start. Check the output below, then retry.":
    "The Zeyluna services did not start. Review the output below, then try again.",
  "The stack started but the web app did not answer. Retry, and check the output below.":
    "The local services started, but the web application did not respond. Try again and review the output below.",
  "Could not prepare the local stack. Retry.":
    "The local services could not be prepared. Please try again.",
  "Could not stop the local stack. Check that Docker is running, then try again.":
    "The local services could not be stopped. Confirm that Docker is running, then try again.",
  "Next Bot": "Next agent",
  "Previous Bot": "Previous agent",
  "Command Menu…": "Command Menu…",
  "Toggle Sidebar": "Show or hide the sidebar",
  "Search Bots…": "Search agents…",
  "The window closed before the app loaded.":
    "The window closed before the application finished loading.",
  "New Group Chat": "New group conversation",
  "Connect Apps…": "Connect applications…",
  "Chat Details": "Conversation details",
  "Downloading Zeyluna failed. Check the internet connection, then retry.":
    "Zeyluna could not be downloaded. Check the internet connection, then try again.",
  "Could not move your data from Docker. Check the output below, then retry.":
    "Your data could not be transferred from Docker. Review the output below, then try again.",
  "The computer runtime already running is too old. Update or quit it, then retry.":
    "The computer runtime currently running is too old. Update it or quit it, then try again.",
  "Your Zeyluna data is in a different computer runtime. Quit the one running, then retry.":
    "Your Zeyluna data is held by a different computer runtime. Quit the one currently running, then try again.",
  "Run Zeyluna without Docker?": "Run Zeyluna without Docker?",
  "Your bots and data move over. Docker is stopped, not removed.":
    "Your agents and data will be transferred. Docker will be stopped, not removed.",
  Move: "Move",
  "Keep Docker": "Continue with Docker",
  "Nothing to install.": "There is nothing to install.",
  "Your data stays on this computer.": "Your data remains on this computer.",
  "Connect to a server you or your team already run.":
    "Connect to a server that you or your team already operates.",
  "Zeyluna needs Docker Desktop to run on this computer.":
    "Zeyluna requires Docker Desktop to run on this computer.",
  "Zeyluna needs Docker to run on this computer.":
    "Zeyluna requires Docker to run on this computer.",
  "Docker Desktop is a free app that runs Zeyluna in the background. Install it and open it once.":
    "Docker Desktop is a free application that runs Zeyluna in the background. Install it and open it once.",
  "Install Docker Engine and start it.": "Install Docker Engine, then start it.",
  "Docker is installed but not running. Open it to continue.":
    "Docker is installed but is not running. Open it to continue.",
  "Docker is installed but not running. Start the Docker service to continue.":
    "Docker is installed but is not running. Start the Docker service to continue.",
  "Zeyluna stopped unexpectedly.": "Zeyluna stopped unexpectedly.",
  "Mac app control": "Mac app control",
  "Set up Mac app control": "Set up Mac app control",
  "Commands already work. To use apps, allow Accessibility and Screen Recording for Zeyluna in System Settings, then restart Zeyluna.":
    "Commands already work. To let agents use applications, allow Accessibility and Screen Recording for Zeyluna in System Settings, then restart Zeyluna.",
  "Restart Zeyluna": "Restart Zeyluna",
  "Not Now": "Not Now",
  "Restart Zeyluna to finish setup": "Restart Zeyluna to complete setup",
  "Keep on Top": "Keep on Top",
  "Open in Zeyluna": "Open in Zeyluna",
  "Allow {name} to ask its bot?": "Allow {name} to consult its agent?",
  "Allow {name} to show notifications?": "Allow {name} to show notifications?",
  "{name} was removed.": "{name} has been removed.",
};
const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

let activeLocale: DesktopLocale = "en";
let activeMessages = ENGLISH_MESSAGES;
let reportedLocale: string | null = null;
/** The language last written to disk, so the same one is not written twice. */
let writtenLocale: string | null = null;
let saving: Promise<void> = Promise.resolve();

export function t(message: string, values?: Record<string, string | number>): string {
  return translate(desktopMessages(), message, values);
}

export function desktopLocale(): DesktopLocale {
  return activeLocale;
}

/** The active translations, keyed by the English text; empty for English. */
export function desktopMessages(): DesktopMessages {
  return activeMessages;
}

function activateLocale(locale: DesktopLocale): void {
  const messages = locale === "en" ? ENGLISH_MESSAGES : loadDesktopCatalog(locale);
  activeLocale = messages === undefined ? "en" : locale;
  activeMessages = messages ?? ENGLISH_MESSAGES;
}

export function desktopDirection(): TextDirection {
  return textDirectionForLocale(activeLocale);
}

/** An error whose message stays English for error reports and shows `detail` to the person. */
export function withDetail<E extends Error>(error: E, detail: string): E & { detail: string } {
  return Object.assign(error, { detail });
}

/** The translated text an error carries for the person, if it was given one. */
export function errorDetail(error: unknown): string | undefined {
  const detail = (error as { detail?: unknown } | null)?.detail;
  return typeof detail === "string" ? detail : undefined;
}

/** Language tags only, such as `es` or `zh-TW`: pages and saved files supply these. */
export function isLanguageTag(value: unknown): value is string {
  return typeof value === "string" && value.length <= 35 && LANGUAGE_TAG.test(value);
}

/** The language chosen in the app beats the system's; one the desktop has no catalog for is English. */
export function resolveDesktopLocale(
  reported: string | null,
  systemLanguage: string | undefined,
): DesktopLocale {
  return matchUiLocale(reported ?? systemLanguage, desktopCatalogTags);
}

const localeListeners = new Set<() => void>();

/** Subscribes to desktop language changes triggered by `desktop.locale.set`. */
export function onDesktopLocaleChange(listener: () => void): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

/** Before any server page loads: the last language the app reported, else the system's. */
export function startDesktopLocale(
  saved: string | null,
  systemLanguage: string | undefined,
): DesktopLocale {
  localeListeners.clear();
  reportedLocale = isLanguageTag(saved) ? saved : null;
  writtenLocale = reportedLocale;
  activateLocale(resolveDesktopLocale(reportedLocale, systemLanguage));
  return activeLocale;
}

/**
 * `desktop.locale.set`: the app window's own page reports the language the person chose there.
 * It is saved for the next launch, and `onChange` runs when the desktop's language changes with it.
 */
export function createLocaleHandler(save: (locale: string) => Promise<void>, onChange: () => void) {
  return (_event: unknown, locale: unknown): Promise<void> => {
    if (!isLanguageTag(locale)) return Promise.resolve();
    reportedLocale = locale;
    const previous = activeLocale;
    activateLocale(resolveDesktopLocale(locale, undefined));
    if (activeLocale !== previous) {
      onChange();
      for (const listener of localeListeners) listener();
    }
    // One write at a time, and only of the latest report not on disk yet: a relaunch reads the
    // last language reported, and the next report retries a failed write.
    saving = saving
      .then(async () => {
        const wanted = reportedLocale;
        if (wanted === null || wanted === writtenLocale) return;
        await save(wanted);
        writtenLocale = wanted;
      })
      .catch(() => undefined);
    return saving;
  };
}
