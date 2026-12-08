import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray,
} from 'electron';
import path from 'node:path';
import started from 'electron-squirrel-startup';
import { DaemonClient, daemonScriptPath } from './main/daemon-client';
import { defaultCwd, inspectDirectory } from './main/workspace';
import {
  provisionWorktree,
  readWorktrees,
  removeWorktree,
} from './main/worktrees';
import {
  commitDiff,
  discardDiff,
  readDiff,
  readDiffFile,
} from './main/diff-review';
import {
  createPullRequest,
  readPullRequestContext,
} from './main/pull-request';
import { Notifier } from './main/notifications';
import {
  accel,
  listKeybindings,
  resetKeybindings,
  setKeybinding,
} from './main/keybindings';
import { getSettings, setSettings } from './main/settings';
import { readClipboardPaste } from './main/clipboard-paste';
import { describeChatAttachment } from './main/chat-attachments';
import { readChatAttachmentPreview } from './main/attachment-preview';
import { focusExternalSession } from './main/adapters/window-focus';
import type {
  AgentKind,
  ChatAttachment,
  DiffCommitRequest,
  PermissionRule,
  ManagedAgent,
  MenuState,
  McpServerAction,
  DiscoveredSession,
  ResumableSession,
  SessionSnapshot,
  Settings,
  PermissionMode,
} from './shared/types';
import type {
  ConversationItemRequest,
  SessionRemovedEvent,
  ConversationPageRequest,
  ConversationReadRequest,
  PtySize,
  SessionSpec,
} from './shared/types';

// Sets the userData dir and the name Electron reports to the app itself.
// On macOS this does NOT drive the menu-bar/Dock title: those come from the
// running bundle's Info.plist, which scripts/dev-app-name.js patches for dev
// and Forge writes correctly for packaged builds.
app.setName('Sertum');

// Windows resolves a taskbar button's icon through the window's Application
// User Model ID rather than through the icon the window itself carries, and
// with no explicit id the shell derives one from the host executable. In dev
// that executable is electron.exe, so `npm start` put Electron's atom on the
// taskbar while the title bar right beside it drew Sertum's mark from the
// BrowserWindow icon below -- the same split the icon override was written to
// fix, only half fixed. Claiming an id of our own detaches the button from
// electron.exe's identity and sends the shell to the window icon instead.
//
// Dev only, like the icon override, and for a second reason: a packaged build
// already shows the right taskbar icon (its own executable's), and Squirrel
// installs a Start Menu shortcut carrying com.squirrel.Sertum.Sertum. Windows
// matches a toast to the shortcut bearing the sender's id, so overriding the
// id there would trade a taskbar icon that is already correct for
// notifications that quietly stop arriving -- C20's whole surface.
if (process.platform === 'win32' && MAIN_WINDOW_VITE_DEV_SERVER_URL) {
  // Keep the semantic id but make each dev run a fresh shell identity. The
  // Windows icon cache is keyed by AppUserModelID and can retain electron.exe's
  // atom after an Electron upgrade or an earlier launch that had no window
  // icon. Packaged builds keep their stable Squirrel id for toast routing.
  app.setAppUserModelId(`dev.sertum.app.dev.${process.pid}`);
}

if (started) app.quit();

// Squirrel runs the freshly installed app itself, passing --squirrel-firstrun
// (the install/update callbacks that `started` covers are a different set of
// flags and have already quit above). Installing is not the same act as
// starting work, and this app's start-up joins or spawns a daemon that then
// outlives its window -- a background process nobody asked for yet. This run
// therefore reports the install and exits; the shortcuts Squirrel just wrote
// are how Sertum gets launched.
const squirrelFirstRun =
  process.platform === 'win32' && process.argv.includes('--squirrel-firstrun');

// A tray companion must have one owner. Launching Sertum while it is already
// hidden in the tray raises that instance instead of creating a second icon
// and a second notification client for the same daemon.
const hasSingleInstanceLock =
  started || squirrelFirstRun || app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  // Quit silently. The copy holding the lock answers 'second-instance' by
  // showing its window -- creating one if the last was closed and only the
  // tray remained -- so the window appearing *is* the sign that the launch
  // was heard. An error box here made relaunching from the taskbar, which is
  // the ordinary way to bring a closed window back, read as a failure that
  // then worked anyway. It never reaches 'ready': app.quit() called this
  // early aborts startup, so this instance spawns no window and no daemon.
  app.quit();
}

// Opt-in remote debugging, so the app can be driven and verified headlessly
// (CI, cross-platform smoke checks) without shipping a debug build.
if (process.env.SERTUM_DEBUG_PORT) {
  app.commandLine.appendSwitch(
    'remote-debugging-port',
    process.env.SERTUM_DEBUG_PORT,
  );
}

/**
 * The session fabric lives in sertumd, independently of this GUI process. This
 * process owns windows, menus, dialogs and notifications; every session,
 * adapter and hook endpoint belongs to the daemon, reached over its socket.
 * Closing this app therefore closes nothing an agent needs, for every agent
 * alike. The IPC channel names the renderer speaks are unchanged: each
 * handler below that used to *be* the fabric now forwards to it.
 */
const daemon = new DaemonClient(
  daemonScriptPath(),
  app.getVersion(),
  app.getPath('userData'),
);

/**
 * The GUI's mirror of the daemon's sessions, fed by `session:updated`
 * events and primed from `session/list`. UI-side consumers — worktree
 * gating, the badge count, the mute re-broadcast — read this instead of
 * making a round trip per lookup.
 */
const sessionCache = new Map<string, SessionSnapshot>();

