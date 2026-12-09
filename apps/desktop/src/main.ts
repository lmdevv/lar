import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BrowserWindow,
  Menu,
  app,
  ipcMain,
  nativeTheme,
  net,
  screen,
  session,
  shell,
} from "electron";
import type { IpcMainInvokeEvent, MenuItemConstructorOptions, WebContents } from "electron";
import { Option, Predicate } from "effect";

import { backgroundOf } from "./brands";
import type { Brand } from "./brands";
import { destinationOf } from "./navigation";
import type { Destination } from "./navigation";
import { findServer } from "./server-address";
import type { ServerOrigin } from "./server-address";
import { readSettings, saveSettings } from "./settings";
import type { Settings } from "./settings";
import { SETUP_CHANNELS } from "./setup-api";
import type { ConnectAnswer } from "./setup-api";
import { setupSearch } from "./setup-page";
import type { SetupState } from "./setup-page";
import { restoredBounds } from "./window-state";

/**
 * The permissions the web clients use, granted to the server's own pages only: copying a link and
 * a player going full screen.
 */
const PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write", "fullscreen"]);

const DEFAULT_SIZE = { width: 1280, height: 800 };

const MINIMUM_SIZE = { minWidth: 480, minHeight: 360 };

/** Chromium's error for a load that another load replaced, which is not a failure to reach the server. */
const LOAD_ABORTED = -3;

/** HTTP statuses from here up are the server failing, so its page gives way to the unreachable page. */
const SERVER_ERROR = 500;

const UNREACHABLE: ConnectAnswer = { ok: false, failure: "unreachable" };

const onServer = (url: string, server: ServerOrigin): boolean =>
  URL.canParse(url) && new URL(url).origin === server;

/** The menu item that shows the setup page, which the end-to-end tests click by this id. */
const CHANGE_SERVER_ID = "change-server";

const isMac = process.platform === "darwin";