/** What the fabric needs from settings, pushed on connect and on change. */
function pushFabricSettings(): void {
  const s = getSettings();
  void daemon
    .request('settings/apply', {
      approvalsInApp: s.approvalsInApp,
      agentBinaryPaths: s.agentBinaryPaths,
    })
    .catch(() => {
      // Disconnected; the reconnect path pushes again.
    });
}

// B5's bar lives in the renderer; the held call lives in the daemon's hook
// server. The answer carries everything the fabric needs to write rules,
// remember session allows, and release the turn.
ipcMain.handle('approval:answer', (_e, payload: unknown) =>
  daemon.request('approval/answer', payload),
);
// What is still holding a turn open. A recreated window has no copy, and a
// conversation session's ask has no timeout behind it, so this is how a bar
// lost with the window comes back rather than stranding the turn.
ipcMain.handle('approval:pending', () => daemon.request('approval/pending'));

ipcMain.handle('keys:get', () => listKeybindings());
ipcMain.handle(
  'keys:set',
  (_e, { id, accelerator }: { id: string; accelerator: string }) => {
    const result = setKeybinding(id, accelerator);
    // The menu carries the accelerators, so a new binding only takes effect
    // once it is rebuilt.
    if (result.ok) buildMenu();
    return result;
  },
);
ipcMain.handle('keys:reset', () => {
  const bindings = resetKeybindings();
  buildMenu();
  return bindings;
});
// Rules are evaluated at the daemon's hook boundary, so the daemon owns the
// store; E2 edits it through these proxies.
ipcMain.handle('rules:get', () => daemon.request('rules/get'));
ipcMain.handle('rules:add', (_e, rule: Omit<PermissionRule, 'id'>) =>
  daemon.request('rules/add', rule),
);
ipcMain.handle('rules:remove', (_e, id: string) =>
  daemon.request('rules/remove', id),
);


let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let traySignature = '';

function showMainWindow(sessionId?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  const win = mainWindow;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (sessionId) win.webContents.send('session:reveal', sessionId);
}

app.on('second-instance', () => showMainWindow());

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#0d1113',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    // Only needed in dev: `npm start` runs the bare electron.exe/Electron.app
    // binary, which carries Electron's own generic icon, so without this the
    // title bar and taskbar show that instead of Sertum's. A packaged build
    // is its own icon-bearing executable (packagerConfig.icon, applied by
    // resedit at package time) and needs no override -- Windows and macOS
    // both read a running window's icon from its host executable by default.
    icon: MAIN_WINDOW_VITE_DEV_SERVER_URL
      ? path.join(
          app.getAppPath(),
          'assets',
          process.platform === 'win32' ? 'icon.ico' : 'icon.png',
        )
      : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
    );
  }

  watchForProcessDeath(mainWindow);

  // Closing the surface is a detach from the UI, not an exit from Sertum.
  // The tray remains the visible owner of the daemon and its notifications.
  mainWindow.on('close', (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    mainWindow?.hide();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
};

function trayIconPath(): string {
  return path.join(app.getAppPath(), 'assets', 'icon.png');
}

function statusLabel(status: SessionSnapshot['status']): string {
  switch (status) {
    case 'needs-input': return 'Needs input';
    case 'working': return 'Working';
    case 'attention': return 'Attention';
    case 'done': return 'Finished';
    case 'idle': return 'Idle';
  }
}

function isLive(session: SessionSnapshot): boolean {
  return session.exitCode === null && session.status !== 'done';
}

async function removeSessionFromTray(session: SessionSnapshot): Promise<void> {
  const verb = session.origin === 'owned' ? 'End' : 'Detach';
  const result = await dialog.showMessageBox({
    type: 'warning',
    title: `${verb} ${session.label}?`,
    message: session.origin === 'owned'
      ? `End “${session.label}” and remove it from Sertum?`
      : `Detach “${session.label}” from Sertum? The externally hosted agent may keep running.`,
    buttons: [verb, 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (result.response !== 0) return;
  const gone = await daemon.request<boolean>('session/remove', session.id);
  if (gone) {
    sessionCache.delete(session.id);
    refreshTray(true);
  }
}

async function quitCompletely(): Promise<void> {
  const live = [...sessionCache.values()].filter(isLive).length;
  const result = await dialog.showMessageBox({
    type: 'warning',
    title: 'Quit Sertum completely?',
    message: live
      ? `Quit Sertum and end ${live} running session${live === 1 ? '' : 's'}?`
      : 'Quit Sertum and stop the agent daemon?',
    detail: 'Closing the window keeps sessions running. This action stops sertumd and every session it owns.',
    buttons: ['Quit completely', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (result.response !== 0) return;
  let daemonPid: number | null = null;
  try {
    daemonPid = (await daemon.request<{ pid: number }>('daemon/ping')).pid;
    await daemon.request('daemon/stop');
  } catch {
    // A clean daemon shutdown can close the socket immediately after its ack.
  }
  // Disconnect before waiting: a client still reconnecting would answer the
  // daemon's exit by spawning a fresh one, 1.5s into the wait below.
  shutdown();
  if (daemonPid) await waitForDaemonExit(daemonPid);
  app.quit();
}

/**
 * Resolves once the daemon and the process group it leads are gone, or the
 * deadline passes.
 *
 * The daemon acknowledges `daemon/stop` and then takes a few hundred
 * milliseconds to leave -- gateway, sessions, QUIT_DRAIN_MS. Quitting on the
 * ack meant the app died first, and macOS answers an app that dies with
 * processes of its own still alive by marking its Dock tile "running in
 * background". The mark is not withdrawn when those processes exit a moment
 * later, so a complete quit left a tile only "Stop Running in Background"
 * would clear. Verified in the unified log: app death, `Tile started running
 * in background` 11ms later, daemon exit 185ms after that.
 *
 * The daemon is spawned detached and so leads a process group; signalling
 * the negative pid with 0 asks whether anything in it -- the daemon, the
 * codex app server, a stream host -- still exists.
 */
const DAEMON_EXIT_WAIT_MS = 5000;
async function waitForDaemonExit(pid: number): Promise<void> {
  const alive = (target: number): boolean => {
    try {
      process.kill(target, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
  const deadline = Date.now() + DAEMON_EXIT_WAIT_MS;
  while (Date.now() < deadline) {
    const lingering = process.platform === 'win32'
      ? alive(pid)
      : alive(pid) || alive(-pid);
    if (!lingering) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  console.error('[sertum] sertumd still running after stop; quitting anyway');
}

function refreshTray(force = false): void {
  if (!tray) return;
  const sessions = [...sessionCache.values()]
    .filter(isLive)
    .sort((a, b) => a.label.localeCompare(b.label));
  const signature = sessions
    .map((s) => `${s.id}:${s.label}:${s.status}:${s.activity ?? ''}`)
    .join('|');
  if (!force && signature === traySignature) return;
  traySignature = signature;

  const sessionItems: Electron.MenuItemConstructorOptions[] = sessions.length
    ? sessions.map((session) => ({
        label: `${session.label} — ${statusLabel(session.status)}`,
        submenu: [
          { label: 'Show in Sertum', click: () => showMainWindow(session.id) },
          {
            label: session.origin === 'owned' ? 'End session…' : 'Detach…',
            click: () => void removeSessionFromTray(session),
          },
        ],
      }))
    : [{ label: 'No running sessions', enabled: false }];

  tray.setToolTip(
    sessions.length
      ? `Sertum — ${sessions.length} running session${sessions.length === 1 ? '' : 's'}`
      : 'Sertum — no running sessions',
  );
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Sertum', click: () => showMainWindow() },
    { type: 'separator' },
    ...sessionItems,
    { type: 'separator' },
    { label: 'Quit Sertum completely…', click: () => void quitCompletely() },
  ]));
}

function createTray(): void {
  const size = process.platform === 'darwin' ? 18 : 16;
  const icon = nativeImage.createFromPath(trayIconPath()).resize({
    width: size,
    height: size,
  });
  tray = new Tray(icon);
  tray.on('click', () => showMainWindow());
  refreshTray(true);
}

/** How soon a second renderer death means reloading is not the answer. */
const RELOAD_GRACE_MS = 30_000;

/**
 * Answers a helper process dying under the window, and says so in the log.
 *
 * These are the deaths that present as "the app froze", because none of them
 * announces itself. A renderer that goes leaves the window an empty rectangle
 * -- Electron does not bring it back, so every tab, pane and control is gone
 * for good while the main process sits there healthy, still owning every PTY.
 * A GPU process that goes takes every terminal's WebGL context with it, which
 * `TerminalPane` recovers from, but only if someone can tell afterwards that
 * it happened.
 *
 * Reloading is safe because sessions live here rather than in the renderer:
 * it re-lists them on start, so what a reload actually costs is pane
 * scrollback. Once, though -- if the replacement dies too then reloading is
 * not the answer, and a window left alone beats one that spends the session
 * flickering through fresh renderers.
 */
function watchForProcessDeath(win: BrowserWindow): void {
  let reloadedAt = 0;

  win.webContents.on('render-process-gone', (_e, details) => {
    console.error(
      `[sertum] renderer gone: ${details.reason} (exit ${details.exitCode})`,
    );
    // A clean exit is the renderer going away because we are, and quitting
    // must not be answered by building a new window to quit again.
    if (shuttingDown || details.reason === 'clean-exit') return;
    if (win.isDestroyed()) return;

    const now = Date.now();
    if (now - reloadedAt < RELOAD_GRACE_MS) {
      console.error('[sertum] renderer died again after a reload; leaving it');
      return;
    }
    reloadedAt = now;
    console.error('[sertum] reloading the window; sessions are unaffected');
    win.webContents.reload();
  });

  // Not recoverable from here -- the point is that it stops being invisible.
  win.webContents.on('unresponsive', () =>
    console.error('[sertum] renderer is not answering'),
  );
  win.webContents.on('responsive', () =>
    console.warn('[sertum] renderer is answering again'),
  );
}

app.on('child-process-gone', (_e, details) => {
  console.error(
    `[sertum] ${details.type}${details.serviceName ? ` (${details.serviceName})` : ''} gone: ${details.reason}`,
  );
});

/** Forward PTY traffic to whichever window is alive. */
const broadcast = (channel: string, payload: unknown) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
};

ipcMain.on('menu:state', (_e, state: MenuState) => applyMenuState(state));

/**
 * C20 rides on the same event the renderer does, so a notification can never
 * disagree with the dot beside it.
 */
const notifier = new Notifier(
  () => mainWindow,
  () => getSettings(),
  () => tray,
);

/**
 * Everything the daemon says fans out to the renderer on the channel names
 * it has always listened on. Mute is stamped here because it is ours, not
 * the fabric's: notifications are a GUI concern, so the daemon never learns
 * who is muted.
 */
daemon.on('daemon-event', (name: string, payload: unknown) => {
  switch (name) {
    case 'pty:data':
      broadcast('pty:data', payload);
      break;
    case 'pty:replay':
      broadcast('pty:replay', payload);
      break;
    case 'pty:exit': {
      const e = payload as { id: string; exitCode: number };
      // A mute lasted "until it finishes", and it just did.
      notifier.forget(e.id);
      broadcast('pty:exit', e);
      refreshTray(true);
      break;
    }
    case 'session:updated': {
      const s = payload as SessionSnapshot;
      s.muted = notifier.isMuted(s.id);
      sessionCache.set(s.id, s);
      notifier.update(s);
      notifier.updateBadge(
        [...sessionCache.values()].filter((row) => row.status === 'needs-input')
          .length,
      );
      broadcast('session:updated', s);
      refreshTray();
      break;
    }
    case 'session:removed':
      sessionCache.delete((payload as SessionRemovedEvent).id);
      broadcast('session:removed', payload);
      refreshTray(true);
      break;
    case 'gateway:changed':
      broadcast('gateway:changed', payload);
      break;
    case 'approval:needed':
      broadcast('approval:needed', payload);
      break;
    case 'approval:gone':
      broadcast('approval:gone', payload);
      break;
    case 'chat:delivered':
      broadcast('chat:delivered', payload);
      break;
    case 'conversation:changed':
      broadcast('conversation:changed', payload);
      break;
  }
});

/**
 * A lost daemon looks like every button breaking at once, so it is said out
 * loud; a regained one re-primes the mirror and repaints the renderer.
 */
daemon.on('state', ({ connected }: { connected: boolean }) => {
  if (!connected) {
    console.error('[sertum] lost sertumd; reconnecting');
    return;
  }
  console.log('[sertum] connected to sertumd');
  pushFabricSettings();
  void daemon
    .request<SessionSnapshot[]>('session/list')
    .then((sessions) => {
      sessionCache.clear();
      for (const s of sessions) {
        sessionCache.set(s.id, s);
        broadcast('session:updated', { ...s, muted: notifier.isMuted(s.id) });
      }
      refreshTray(true);
    })
    .catch(() => {});
});

ipcMain.handle(
  'session:mute',
  (_e, { id, muted }: { id: string; muted: boolean }) => {
    notifier.setMuted(id, muted);
    const session = sessionCache.get(id);
    if (session) broadcast('session:updated', { ...session, muted });
    return muted;  },
);
ipcMain.handle('session:snooze', (_e, id: string) => {
  notifier.snooze(id, getSettings().notifySnoozeMinutes);
});

ipcMain.handle('session:create', async (_e, spec: Partial<SessionSpec>) => {
  const snapshot = await daemon.request<SessionSnapshot>(
    'session/create',
    spec,
  );
  sessionCache.set(snapshot.id, snapshot);
  return snapshot;
});
ipcMain.handle('session:list', async () => {
  const sessions = await daemon.request<SessionSnapshot[]>('session/list');
  sessionCache.clear();
  for (const s of sessions) {
    s.muted = notifier.isMuted(s.id);
    sessionCache.set(s.id, s);
  }
  return sessions;
});
ipcMain.handle('clipboard:write', async (_e, text: string) => {
  await clipboard.writeText(text);
});
ipcMain.handle('clipboard:read', () => readClipboardPaste());
/**
 * Every session's working folder, keyed by id.
 *
 * Passed into the worktree layer rather than reached for from inside it, so
 * that layer keeps knowing nothing about sessions: it is handed a set of
 * occupied folders and answers in those terms. Read fresh on each call --
 * this is what makes "is anything using it?" true at the moment of removal
 * rather than at the moment the manager was opened.
 */
const sessionCwds = (): Map<string, string> =>
  new Map([...sessionCache.values()].map((s) => [s.id, s.cwd]));
ipcMain.handle('worktree:list', (_e, cwd: string) =>
  readWorktrees(cwd, sessionCwds()),
);
ipcMain.handle(
  'worktree:remove',
  (_e, { root, path: target, force }: { root: string; path: string; force: boolean }) =>
    removeWorktree(root, target, force, sessionCwds()),
);
ipcMain.handle(
  'worktree:provision',
  (
    _e,
    { cwd, branch, copyIncludes }: { cwd: string; branch: string; copyIncludes: boolean },
  ) => {
    const { worktreeBase, worktreeBootstrap } = getSettings();
    return provisionWorktree(cwd, branch, { base: worktreeBase, copyIncludes, bootstrap: worktreeBootstrap });
  },
);
ipcMain.handle('diff:read', (_e, cwd: string) => readDiff(cwd));
ipcMain.handle(
  'diff:file',
  (_e, { root, path: file }: { root: string; path: string }) =>
    readDiffFile(root, file),
);
ipcMain.handle('diff:discard', (_e, root: string) => discardDiff(root));
ipcMain.handle('diff:commit', (_e, request: DiffCommitRequest) =>
  commitDiff(request),
);
ipcMain.handle('pr:read', (_e, root: string) => readPullRequestContext(root));
ipcMain.handle(
  'pr:create',
  (
    _e,
    request: { root: string; title: string; body: string; draft: boolean },
  ) => createPullRequest(request),
);
ipcMain.handle('shell:reveal', (_e, target: string) => {
  shell.showItemInFolder(target);
});
/**
 * Opens a web URL in the user's browser.
 *
 * Deliberately restricted to http(s). `shell.openExternal` hands any other
 * scheme to whatever the OS registered for it, which is how a renderer bug or
 * a hostile string turns into launching a local program -- and the URLs that
 * reach here come from `gh`'s output, not from us.
 */
/**
 * Copy and paste through the platform, for the Edit menu.
 *
 * These exist because macOS routes the standard editing chords through the
 * application menu: with no Edit menu, Cmd+C and Cmd+V reach nothing at all,
 * and every text surface in the app -- the transcript, the composer, every
 * dialog field -- silently refuses to copy. Windows and Linux never had the
 * problem, because Chromium handles those keys itself.
 */
ipcMain.handle('clipboard:copy-selection', (e) => {
  e.sender.copy();
});
ipcMain.handle('clipboard:paste-selection', (e) => {
  e.sender.paste();
});

ipcMain.handle('shell:open-external', (_e, url: string) => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  void shell.openExternal(parsed.toString());
  return true;
});
/**
 * An image a message points at, as a data URL, or null.
 *
 * The renderer cannot read a `file://` path and must not fetch an address out
 * of a transcript, so the daemon reads it, for any client. `cwd` is the session's
 * own folder from `SessionSnapshot` -- never a value the message supplied -- and
 * the read refuses anything outside it. Null is the ordinary answer for a remote
 * or unreadable image, and the caller keeps its link.
 */
ipcMain.handle('image:read-local', (_e, request: { cwd: string; src: string }) =>
  daemon.request('image/read-local', request),
);

/**
 * Deep link to the pane holding our Apple events grant.
 *
 * Sertum only shows up there once it has actually asked to control something,
 * which needs NSAppleEventsUsageDescription in the bundle -- see the key set
 * in forge.config.ts and scripts/dev-app-name.js.
 */
ipcMain.handle('shell:automation-settings', () =>
  shell.openExternal(
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
  ),
);
ipcMain.handle('session:kill', (_e, id: string) =>
  daemon.request('session/kill', id),
);
ipcMain.handle('session:diagnostics', (_e, id: string) =>
  daemon.request('session/diagnostics', id),
);
ipcMain.handle('session:interrupt-turn', (_e, id: string) =>
  daemon.request('session/interrupt-turn', id),
);
ipcMain.handle('session:tool-gate', (_e, p: { id: string; paused: boolean }) =>
  daemon.request('session/tool-gate', p),
);
ipcMain.handle(
  'session:permission-mode',
  (_e, p: { id: string; mode: PermissionMode }) =>
    daemon.request('session/permission-mode', p),
);
ipcMain.handle('session:models', (_e, id: string) =>
  daemon.request('session/models', id),
);
ipcMain.handle('session:model', (_e, p: { id: string; model: string }) =>
  daemon.request('session/model', p),
);
ipcMain.handle('session:efforts', (_e, id: string) =>
  daemon.request('session/efforts', id),
);
ipcMain.handle('session:effort', (_e, p: { id: string; effort: string }) =>
  daemon.request('session/effort', p),
);
ipcMain.handle('session:rename', (_e, p: { id: string; label: string }) =>
  daemon.request('session/rename', p),
);
ipcMain.handle('session:remove', async (_e, id: string) => {
  const gone = await daemon.request<boolean>('session/remove', id);
  if (gone) sessionCache.delete(id);
  return gone;
});
ipcMain.handle(
  'session:resumable',
  (_e, p: { agent: AgentKind; cwd: string }) =>
    daemon.request<ResumableSession[]>('session/resumable', p),
);
ipcMain.handle(
  'session:resume',
  async (_e, p: { r: ResumableSession; label?: string }) => {
    const snapshot = await daemon.request<SessionSnapshot>('session/resume', p);
    sessionCache.set(snapshot.id, snapshot);
    return snapshot;
  },
);
ipcMain.handle('workspace:default-cwd', () => defaultCwd());
ipcMain.handle('settings:get', () => getSettings());
ipcMain.handle('settings:set', (_e, patch: Partial<Settings>) => {
  const before = getSettings().paneLayout;
  const stored = setSettings(patch);
  pushFabricSettings();  // The View menu carries the layout radio set, so it has to be rebuilt when
  // the layout is changed from anywhere else -- the picker, a shortcut, or a
  // pane close collapsing back to Single.
  if (stored.paneLayout !== before) buildMenu();
  return stored;
});
/**
 * The chat view's one data source: the session's transcript, parsed into
 * conversation items. Resolution reuses `transcriptFor`, so the same rules
 * apply as for model and context readouts — a Claude session is only matched
 * exactly, never guessed by cwd.
 */
/** A typed message, for any transport. The daemon sends it or holds it. */
ipcMain.handle(
  'chat:submit',
  (_e, p: { id: string; text: string; attachments?: ChatAttachment[] }) =>
    daemon.request('chat/submit', p),
);
ipcMain.handle('chat:queue-remove', (_e, p: { id: string; messageId: number }) =>
  daemon.request('chat/queue-remove', p),
);
ipcMain.handle('agent:login', (_e, id: string) => daemon.request('agent/login', { id }));
ipcMain.handle('mcp:list', (_e, id: string) => daemon.request('mcp/list', id));
ipcMain.handle(
  'mcp:action',
  (_e, p: { id: string; name: string; action: McpServerAction }) => daemon.request('mcp/action', p),
);
ipcMain.handle('conversation:read', (_e, id: string, request?: ConversationReadRequest) =>
  daemon.request('conversation/read', { ...request, id }),
);
ipcMain.handle('conversation:page', (_e, id: string, request: ConversationPageRequest) =>
  daemon.request('conversation/page', { ...request, id }),
);
ipcMain.handle('gateway:status', () => daemon.request('gateway/status'));
ipcMain.handle('gateway:set-enabled', (_e, enabled: boolean) =>
  daemon.request('gateway/set-enabled', { enabled }),
);
ipcMain.handle('gateway:pair-begin', () => daemon.request('gateway/pair-begin'));
ipcMain.handle('gateway:pair-cancel', () => daemon.request('gateway/pair-cancel'));
ipcMain.handle('gateway:revoke', (_e, id: string) => daemon.request('gateway/revoke', { id }));
ipcMain.handle('conversation:item', (_e, id: string, request: ConversationItemRequest) =>
  daemon.request('conversation/item', { ...request, id }),
);

ipcMain.handle('discovery:list', () => daemon.request('discovery/list'));ipcMain.handle('discovery:focus', (_e, pid: number) =>
  focusExternalSession(pid),
);

/**
 * Daemon-hosted sessions can have a real terminal opened onto them, because
 * the supervisor -- not another terminal emulator -- owns the PTY.
 */
ipcMain.handle('discovery:attach', (_e, d: DiscoveredSession) =>
  daemon.request('discovery/attach', d),
);

ipcMain.handle('discovery:monitor', (_e, d: DiscoveredSession) =>
  daemon.request('discovery/monitor', d),
);

// Declared once per adapter and fixed for the app's life; the renderer reads
// them at startup so the UI can say what an agent cannot do before trying.
ipcMain.handle('agent:capabilities', () =>
  daemon.request('agent/capabilities'),
);
ipcMain.handle('adapters:status', () => daemon.request('adapters/status'));
// Both wait out a full app-server start (readiness, connect, initialize), and
// a repair runs nvm first, so the ordinary 30s request deadline is too short.
ipcMain.handle('codex:restart', () =>
  daemon.request('codex/restart', undefined, 90_000),
);
ipcMain.handle('codex:repair', () =>
  daemon.request('codex/repair', undefined, 180_000),
);
ipcMain.handle('agent:detect', (_e, agent: ManagedAgent) =>
  daemon.request('agent/detect', agent),
);
ipcMain.handle('workspace:inspect', (_e, dir: string) => inspectDirectory(dir));
ipcMain.handle('dialog:pick-directory', async (_e, startIn?: string) => {
  const result = await dialog.showOpenDialog({
    title: 'Choose a working folder',
    defaultPath: startIn || defaultCwd(),
    properties: ['openDirectory', 'createDirectory'],
    buttonLabel: 'Use this folder',
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});
ipcMain.handle('dialog:pick-file', async (_e, startIn?: string) => {
  const result = await dialog.showOpenDialog({
    title: 'Choose an executable',
    defaultPath: startIn || undefined,
    properties: ['openFile'],
    buttonLabel: 'Use this file',
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});
ipcMain.handle('chat:pick-attachments', async (_e, startIn?: string) => {
  const result = await dialog.showOpenDialog({
    title: 'Add attachments',
    defaultPath: startIn || undefined,
    properties: ['openFile', 'multiSelections'],
    buttonLabel: 'Attach',
  });
  if (result.canceled) return [];
  return result.filePaths
    .map(describeChatAttachment)
    .filter((attachment): attachment is ChatAttachment => attachment !== null);
});
ipcMain.handle(
  'chat:attachment-preview',
  (_e, attachment: ChatAttachment) => readChatAttachmentPreview(attachment),
);
// Keystrokes are the hot path: fire-and-forget, no response round trip.
ipcMain.on('pty:input', (_e, p: { id: string; data: string }) =>
  daemon.send('pty/input', p),
);
ipcMain.on('pty:resize', (_e, p: { id: string } & PtySize) =>
  daemon.send('pty/resize', p),
);
// The renderer asks for a repaint of a session that predates it — a GUI
// reopened onto a daemon that kept the session alive. The daemon answers on
// the event stream so the replay is ordered against live output.
ipcMain.handle('pty:replay', (_e, id: string) =>
  daemon.request('pty/replay', id),
);
// The deliberate way to end everything: kills every session, then the
// daemon itself. Without this there would be orphaned agents with no UI
// left to reclaim them.
ipcMain.handle('daemon:stop', () => daemon.request('daemon/stop'));
app.on('ready', async () => {
  // Squirrel callbacks only maintain shortcuts. Their asynchronous quit can
  // race ready; starting a detached broker here keeps installation alive.
  if (started || !hasSingleInstanceLock) return;
  if (squirrelFirstRun) {
    // Say the install worked, then go. Nothing above this line has started a
    // daemon, a tray or a window, and nothing below it runs. The message box
    // needs 'ready' -- unlike showErrorBox, which is why this waits here
    // rather than answering at the argv check.
    dialog.showMessageBoxSync({
      type: 'info',
      title: 'Sertum',
      message: 'Sertum was installed successfully.',
      detail:
        'Launch it from the Start menu or the desktop shortcut when you are '
        + 'ready. Sertum keeps a background process for your agent sessions '
        + 'once it starts, so it does not start itself here.',
      buttons: ['OK'],
    });
    app.quit();
    return;
  }
  app.setAboutPanelOptions({
    applicationName: 'Sertum',
    applicationVersion: app.getVersion(),
    credits: 'One window for every coding agent you have running.',
  });

  // Join the daemon, or start one. The window opens either way: a fabric
  // that failed to come up presents as an empty session list plus a console
  // trail, not as an app that never appears.
  try {
    await daemon.ensure();
  } catch (err) {
    console.error('[sertum] could not reach sertumd:', err);
  }

  buildMenu();
  createTray();
  createWindow();
});

app.on('window-all-closed', () => {
  // The tray is the persistent surface on every desktop platform.
});


/**
 * Everything that must happen before the process goes away, exactly once.
 *
 * `before-quit` covers the exits Electron knows about, but it does not fire
 * when the process is signalled -- which in development is the common case,
 * since Ctrl-C on `npm start` reaches Electron as SIGINT. Without a handler
 * the default disposition kills us outright and the codex app server we
 * spawned is reparented to init, one stray per abnormal exit.
 *
 * SIGKILL and a hard crash still cannot be trapped. Those are what the
 * startup reap covers.
 */
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  // Disconnect, nothing more. Sessions belong to the daemon now, so the
  // quit-drain dance this function used to perform — and the node-pty
  // teardown crash it existed to dodge — left this process with the PTYs.
  daemon.dispose();
  tray?.destroy();
  tray = null;
}

app.on('before-quit', () => shutdown());

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    shutdown();
    process.exit(0);
  });
}

app.on('activate', () => {
  showMainWindow();
});

/**
 * Menu scaffold. Items map to the wireframes in section 04; only the ones
 * phase 01 can honour are enabled, the rest stay visible but disabled so the
 * shape of the app is legible from the first run.
 */
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const send = (channel: string) => () => {
    if (!menuModalOpen) broadcast(channel, null);
  };
  /**
   * For the commands a modal must not disable. Editing chords are the whole
   * set: a dialog is exactly where someone pastes a branch name or copies an
   * error, so routing them through `send` would have made Cmd+V dead in the
   * one place it is most wanted.
   */
  const sendAlways = (channel: string) => () => broadcast(channel, null);
  // The radio ticks have to start where the stored layout is, or the menu
  // disagrees with the window until the user opens the picker.
  const layout = getSettings().paneLayout;

  const appMenu: Electron.MenuItemConstructorOptions = {
    label: 'Sertum',
    submenu: [
      { role: 'about', label: 'About Sertum' },
      { type: 'separator' },
      {
        label: 'Settings…',
        accelerator: accel('settings'),
        click: send('menu:settings'),
      },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide', label: 'Hide Sertum' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      {
        label: 'Quit Sertum Completely…',
        accelerator: 'Cmd+Q',
        click: () => void quitCompletely(),
      },
    ],
  };

  /**
   * The Edit menu, macOS only and deliberately so.
   *
   * macOS delivers the standard editing chords through the application menu,
   * so without this menu Cmd+C, Cmd+V and Cmd+A do nothing anywhere in the
   * app. On Windows and Linux Chromium already handles them, and adding the
   * usual roles there would be a regression rather than a fix: their default
   * accelerator is `CmdOrCtrl+C`, which would take Ctrl+C away from the
   * terminal -- where, with no selection, it is the interrupt that stops the
   * agent.
   *
   * Copy and Paste are routed through the renderer rather than given the
   * `copy`/`paste` roles, because a terminal is not an ordinary text surface:
   * xterm's selection is not a DOM selection, and its paste has to turn an
   * image into a path before any byte reaches the PTY. The renderer asks the
   * focused pane first and falls back to the platform's own behaviour, which
   * is what makes a plain textarea act exactly as it does everywhere else.
   *
   * Note it is absent from the modal-disabling list: while a dialog is up,
   * copying and pasting inside its fields must keep working.
   */
  const editMenu: Electron.MenuItemConstructorOptions = {
    id: 'edit-menu',
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { label: 'Copy', accelerator: 'Cmd+C', click: sendAlways('menu:copy') },
      { label: 'Paste', accelerator: 'Cmd+V', click: sendAlways('menu:paste') },
      { role: 'selectAll' },
    ],
  };

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [appMenu, editMenu] : []),
    {
      id: 'file-menu',
      label: 'File',
      submenu: [
        { label: 'Add Repository…', enabled: false },
        // Worktrees outlive the sessions that used them, so the manager has
        // to be reachable with nothing open -- the row menu alone would hide
        // it behind the very session you just closed.
        {
          label: 'Worktree Manager…',
          accelerator: accel('worktrees'),
          click: send('menu:worktrees'),
        },
        // macOS keeps Settings in the app menu; every other platform has no
        // app menu, so File is where it belongs and where Ctrl+, is bound.
        ...(isMac
          ? []
          : ([
              { type: 'separator' },
              {
                label: 'Settings…',
                accelerator: accel('settings'),
                click: send('menu:settings'),
              },
            ] as Electron.MenuItemConstructorOptions[])),
        { type: 'separator' },
        {
          id: 'file-close-tab',
          label: 'Close Tab',
          accelerator: accel('close-tab'),
          click: send('menu:close-tab'),
          enabled: false,
        },
        isMac
          ? { role: 'close' }
          : {
              label: 'Quit Sertum Completely…',
              click: () => void quitCompletely(),
            },
      ],
    },
    {
      id: 'session-menu',
      label: 'Session',
      submenu: [
        // The three ways a session gets into the window, kept together: start
        // one, adopt a process another terminal owns, or start a new process
        // bound to a past conversation's id. None of them acts on the selected
        // row, so none carries an id in applyMenuState and all three stay live
        // with nothing open.
        {
          label: 'New Session…',
          accelerator: accel('new-session'),
          click: send('menu:new-session'),
        },
        {
          label: 'Import Running Sessions…',
          click: send('menu:import-sessions'),
        },
        {
          label: 'Resume a Previous Session…',
          click: send('menu:resume-session'),
        },
        { type: 'separator' },
        // No accelerator: D2 draws this as Enter, but that is Enter on a
        // focused sidebar row, and a menu accelerator would swallow every
        // Enter in the app -- including keystrokes meant for the terminal.
        {
          id: 'session-rename',
          label: 'Rename…',
          click: send('menu:rename'),
          enabled: false,
        },
        { type: 'separator' },
        {
          id: 'session-interrupt',
          label: 'Interrupt Turn',
          accelerator: accel('interrupt'),
          click: send('menu:interrupt'),
          enabled: false,
        },
        {
          id: 'session-stop',
          label: 'Stop Session',
          click: send('menu:stop'),
          enabled: false,
        },
        { type: 'separator' },
        // Moving between sessions is a property of the list, not of any
        // agent, so these behave identically for Claude, Codex and a shell.
        {
          id: 'session-next',
          label: 'Next Session',
          accelerator: accel('next-session'),
          click: send('menu:next-session'),
          enabled: false,
        },
        {
          id: 'session-prev',
          label: 'Previous Session',
          accelerator: accel('prev-session'),
          click: send('menu:prev-session'),
          enabled: false,
        },
        {
          id: 'session-goto',
          label: 'Go to Session',
          enabled: false,
          submenu: Array.from({ length: 9 }, (_, i) => ({
            id: `session-goto-${i + 1}`,
            label: `Session ${i + 1}`,
            accelerator: `CmdOrCtrl+${i + 1}`,
            click: send(`menu:goto-session-${i + 1}`),
            enabled: false,
          })),
        },
        { type: 'separator' },
        { label: 'Session Info', accelerator: 'CmdOrCtrl+I', enabled: false },
      ],
    },
    {
      id: 'view-menu',
      label: 'View',
      submenu: [
        {
          label: 'Command Palette…',
          accelerator: accel('palette'),
          click: send('menu:palette'),
        },
        { type: 'separator' },
        // Design section 07. The radio set mirrors the layout picker, and the
        // accelerators live here rather than in the renderer so they keep
        // working while focus is inside a terminal -- a keystroke the renderer
        // would have to intercept is a keystroke the agent's TUI never sees.
        {
          label: 'Pane Layout…',
          accelerator: accel('layout-picker'),
          click: send('menu:layout-picker'),
        },
        {
          label: 'Layout',
          submenu: [
            {
              label: 'Single',
              type: 'radio',
              checked: layout === 'single',
              accelerator: 'CmdOrCtrl+Alt+1',
              click: send('menu:layout-single'),
            },
            {
              label: 'Columns',
              type: 'radio',
              checked: layout === 'columns',
              accelerator: 'CmdOrCtrl+Alt+2',
              click: send('menu:layout-columns'),
            },
            {
              label: 'Rows',
              type: 'radio',
              checked: layout === 'rows',
              accelerator: 'CmdOrCtrl+Alt+3',
              click: send('menu:layout-rows'),
            },
            {
              label: 'Grid',
              type: 'radio',
              checked: layout === 'grid',
              accelerator: 'CmdOrCtrl+Alt+4',
              click: send('menu:layout-grid'),
            },
          ],
        },
        {
          label: 'Panes',
          submenu: [
            {
              label: 'Split Focused Pane Right',
              accelerator: accel('split-right'),
              click: send('menu:split-right'),
            },
            {
              label: 'Split Focused Pane Down',
              accelerator: accel('split-down'),
              click: send('menu:split-down'),
            },
            { type: 'separator' },
            {
              label: 'Maximise Focused Pane',
              accelerator: accel('maximise-pane'),
              click: send('menu:maximise-pane'),
            },
            {
              label: 'Close Focused Pane',
              accelerator: accel('close-pane'),
              click: send('menu:close-pane'),
            },
            {
              label: 'Reset Pane Sizes',
              accelerator: accel('reset-panes'),
              click: send('menu:reset-panes'),
            },
            { type: 'separator' },
            // Design notes 249, 257 and 263: one binding per direction, which
            // a two-pane layout answers on its own axis only.
            {
              label: 'Focus Pane Left',
              accelerator: accel('focus-pane-left'),
              click: send('menu:focus-pane-left'),
            },
            {
              label: 'Focus Pane Right',
              accelerator: accel('focus-pane-right'),
              click: send('menu:focus-pane-right'),
            },
            {
              label: 'Focus Pane Up',
              accelerator: accel('focus-pane-up'),
              click: send('menu:focus-pane-up'),
            },
            {
              label: 'Focus Pane Down',
              accelerator: accel('focus-pane-down'),
              click: send('menu:focus-pane-down'),
            },
          ],
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { id: 'window-menu', role: 'windowMenu' },
  ];

  const built = Menu.buildFromTemplate(template);
  if (menuModalOpen) {
    for (const id of ['file-menu', 'session-menu', 'view-menu', 'window-menu']) {
      const item = built.getMenuItemById(id);
      if (item) item.enabled = false;
    }
  }
  Menu.setApplicationMenu(built);
}

/**
 * Greys out the commands that have nothing to act on.
 *
 * Every session command is a no-op without a session, and the renderer's
 * handlers already guard on that -- so before this the whole Session menu
 * looked live with nothing open and silently did nothing when clicked, which
 * is the one thing a menu must never do. Items are built disabled and enabled
 * from here, so there is no flash of a live-looking menu at startup either.
 *
 * Toggling the built items rather than rebuilding the menu: a rebuild on every
 * session event would run hundreds of times during a single turn, and the
 * renderer only sends this when the answer actually changes.
 */
let menuModalOpen = false;

function applyMenuState(state: MenuState): void {
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  const set = (id: string, enabled: boolean) => {
    const item = menu.getMenuItemById(id);
    if (item) item.enabled = enabled;
  };

  menuModalOpen = state.modalOpen;
  for (const id of ['file-menu', 'session-menu', 'view-menu', 'window-menu']) {
    set(id, !state.modalOpen);
  }

  set('file-close-tab', !state.modalOpen && state.hasActive);
  set('session-rename', !state.modalOpen && state.hasActive);
  // Interrupting or stopping needs a live process, not merely a selected row.
  set('session-interrupt', !state.modalOpen && state.activeRunning);
  set('session-stop', !state.modalOpen && state.activeRunning);
  // With one session, next and previous both land back on it.
  set('session-next', !state.modalOpen && state.count > 1);
  set('session-prev', !state.modalOpen && state.count > 1);
  set('session-goto', !state.modalOpen && state.gotoLimit > 0);
  for (let n = 1; n <= 9; n += 1) {
    set(`session-goto-${n}`, !state.modalOpen && n <= state.gotoLimit);
  }
}