const menuTemplate = (brand: Brand, changeServer: () => void): MenuItemConstructorOptions[] => {
  const changeServerItem: MenuItemConstructorOptions = {
    id: CHANGE_SERVER_ID,
    label: "Change Server…",
    click: changeServer,
  };

  const appMenu: MenuItemConstructorOptions = isMac
    ? {
        label: brand.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          changeServerItem,
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      }
    : { label: "File", submenu: [changeServerItem, { type: "separator" }, { role: "quit" }] };

  return [
    appMenu,
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
};

/**
 * Runs one desktop app: a single window that shows the setup page until a server is saved, then
 * loads `brand`'s web client from that server. Pages on the server keep the window; the account's
 * app picker sends it back to this app; anything else opens in the browser or nowhere
 * (`destinationOf`).
 */
export const start = (brand: Brand): void => {
  app.setName(brand.name);

  if (process.platform === "win32") app.setAppUserModelId(brand.bundleId);

  if (!app.requestSingleInstanceLock()) {
    app.quit();

    return;
  }

  const userData = app.getPath("userData");
  const setupFile = join(__dirname, "setup", "index.html");
  const setupPath = pathToFileURL(setupFile).pathname;
  let settings = readSettings(userData);
  let window: BrowserWindow | null = null;
  let quitting = false;
  /** Counts the setup pages shown, so a connect answer applies only to the page that asked. */
  let setupPages = 0;

  const keep = (next: Settings): void => {
    settings = next;

    Option.map(saveSettings(userData, next), (error) => {
      console.error(error);
    });
  };

  const showSetup = (target: BrowserWindow, state: SetupState): void => {
    setupPages += 1;
    target
      .loadFile(setupFile, { search: setupSearch({ app: brand.id, state }) })
      .catch(() => undefined);
  };

  /** Loads the app's web client; a failure shows the unreachable page through `did-fail-load`. */
  const openServer = (target: BrowserWindow, server: ServerOrigin): void => {
    target.loadURL(new URL(brand.path, server).href).catch(() => undefined);
  };

  const openSaved = (target: BrowserWindow): void => {
    if (settings.server === null) showSetup(target, { kind: "connect", server: null });
    else openServer(target, settings.server);
  };

  /** Where `url` goes from this window: nowhere until a server is saved. */
  const destination = (url: string): Destination["kind"] =>
    settings.server === null ? "blocked" : destinationOf(brand, settings.server, url).kind;

  /** Sends a navigation the page asked for where `destinationOf` says, and says whether to stop it. */
  const routes = (target: BrowserWindow, url: string): boolean => {
    const kind = destination(url);

    if (kind === "home" && settings.server !== null) openServer(target, settings.server);

    if (kind === "browser") void shell.openExternal(url);

    return kind !== "app";
  };

  const wire = (target: BrowserWindow, contents: WebContents): void => {
    contents.on("will-navigate", (details) => {
      if (routes(target, details.url)) details.preventDefault();
    });

    // A redirect is the server's doing, not a person's click, so one that leaves the app stops.
    contents.on("will-redirect", (details) => {
      if (details.isMainFrame && destination(details.url) !== "app") details.preventDefault();
    });

    contents.setWindowOpenHandler(({ url }) => {
      if (!routes(target, url)) target.loadURL(url).catch(() => undefined);

      return { action: "deny" };
    });

    contents.on("did-navigate", (_event, url, httpResponseCode) => {
      const server = settings.server;

      if (server === null || !onServer(url, server)) return;

      if (httpResponseCode >= SERVER_ERROR) showSetup(target, { kind: "unreachable", server });
      else if (destination(url) === "home") openServer(target, server);
    });

    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (isMainFrame && destination(url) === "home" && settings.server !== null) {
        openServer(target, settings.server);
      }
    });

    contents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
      const server = settings.server;

      if (!isMainFrame || code === LOAD_ABORTED || server === null) return;

      if (onServer(url, server)) showSetup(target, { kind: "unreachable", server });
    });
  };

  const createWindow = (): BrowserWindow => {
    const saved = settings.window;
    const workAreas = screen.getAllDisplays().map((display) => display.workArea);
    const bounds = saved === null ? null : restoredBounds(saved.bounds, workAreas);

    const created = new BrowserWindow({
      ...(bounds ?? DEFAULT_SIZE),
      ...MINIMUM_SIZE,
      show: false,
      title: brand.name,
      backgroundColor: backgroundOf(brand.theme, nativeTheme.shouldUseDarkColors),
      autoHideMenuBar: true,
      webPreferences: { preload: join(__dirname, "preload.cjs") },
    });

    if (saved?.maximized === true) created.maximize();

    created.once("ready-to-show", () => {
      created.show();
    });

    created.on("close", (event) => {
      keep({
        ...settings,
        window: { bounds: created.getNormalBounds(), maximized: created.isMaximized() },
      });

      if (brand.hidesOnClose && isMac && !quitting) {
        event.preventDefault();
        created.hide();
      }
    });

    created.on("closed", () => {
      if (window === created) window = null;
    });

    wire(created, created.webContents);
    openSaved(created);

    return created;
  };

  const shown = (): BrowserWindow => {
    window ??= createWindow();

    if (window.isMinimized()) window.restore();

    window.show();
    window.focus();

    return window;
  };

  const changeServer = (): void => {
    showSetup(shown(), { kind: "connect", server: settings.server });
  };

  /** The window of the setup page that made a call; refuses a call from any other page. */
  const setupWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
    const url = event.senderFrame?.url ?? "";
    const target = BrowserWindow.fromWebContents(event.sender);

    const fromSetup =
      URL.canParse(url) && new URL(url).protocol === "file:" && new URL(url).pathname === setupPath;

    if (!fromSetup || target === null) {
      throw new Error(`Refused a setup call from ${url}: only the setup page makes them`);
    }

    return target;
  };

  const allowed = (origin: string, permission: string): boolean =>
    settings.server !== null && origin === settings.server && PERMISSIONS.has(permission);

  app.on("before-quit", () => {
    quitting = true;
  });

  app.on("window-all-closed", () => {
    if (!isMac) app.quit();
  });

  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
  });

  const ready = (): void => {
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(brand, changeServer)));

    session.defaultSession.setPermissionRequestHandler((_contents, permission, grant, details) => {
      const url = details.requestingUrl;

      grant(URL.canParse(url) && allowed(new URL(url).origin, permission));
    });

    session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) =>
      allowed(origin, permission),
    );

    // Answers only the setup page that asked: once another page replaces it, the answer goes
    // nowhere and changes nothing.
    ipcMain.handle(SETUP_CHANNELS.connect, async (event, text): Promise<ConnectAnswer> => {
      const target = setupWindow(event);
      const asking = setupPages;

      if (!Predicate.isString(text)) return { ok: false, failure: "invalid" };

      // Chromium's network stack, as the window uses: the system's certificates and proxy.
      const found = await findServer(text, (url, init) => net.fetch(url, init));

      if (asking !== setupPages) return UNREACHABLE;

      if (!found.ok) return found;

      // Saved before the load, so the window's rules treat the load as the server's: a failure
      // shows the unreachable page for it.
      const previous = settings.server;

      keep({ ...settings, server: found.origin });

      const loaded = await target.loadURL(new URL(brand.path, found.origin).href).then(
        () => true,
        () => false,
      );

      // The unreachable page or a new setup page took the window during the load.
      if (asking !== setupPages) return UNREACHABLE;

      if (loaded) return { ok: true };

      // The window stopped the load, as it stops a redirect to another site, and still shows
      // this page, so the server it couldn't open isn't kept.
      keep({ ...settings, server: previous });

      return UNREACHABLE;
    });

    ipcMain.handle(SETUP_CHANNELS.retry, (event) => {
      openSaved(setupWindow(event));
    });

    ipcMain.handle(SETUP_CHANNELS.changeServer, (event) => {
      showSetup(setupWindow(event), { kind: "connect", server: settings.server });
    });

    window = createWindow();

    // Both create a window, which Electron allows only once it is ready.
    app.on("second-instance", () => {
      shown();
    });

    app.on("activate", () => {
      shown();
    });
  };

  void app.whenReady().then(ready);
};
