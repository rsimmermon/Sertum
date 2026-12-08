/** Contracts shared between the main and renderer processes. */

/**
 * The one status vocabulary the whole app speaks.
 *
 * Plane 2 of the architecture: these values come from agent adapter events
 * (Claude Code hooks, Codex app-server JSON-RPC), never from parsing terminal
 * output. Until the adapters land, only `working`, `idle` and `attention` are
 * produced -- by process lifecycle, which is the one thing the PTY layer
 * legitimately knows.
 */
export type SessionStatus =
  | 'working'
  | 'needs-input'
  | 'attention'
  | 'done'
  | 'idle';

export type AgentKind = 'claude' | 'codex' | 'grok' | 'shell';

/**
 * The agents with a CLI of their own to find, configure and report on.
 *
 * A shell is excluded because there is nothing to detect: it is whatever the
 * environment already says it is. Naming this once keeps Settings, detection
 * and the status bar from each spelling the union out and drifting apart.
 */
export type ManagedAgent = Exclude<AgentKind, 'shell'>;

/**
 * What an agent can do beyond running in a terminal, one name per capability
 * the UI offers.
 *
 * Every adapter answers every one of these, explicitly, in its `capabilities`
 * record -- adding a name here fails to compile until each agent has said yes
 * or no. That is the point: a declined capability is a deliberate answer with
 * a reason the UI can show, distinct from one nobody thought about. The UI
 * reads the answers up front and renders honestly, instead of calling a
 * method to find out that it does nothing.
 */
export type AgentCapability =
  /** Mirror a session's Sertum label into the agent's own records (C3). */
  | 'rename-remote'
  /**
   * Publish a session we own so it can be steered from another device.
   *
   * Publish only. Listing the sessions an account has running on *other*
   * machines is a separate capability nobody can implement yet: Claude Code
   * exposes that roster to a slash command inside a connected session and
   * nowhere a program can read, and reading it off the TUI would be plane 1
   * pretending to be plane 2.
   */
  | 'remote-control'
  /** Add structured guidance without writing characters into the PTY. */
  | 'turn-steer'
  /** Stop an active turn through the agent's structured control plane. */
  | 'turn-interrupt'
  /** Deny tool execution until the user explicitly resumes it. */
  | 'tool-gate'
  /** Decide individual tool calls from stored rules (wireframe E2). */
  | 'permission-rules'
  /**
   * Change how the agent decides permissions for the rest of the session —
   * plan, auto, accept edits — without restarting it.
   *
   * Answered `ok` by the agent, but only a session on that agent's structured
   * transport actually has the channel to say it on; a PTY-backed session
   * carries the mode it was started with. The handler says so rather than
   * failing quietly.
   */
  | 'permission-mode'
  /**
   * Change how hard the agent thinks per turn — its reasoning effort — from
   * the levels that agent publishes for the model the session is on.
   *
   * The twin of `model-select`, and for the same reason the two chips sit
   * together: what a turn runs on and how much it reasons are the pair of
   * settings that decide how a turn goes. Each agent answers with its own
   * ladder and its own channel, and the level is never Sertum's invention —
   * Claude's `list_models` rows carry `supportedEffortLevels`, Codex's
   * `model/list` rows carry `supportedReasoningEfforts`, and Grok's own
   * model cache carries `reasoning_efforts`.
   */
  | 'thinking-level'
  /**
   * Render the session as a conversation read from the agent's own
   * transcript on disk — the conversation view's structured content source.
   *
   * Read-only by construction: the transcript is the agent's own account of
   * the conversation (the same class of source as a hook payload), so this is
   * plane 2 widened from status to content, never pixels parsed for meaning.
   * Input still goes to the PTY.
   */
  | 'conversation-view'
  /**
   * Run a session over the agent's structured chat protocol instead of a PTY
   * through the structured conversation transport. A `stream` session has no terminal at
   * all: input goes down the agent's own bidirectional channel and content
   * comes back structured. A session type alongside terminal sessions, never
   * a replacement — the TUI still carries slash commands, plan mode and the
   * agent's own rendering, which this deliberately does not reimplement.
   */
  | 'structured-conversation'
  /**
   * Host the session in the agent's own daemon rather than in `sertumd`.
   * Claude solves this for itself (`--bg`, `claude attach`); agents with no
   * adopted native daemon decline. General window-close persistence does not
   * depend on this capability: `sertumd` owns every ordinary session.
   */
  | 'background-host'
  /**
   * Start a brand-new process bound to a past conversation's own id, so the
   * agent continues exactly where it left off instead of beginning blank.
   *
   * Only meaningful for a structured-conversation session — there is no PTY
   * state to resume into, only the agent's own transcript — so every adapter
   * answering `ok` also sets `requires: 'structured-conversation'`.
   */
  | 'session-resume'
  /**
   * List and manage the MCP servers visible to this session. The inventory,
   * connection state and actions come from the agent's structured control
   * surface, so PTY-backed sessions retain their native `/mcp` UI.
   */
  | 'mcp-management'
  /**
   * List the models this session could run, and switch it to one of them
   * without restarting it.
   *
   * Unlike `permission-mode` this is not structured-transport-bound by
   * nature; it depends on where the agent keeps the control. Claude and
   * Codex answer over their structured channels and so declare
   * `requires: 'structured-conversation'`, while Grok's is a command on its
   * own prompt, which a PTY-backed session has.
   */
  | 'model-select';

/**
 * How the agent decides whether a tool call may run.
 *
 * These are Claude Code's own names on the wire. Note `default` is what the
 * CLI's `--permission-mode manual` becomes -- the flag takes `manual`, the
 * protocol answers `default`, and they are one mode. `bypassPermissions` is
 * only settable on a session launched with `--dangerously-skip-permissions`,
 * which Sertum does not do, so it is offered disabled carrying that reason
 * rather than as a switch that reports an error when pressed.
 */
export type PermissionMode =
  | 'default'
  | 'auto'
  | 'acceptEdits'
  | 'plan'
  | 'dontAsk'
  | 'codex-read-only'
  | 'codex-ask'
  | 'codex-auto-review'
  | 'codex-full-access'
  | 'bypassPermissions';

/**
 * One model an agent offers, read from that agent's own catalogue.
 *
 * Never a list Sertum keeps: Claude answers `list_models` on the session's
 * own control channel, Codex answers `model/list` on its app server, and
 * Grok's `models_cache.json` is what its own CLI fetched for this account. A
 * hardcoded list would go stale the week a model shipped, and would offer
 * models an account cannot actually run.
 */
export interface AgentModel {
  /** What the agent is told to switch to. */
  id: string;
  /** What to call it in the picker. */
  label: string;
  /** The agent's own one-line description of it, when it wrote one. */
  note: string | null;
  /**
   * The concrete model an alias stands for, when the agent names it.
   *
   * Claude's `default` and `opus[1m]` both resolve to a specific id, and the
   * resolved name is the one the session reports back once a turn starts, so
   * recording that rather than the alias is what stops the chip changing
   * under the reader a turn later.
   */
  resolved: string | null;
}

/**
 * `current` is the model the session says it is on at the moment it was
 * asked, when the agent will say without a turn having run.
 *
 * Worth carrying because the alternative is a chip that reads "Model" on a
 * session that knows perfectly well what it runs: Claude's `get_settings`
 * answers `applied.model` before the first turn, and the snapshot is only
 * seeded from a transcript that does not exist yet. Absent means the agent
 * did not say, never "it has no model".
 */
export type AgentModelList =
  | { ok: true; models: AgentModel[]; current?: string | null }
  | { ok: false; reason: string };

/**
 * What came of asking a session to switch models.
 *
 * `appliesToNextTurn` is the one thing a reader could otherwise get wrong: a
 * turn already running keeps the model it started with, on all three agents,
 * verified rather than assumed. It is set only when a turn was genuinely in
 * flight, because on an idle session "from the next turn" is simply what
 * changing the model means, and saying so would be noise.
 *
 * `label` is the agent's own display name for `model` -- the words on the
 * row that was clicked. No adapter supplies it, because none of them holds
 * the catalogue the picker was built from; the fabric fills it in from the
 * row it validated the request against, so the confirmation under the
 * composer can name the model in the same words the picker did.
 */
export type ModelChangeResult =
  | { ok: true; model: string; label?: string | null; appliesToNextTurn: boolean }
  | { ok: false; reason: string };


/**
 * One row in a session's thinking-level catalogue.
 *
 * Deliberately `AgentModel`'s shape minus `resolved`: a level has no aliases
 * to resolve, because every agent here names it with the same word it
 * reports back.
 */
export interface AgentEffort {
  /** What the agent is told to switch to. */
  id: string;
  /** What to call it in the picker. */
  label: string;
  /** The agent's own one-line description of it, when it wrote one. */
  note: string | null;
}

/** `current` carries the same meaning it does on `AgentModelList`. */
export type AgentEffortList =
  | { ok: true; efforts: AgentEffort[]; current?: string | null }
  | { ok: false; reason: string };

/**
 * What came of asking a session to think harder or less hard.
 *
 * `effort` is what the session is on *now*, which is not always what was
 * asked for: an agent may downgrade a level its current model cannot run,
 * and Claude Code accepts an unusable level with a success it then ignores.
 * Every implementation therefore reads the level back rather than echoing
 * the request, so this field can be shown as fact. `appliesToNextTurn`
 * carries the same meaning it does for a model change.
 */
export type EffortChangeResult =
  | { ok: true; effort: string; label?: string | null; appliesToNextTurn: boolean }
  | { ok: false; reason: string };

/** Yes, or no with the reason in user-facing words. */
export type CapabilityAnswer = { ok: true; requires?: 'structured-conversation'; modes?: readonly PermissionMode[] } | { ok: false; reason: string };

export type AgentCapabilities = Readonly<{
  [K in AgentCapability]: K extends 'permission-mode'
    ? { ok: true; requires: 'structured-conversation'; modes: readonly PermissionMode[] } | { ok: false; reason: string }
    : CapabilityAnswer;
}>;

/**
 * How a session's agent is carried.
 *
 * `pty` is a terminal: bytes in, pixels out, plane 1. `stream` is the agent's
 * own structured chat protocol — for Claude, `--input-format stream-json` /
 * `--output-format stream-json` on a headless process. A stream session has
 * no terminal to show; its conversation view is the whole surface.
 */
export type SessionTransport = 'pty' | 'stream';

/** What the user asked for when starting a session. */
export interface SessionSpec {
  label: string;
  agent: AgentKind;
  cwd: string;
  /** Executable to spawn. */
  command: string;
  args: string[];
  /** How the agent is carried. Every session before stage 2 was `pty`. */
  transport: SessionTransport;
  /**
   * Start the session daemon-hosted, so it keeps running when Sertum
   * closes. Opt-in per session; ignored for an agent whose adapter declines
   * `background-host`. The terminal shown is an attach client, and closing
   * it detaches rather than ends the agent.
   */
  background: boolean;
  /**
   * Start this session published for Remote Control, so it can be steered
   * from claude.ai or the Claude app.
   *
   * Opt-in per session and never inferred: while it is on, the transcript is
   * stored on Anthropic servers to keep devices in step, which is the user's
   * call to make rather than a default to inherit. Ignored for an agent whose
   * adapter declines `remote-control`.
   */
  remoteControl: boolean;
}

/** A session as the renderer sees it. */
/**
 * How this app relates to the process behind a session.
 *
 *   owned     - we spawned it, we own the PTY
 *   attached  - daemon-hosted elsewhere, we opened a terminal onto it
 *   monitored - lives in another terminal; status only, no terminal possible
 */
export type SessionOrigin = 'owned' | 'attached' | 'monitored';

export interface SessionSnapshot extends SessionSpec {
  id: string;
  /** True while the adapter is denying tool execution for this session. */
  toolsPaused: boolean;
  /** Notifications for this session are muted until it finishes (E5). */
  muted: boolean;
  origin: SessionOrigin;
  /** The agent's own session id, when we adopted rather than spawned it. */
  externalId: string | null;
  status: SessionStatus;
  /**
   * Whether the main conversation is mid-turn -- working, or holding its own
   * ask -- and so cannot take a message now.
   *
   * Not the same question as `status`. `status` is the whole session for
   * the dot, notifications and the tray, so a subagent's permission ask
   * turns it amber; but the main thread may have finished its turn and be
   * free to take the next prompt while that subagent waits. The composer
   * queue, the stop sign and the waiting bubble read this; every other
   * surface reads `status`.
   */
  turnActive: boolean;
  /**
   * Messages waiting for the session to be able to take them, oldest first.
   * Held by the daemon, so they outlive a window and every client sees them.
   */
  messageQueue: QueuedChatMessage[];
  /** Why the oldest queued message did not go in. Null while nothing is stuck. */
  queueStalled: string | null;
  /**
   * Subagents running on this session's behalf, from hooks Claude stamps
   * with `agent_id`. Their work never moves `status` or `activity` -- a
   * background agent still running after the main turn ended is not a turn
   * in progress -- except that one asking for permission still wants you.
   */
  subagents: SubagentActivity[];
  pid: number | null;
  startedAt: number;
  exitCode: number | null;
  /** One-line description of what the agent is doing, from adapter events. */
  activity: string | null;
  /** When plane 2 last said anything about this session. */
  lastEventAt: number | null;
  /**
   * True when an adapter is feeding this session's status. False means the
   * dot reflects process lifecycle only -- we do not know what the agent is
   * doing, and the UI should not pretend otherwise.
   */
  adapterBound: boolean;
  /** Model slug in use, when known. */
  model: string | null;
  /**
   * The agent's own display name for `model`, when one is known.
   *
   * Not a field of its own: an agent reports the slug and nothing else, so
   * this is only ever filled from a catalogue row a picker was built from,
   * and it travels with the slug -- dropped whenever `model` moves on
   * without one, since a friendly name left attached to a different slug is
   * a claim the agent never made.
   */
  modelLabel: string | null;
  /** Reasoning effort / thinking level, when the agent reports one. */
  effort: string | null;
  /** Tokens occupying the context window on the latest request. */
  contextTokens: number | null;
  contextLimit: number | null;
  /** Where this session's transcript lives, once known. */
  transcriptPath: string | null;
  /**
   * How the agent is currently deciding permissions, when it has said.
   *
   * Read from the agent rather than assumed: a conversation session's
   * `system/init` reports the mode actually in effect -- which is the user's
   * own `defaultMode` setting unless something changed it -- and every
   * accepted change echoes the mode that resulted. Null means the agent has
   * not said, which is not the same as `default`.
   */
  permissionMode: PermissionMode | null;
}

/** One subagent working for a session, as its own hooks describe it. */
export interface SubagentActivity {
  /** Claude's `agent_id`, stamped on every hook fired inside the subagent. */
  id: string;
  /** `agent_type`: general-purpose, Explore, a custom agent's name. */
  type: string | null;
  /** The same vocabulary as a session's activity line: `Bash…`, `Read`. */
  activity: string | null;
  /** True while it is held on a permission ask. */
  asking: boolean;
}

/** One structured status/activity transition retained for session inspection. */
export interface SessionActivityEvent {
  at: number;
  status: SessionStatus;
  activity: string | null;
}

/** A process in the diagnostic tree rooted at the session's recorded pid. */
export interface SessionProcessInfo {
  pid: number;
  parentPid: number | null;
  command: string;
}

/** An agent-owned child thread/sub-session, when its protocol exposes one. */
export interface SessionSubsessionInfo {
  id: string;
  label: string;
  status: SessionStatus;
  activity: string | null;
  startedAt: number | null;
  lastEventAt: number | null;
}

/** Read-only detail behind the pane's Info action. */
export interface SessionDiagnostics {
  sessionId: string;
  capturedAt: number;
  processes: SessionProcessInfo[];
  subSessions: SessionSubsessionInfo[];
  recentActivity: SessionActivityEvent[];
}

/**
 * What came of asking an agent to change its permission mode.
 *
 * `appliesToNextTurn` says the setting was accepted while a turn was already
 * running. That turn keeps the permissions it started with; the reported
 * mode governs the next one. The mode is always what the agent reported back,
 * never merely what Sertum asked for.
 */
export type PermissionModeResult =
  | { ok: true; mode: PermissionMode; appliesToNextTurn?: boolean }
  | { ok: false; reason: string };

/**
 * One rendered item in a session's conversation, read from the agent's own
 * transcript (the `conversation-view` capability).
 *
 * `at` is the record's own timestamp where the agent writes one; Grok's
 * chat history carries none, so null means "not recorded" rather than "now".
 */
/**
 * How a message's characters should be shown.
 *
 * `text` means rendering would change nothing — there is no markup in it, so
 * the choice never arises. `markdown` means the agent wrote markup and meant
 * it. `markdown-source` means it wrote markup because the markup *is* the
 * answer — the turn asked for the source — so the characters are shown as
 * written. See `main/adapters/markdown-format.ts` for how the three are told
 * apart, and why the reader can always overrule the guess.
 */
export type MessageFormat = 'text' | 'markdown' | 'markdown-source';

/**
 * Why an item's text stops short. `available` means `conversation/item` will send
 * the rest. `too-long` means that has been done and it still would not fit. Absent
 * means the text is whole, which is nearly every item.
 */
export type ItemMore = 'available' | 'too-long';

export type ChatItem =
  | {
      kind: 'message';
      role: 'user' | 'assistant';
      text: string;
      at: number | null;
      /** Always `text` for a user's own words; see `MessageFormat`. */
      format: MessageFormat;
      more?: ItemMore;
    }
  | { kind: 'thinking'; text: string; at: number | null; more?: ItemMore }
  | {
      kind: 'image';
      /** Agent-produced data URL from a structured tool result. */
      src: string;
      alt: string;
      at: number | null;
    }
  | {
      kind: 'tool';
      name: string;
      /** The part of the input a person would read: a command, a path. */
      detail: string | null;
      /** The result, paired by the agent's own call id. Null while running. */
      output: string | null;
      at: number | null;
      more?: ItemMore;
    };

/**
 * A bounded run of a conversation: items `[start, start + items.length)` of
 * `total`. An item's index is its identity for as long as the version's
 * identity half holds, because transcripts only grow.
 */
export interface ConversationSnapshot {
  items: ChatItem[];
  start: number;
  total: number;
  path: string | null;
  updatedAt: number | null;
  /** Why there is nothing to show, when `items` is empty. */
  reason: string | null;
  /**
   * Where this answer read up to, opaque to clients.
   *
   * A poll hands back the version it holds and is told only what moved since.
   * Null when there is no file behind the snapshot, which is every
   * `noConversation` answer -- those are empty, so re-sending one costs nothing
   * worth avoiding.
   */
  version: string | null;
}

/** What moved since the version a poll named, in index order. */
export interface ConversationDelta {
  delta: true;
  changed: Array<{ index: number; item: ChatItem }>;
  total: number;
  updatedAt: number | null;
  version: string;
}

/** A poll: what the client holds. Nothing known means the newest page. */
export interface ConversationReadRequest {
  known?: string | null;
  /** The window held, so changes outside it are not sent. */
  start?: number;
  end?: number;
  /** Whether the window reaches the end, and so wants what arrives after it. */
  follow?: boolean;
}

/** A page of history, either the items before an index or from one onward. */
export interface ConversationPageRequest {
  before?: number;
  from?: number;
  limit?: number;
}

/** One item by index, with `known` naming the content that index belongs to. */
export interface ConversationItemRequest {
  index: number;
  known: string;
}

/** The whole item; or the index no longer means that item; or there is no transcript. */
export type ConversationItemRead =
  | { item: ChatItem }
  | { stale: true }
  | { reason: string };

/**
 * A session's transcript moved. Carries no content: a client that cares asks
 * `conversation/read`, and one looking elsewhere has paid for one small frame.
 */
export interface ConversationChangedEvent {
  id: string;
}

/** Word that the transcript has not moved since the version the poll named. */
export interface ConversationUnchanged {
  unchanged: true;
}

/**
 * What a conversation poll gets back.
 *
 * A chat pane polls once a second for as long as it is open, and a snapshot
 * is not small: a Codex session with pasted images measured 9.3 MB, of which
 * 99.7% was base64 image data, and every pane was being sent all of it every
 * second whether or not a byte had changed. Parsing that on the GUI's main
 * thread saturated a core, starved the event loop and left the window
 * unresponsive until the pipe timed out. The transcript only changes when the
 * agent writes, so the overwhelmingly common answer is that nothing has.
 */
export type ConversationRead =
  | ConversationSnapshot
  | ConversationDelta
  | ConversationUnchanged;

export interface PtyDataEvent {
  id: string;
  data: string;
}

export interface PtyExitEvent {
  id: string;
  exitCode: number;
  signal?: number;
}

/**
 * An agent session running outside Sertum.
 *
 * `adoptMode` reflects an OS constraint, not a preference: only a
 * daemon-hosted session can have a terminal opened onto it here.
 */
export interface DiscoveredSession {
  agent: AgentKind;
  sessionId: string;
  pid: number | null;
  kind: string;
  name: string;
  cwd: string;
  status: SessionStatus;
  adoptMode: 'attach' | 'monitor';
  messagingSocket: string | null;
  /** One-line description read from the session's own transcript. */
  summary: string | null;
  lastActivityAt: number | null;
}

/**
 * A past conversation this app is not running, found by reading the agent's
 * own record — Claude's transcript directory, Codex's `thread/list` — rather
 * than the process table. This is what the resume dialog lists; picking one
 * starts a brand-new process bound to its id, the `session-resume`
 * capability's one job.
 *
 * Unlike `DiscoveredSession`, there is no live process here at all: no pid,
 * no status, nothing to adopt. Just an id an agent can be asked to continue.
 */
export interface ResumableSession {
  agent: AgentKind;
  /** The agent's own session/thread id, passed back to resume it. */
  externalId: string;
  cwd: string;
  /** One-line description of the conversation, from the agent's own record. */
  preview: string | null;
  /** When the agent last wrote to this session, epoch ms, when known. */
  updatedAt: number | null;
  /** The agent's own name for the session, when it tracks one (Codex). */
  name: string | null;
}

/** Outcome of asking the OS to raise the window owning a session. */
export interface FocusOutcome {
  ok: boolean;
  app?: string;
  reason?: string;
  /** macOS withheld Automation consent, so the user has a toggle to flip. */
  needsPermission?: boolean;
}

/**
 * A fix Sertum knows how to run for a Codex app server that refused to start,
 * offered only behind an explicit confirmation.
 *
 * `nvm-trust`: nvm for Windows' firewall refused a `codex.cmd` shim that an
 * update rewrote. `commands` is exactly what will run, for the confirmation
 * to show.
 */
export interface CodexRepair {
  kind: 'nvm-trust';
  module: string;
  commands: string[];
}

/** Outcome of retrying or repairing the Codex app server. */
export interface CodexRecovery {
  ok: boolean;
  /** Why it is still down, in the words of whatever refused it. */
  reason?: string;
}

export interface AdapterStatus {
  claude: { connected: boolean; port: number; events: number; binaryFound: boolean };
  codex: {
    connected: boolean;
    url: string;
    events: number;
    binaryFound: boolean;
    /** Why the app server is down, from its own stderr; null while it is up. */
    error: string | null;
    /** A repair for that particular refusal, when one is known. */
    repair: CodexRepair | null;
  };
  /**
   * Grok has nothing to connect to. Its status comes from tailing each
   * session's own event log, so the only thing that can be missing is the CLI
   * itself -- hence a count of what is being followed rather than a
   * connection flag the other two need.
   */
  grok: { watching: number; events: number; binaryFound: boolean };
}

/**
 * What the application menu needs in order to disable what cannot act.
 *
 * The renderer is the only honest source: it owns which session is focused,
 * what order the list is in, and whether a split is up -- and `⌘1…9` addresses
 * panes rather than sessions while one is. Main holds the menu but knows none
 * of that, so the renderer states the conclusions rather than the inputs.
 */
export interface MenuState {
  /** An in-app dialog owns the window; outside commands must not act. */
  modalOpen: boolean;
  /** Sessions that exist. */
  count: number;
  /** A session is focused, so the per-session commands have a target. */
  hasActive: boolean;
  /** That session still has a live process to interrupt or stop. */
  activeRunning: boolean;
  /** Highest N that `⌘N` can actually reach — panes when a split is up. */
  gotoLimit: number;
}

/** What auto-detection found for one agent, ignoring any saved override. */
export interface BinaryDetection {
  /** The resolved, existence-checked path, or null if nothing was found. */
  path: string | null;
}

/** What we can tell the user about a candidate working folder. */
export interface DirectoryInfo {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  isGitRepo: boolean;
  branch: string | null;
  /** Present when the folder is a git worktree rather than a main checkout. */
  isWorktree: boolean;
}

/** One git worktree in the C9 inventory. */
export interface WorktreeInfo {
  path: string;
  name: string;
  /** Null when the worktree is on a detached HEAD. */
  branch: string | null;
  detached: boolean;
  locked: boolean;
  /** The repository's own checkout, which can never be removed. */
  isMain: boolean;
  modified: number;
  untracked: number;
  /** Already contained in the default branch, so safe to reclaim. */
  merged: boolean;
  /** Null where the size could not be measured. */
  sizeBytes: number | null;
  /**
   * Created and kept by Sertum's pool, as opposed to one made by hand. Pooled
   * worktrees are the ones reuse and reclaim apply to.
   */
  managed: boolean;
  /**
   * Sessions whose working folder lies inside this worktree.
   *
   * A list rather than one id because nothing stops two sessions sharing a
   * checkout, and this is the field removal is gated on -- reporting only the
   * first would let the second be deleted out from under.
   */
  sessionIds: string[];
}

/** Outcome of asking for a worktree to be deleted. */
export interface WorktreeRemoveResult {
  ok: boolean;
  reason?: string;
  /**
   * Sessions occupying the folder, when that is why the removal was refused.
   * Returned so the caller can name them: the main process knows ids, only
   * the renderer knows what the user calls them.
   */
  busySessionIds?: string[];
}

export interface WorktreeInventory {
  repo: string;
  root: string;
  worktrees: WorktreeInfo[];
  /** Untracked files copied into every new worktree, when configured. */
  includeFile: { path: string; entries: string[] } | null;
}

/** Outcome of asking for a worktree to work in (wireframe C1 isolation). */
export interface WorktreeProvisionResult {
  ok: boolean;
  path?: string;
  /** An existing managed worktree was handed back rather than created. */
  reused?: boolean;
  /** Untracked files copied in from .worktreeinclude. */
  copied?: string[];
  /** Why the E4 bootstrap command failed. Absent when it ran or was unset. */
  bootstrap?: string;
  reason?: string;
}

/** One changed path in C11's Git-backed review inventory. */
export interface DiffFileInfo {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  /** Why this path cannot be rendered, when Git has no useful text patch. */
  reason: string | null;
}

/** Read-only summary of the worktree changes shown by wireframe C11. */
export interface DiffInventory {
  root: string;
  branch: string | null;
  /**
   * Where a push would land, e.g. `origin/main`, resolved by reading Git
   * rather than assuming a remote name. Null when there is nowhere to push.
   */
  pushTarget: string | null;
  /** Why `pushTarget` is null, as user-facing copy. */
  pushReason: string | null;
  files: DiffFileInfo[];
  additions: number;
  deletions: number;
}

/** A single file's unified diff, loaded only when its row is selected. */
export interface DiffFilePatch {
  path: string;
  patch: string | null;
  reason: string | null;
}

export interface DiffDiscardResult {
  ok: boolean;
  reason?: string;
}

/**
 * What C15 asks Git to do. Paths are the rows ticked in C11's inventory, so
 * an empty list is a caller error rather than "commit everything".
 */
export interface DiffCommitRequest {
  root: string;
  message: string;
  paths: string[];
  push: boolean;
}

/**
 * Committing and pushing succeed independently, so they are reported
 * independently: a commit that lands and a push that cannot is a real state
 * the sheet has to show without implying the work was lost.
 */
export interface DiffCommitResult {
  ok: boolean;
  /** Abbreviated hash of the commit that was written, when one was. */
  commit?: string;
  /** Absent when no push was asked for. */
  push?: { ok: boolean; reason?: string };
  reason?: string;
}

/**
 * What C15 asks Git to do. Paths are the rows ticked in C11's inventory, so
 * an empty list is a caller error rather than "commit everything".
 */
export interface DiffCommitRequest {
  root: string;
  message: string;
  paths: string[];
  push: boolean;
}

/**
 * Committing and pushing succeed independently, so they are reported
 * independently: a commit that lands and a push that cannot is a real state
 * the sheet has to show without implying the work was lost.
 */
export interface DiffCommitResult {
  ok: boolean;
  /** Abbreviated hash of the commit that was written, when one was. */
  commit?: string;
  /** Absent when no push was asked for. */
  push?: { ok: boolean; reason?: string };
  reason?: string;
}

/**
 * What C15 asks Git to do. Paths are the rows ticked in C11's inventory, so
 * an empty list is a caller error rather than "commit everything".
 */
export interface DiffCommitRequest {
  root: string;
  message: string;
  paths: string[];
  push: boolean;
}

/**
 * Committing and pushing succeed independently, so they are reported
 * independently: a commit that lands and a push that cannot is a real state
 * the sheet has to show without implying the work was lost.
 */
export interface DiffCommitResult {
  ok: boolean;
  /** Abbreviated hash of the commit that was written, when one was. */
  commit?: string;
  /** Absent when no push was asked for. */
  push?: { ok: boolean; reason?: string };
  reason?: string;
}

/**
 * What C15 asks Git to do. Paths are the rows ticked in C11's inventory, so
 * an empty list is a caller error rather than "commit everything".
 */
export interface DiffCommitRequest {
  root: string;
  message: string;
  paths: string[];
  push: boolean;
}

/**
 * Committing and pushing succeed independently, so they are reported
 * independently: a commit that lands and a push that cannot is a real state
 * the sheet has to show without implying the work was lost.
 */
export interface DiffCommitResult {
  ok: boolean;
  /** Abbreviated hash of the commit that was written, when one was. */
  commit?: string;
  /** Absent when no push was asked for. */
  push?: { ok: boolean; reason?: string };
  reason?: string;
}

/**
 * What C15 asks Git to do. Paths are the rows ticked in C11's inventory, so
 * an empty list is a caller error rather than "commit everything".
 */
export interface DiffCommitRequest {
  root: string;
  message: string;
  paths: string[];
  push: boolean;
}

/**
 * Committing and pushing succeed independently, so they are reported
 * independently: a commit that lands and a push that cannot is a real state
 * the sheet has to show without implying the work was lost.
 */
export interface DiffCommitResult {
  ok: boolean;
  /** Abbreviated hash of the commit that was written, when one was. */
  commit?: string;
  /** Absent when no push was asked for. */
  push?: { ok: boolean; reason?: string };
  reason?: string;
}

/**
 * What C16 can offer for the current branch, resolved before the sheet is
 * shown. `ok: false` always carries a `reason` the user can act on.
 */
export interface PullRequestContext {
  ok: boolean;
  reason: string | null;
  /** owner/name, as GitHub knows it. */
  repo: string | null;
  base: string | null;
  head: string | null;
  /** A pull request this branch already has, if any. */
  existing: {
    url: string;
    number: number;
    state: string;
    title: string;
  } | null;
  /** Commit subjects on the branch but not on base, newest first. */
  commits: string[];
  /**
   * The branch has commits GitHub has not seen. The sheet says so on its
   * button and pushes before creating, rather than refusing.
   */
  needsPush: boolean;
  /** Seeded from a lone commit's own words; empty when there are several. */
  title: string;
  body: string;
}

export interface PullRequestResult {
  ok: boolean;
  /** The new pull request, or the existing one that blocked it. */
  url?: string;
  reason?: string;
}

/**
 * A tool call held open waiting for a person — wireframe B5.
 *
 * The agent's turn is genuinely blocked while one of these is outstanding,
 * which is why every one of them is answered: by a person, by the timeout, or
 * by the session ending.
 */
/** One question on an AskUserQuestion card, exactly as the agent wrote it. */
export interface ApprovalQuestion {
  id?: string;
  isSecret?: boolean;
  question: string;
  /** The agent's own short label for the answer. May be empty. */
  header: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string }>;
}

/**
 * A tool whose approval card *is* its interaction surface: the answer wanted
 * is not "may this run" but "which option" or "is this plan right". The card
 * is drawn from the tool's own input -- see
 * `main/adapters/interactive-tools.ts` for why that input is the only place
 * it can come from, and how each kind's answer gets back to the agent.
 */
export type ApprovalCard =
  | { kind: 'questions'; questions: ApprovalQuestion[] }
  | { kind: 'plan'; plan: string; planFilePath?: string };

export interface PendingApproval {
  agentLabel?: string;
  allowedScopes?: ApprovalScope[];
  onceLabel?: string;
  /** False for an asynchronous question that does not block the agent. */
  blocksTurn?: boolean;
  /** The server's proposed changes, shown verbatim before consent (B5). */
  detail?: string;
  id: string;
  sessionId: string;
  /**
   * The subagent asking, when it is not the main conversation. Its answer
   * then moves that subagent's line rather than the session's own turn.
   */
  agentId?: string;
  tool: string;
  /** The command or path the call is about, as the rules would match it. */
  subject: string;
  /**
   * The agent's own one-line summary of the call, when it sent one. Only a
   * conversation session's control channel carries this; a hook does not.
   */
  description?: string;
  /**
   * Why the call escalated -- "Path is outside allowed working directories".
   * This is the sentence that was previously only ever reaching the reader as
   * the agent explaining afterwards that it had lacked permission, so it is
   * the part of the ask worth showing above everything but the subject.
   */
  reason?: string;
  /**
   * False when a stored rule written from this bar would reach wider than the
   * call it was written about, so "Always allow" is not offered. Absent means
   * the channel said nothing, which is the same as allowing it.
   */
  alwaysAllowable?: boolean;
  /**
   * Present when the call carries a card of its own -- a set of questions, or
   * a plan to approve. The bar then draws the card instead of its one-line
   * self, because allow/deny is not the question being asked.
   */
  card?: ApprovalCard;
}

/** How far an approval reaches, from B5's four buttons. */
export type ApprovalScope = 'once' | 'session' | 'always';

export interface ApprovalAnswer {
  answers?: Record<string, string[]>;
  /**
   * `answer` is a card's own outcome rather than a verdict on the call: the
   * user responded to what the tool asked, and `reason` carries their words.
   * It reaches the agent on the deny channel, because that is the only one
   * that carries a message back -- see `main/adapters/interactive-tools.ts`
   * -- but it is not a refusal and never writes a rule, so the vocabulary
   * keeps the two apart.
   */
  decision: 'allow' | 'deny' | 'answer';
  scope: ApprovalScope;
  reason?: string;
}

/** Which group E6 lists a shortcut under. */
export type KeybindingSection = 'Application' | 'Sessions' | 'Panes';

/** One remappable command and the chord currently bound to it. */
export interface Keybinding {
  id: string;
  label: string;
  section: KeybindingSection;
  accelerator: string;
  /** False once the user has changed it, so E6 can offer a revert. */
  isDefault: boolean;
  defaultAccelerator: string;
}

export type KeybindingResult =
  | { ok: true; bindings: Keybinding[] }
  | { ok: false; reason: string };

/** What a permission rule says to do (wireframe E2). */
export type PermissionDecision = 'allow' | 'deny' | 'ask';

/**
 * One rule, as E2 lists it and B5's "Always allow" writes it.
 *
 * `tool` is an exact tool name or `*`; `pattern` is matched against the field
 * a person would write a rule about (a Bash command, an edited path) with `*`
 * as the only wildcard; `scope` is `*` or a repository path, which also
 * covers the worktrees beneath it.
 */
export interface PermissionRule {
  id: string;
  tool: string;
  pattern: string;
  scope: string;
  decision: PermissionDecision;
}

export interface PtySize {
  cols: number;
  rows: number;
}

/** Where the session tabs live. The sidebar alone is the default. */
export type TabPlacement = 'side' | 'top' | 'both';

/**
 * User preferences. Everything here is a display choice — nothing about a
 * session's behaviour lives in settings, so a corrupt or missing file can
 * always fall back to DEFAULT_SETTINGS without losing work.
 */
/**
 * How many terminals the pane area shows at once — design section 07.
 *
 * Opt-in: every window starts at `single` and splitting is a per-window
 * choice. Tabs stay the session registry; a layout only decides how many of
 * them are visible together.
 */
export type PaneLayout = 'single' | 'columns' | 'rows' | 'grid';

/** Panes a layout draws. Four is the practical ceiling (design G3). */
export const PANE_COUNT: Record<PaneLayout, number> = {
  single: 1,
  columns: 2,
  rows: 2,
  grid: 4,
};

/**
 * Gutter positions, as the fraction of the axis given to the first pane.
 *
 * Stored per layout per axis, because a split you tuned for Columns should
 * not be disturbed by visiting Grid. `col` splits left/right, `row` splits
 * top/bottom, so Grid needs both and the others need one each.
 */
export interface PaneSplits {
  columns: number;
  rows: number;
  gridCol: number;
  gridRow: number;
}

export interface Settings {
  /** Persisted schema version for one-time preference-default migrations. */
  settingsVersion: number;
  tabPlacement: TabPlacement;
  /** Pane layout, remembered until changed (design G4). */
  paneLayout: PaneLayout;
  paneSplits: PaneSplits;
  /** Point sizes. The terminal is separate: it is read far more closely. */
  terminalFontSize: number;
  tabFontSize: number;
  listFontSize: number;
  uiFontSize: number;
  /** Sidebar width in px, dragged by the splitter. */
  sidebarWidth: number;
  /** Model and effort badges on tabs and rows. */
  showChips: boolean;
  /**
   * Explicit path to an agent's CLI, overriding auto-detection. Empty string
   * means "keep auto-detecting" -- this is what Settings clears a field back
   * to, not a sentinel some other part of the app has to know about.
   */
  agentBinaryPaths: Record<ManagedAgent, string>;
  /** Start supported agents in their own host so closing Sertum detaches. */
  agentBackground: Record<ManagedAgent, boolean>;

  // ------------------------------------------------- E3 · Terminal
  /** Empty means the stylesheet's own mono stack, not a hardcoded family. */
  terminalFontFamily: string;
  terminalLineHeight: number;
  terminalCursorStyle: TerminalCursorStyle;
  /**
   * Lines xterm keeps per session. The main memory cost in the app: this many
   * lines across eight sessions is the difference between tens and hundreds of
   * megabytes, which is why E3 states the cost next to the control.
   */
  terminalScrollback: number;
  terminalCopyOnSelect: boolean;
  /** WebGL falls back to canvas on its own; this only sets the preference. */
  terminalRenderer: TerminalRenderer;

  // ------------------------------------------------ E4 · Worktrees
  /** `fresh` branches from the remote default; `head` carries local work. */
  worktreeBase: WorktreeBase;
  /** Run in a new worktree before the agent starts. Empty means none. */
  worktreeBootstrap: string;

  // --------------------------------------------- E6 · Appearance
  /**
   * Answer tool calls in Sertum's own bar (wireframe B5) instead of letting
   * the agent ask in its terminal. This holds the agent's turn open while the
   * bar is up, which is the whole feature and also its only cost, so it is
   * switchable.
   */
  approvalsInApp: boolean;

  // -------------------------------------------- E5 · Notifications
  /**
   * Which transitions are worth interrupting for. The defaults are narrow on
   * purpose: notifications come from adapter events rather than screen
   * output, so they are exact, and an exact notifier earns the right to be
   * quiet about everything else.
   */
  notifyNeedsInput: boolean;
  notifyFailed: boolean;
  notifyFinished: boolean;
  /** Minutes a turn may run before it is mentioned. 0 never mentions it. */
  notifyLongTurnMinutes: number;
  /** With the window focused, the sidebar dot has already said it. */
  notifyOnlyWhenUnfocused: boolean;
  notifySound: boolean;
  notifyBadge: boolean;
  /** Minutes a snoozed session stays quiet. */
  notifySnoozeMinutes: number;

  // --------------------------------------------- E6 · Appearance
  theme: ThemePreference;
  accent: AccentColour;
  /** Denser sidebar rows: roughly 40% more sessions in the same height. */
  compactRows: boolean;
}

export type TerminalCursorStyle =
  | 'block'
  | 'block-blink'
  | 'bar'
  | 'bar-blink'
  | 'underline'
  | 'underline-blink';

export type TerminalRenderer = 'webgl' | 'canvas';

export type WorktreeBase = 'fresh' | 'head';

export type ThemePreference = 'system' | 'light' | 'dark';

export type AccentColour = 'blue' | 'violet' | 'green' | 'amber';

/** Offered by E3, with the per-session memory each choice implies. */
export const SCROLLBACK_CHOICES = [1000, 5000, 10_000, 50_000, 100_000];

export const DEFAULT_SETTINGS: Settings = {
  settingsVersion: 1,
  tabPlacement: 'side',
  paneLayout: 'single',
  paneSplits: { columns: 0.5, rows: 0.5, gridCol: 0.5, gridRow: 0.5 },
  terminalFontSize: 14,
  tabFontSize: 13,
  listFontSize: 13,
  uiFontSize: 13,
  sidebarWidth: 280,
  showChips: true,
  agentBinaryPaths: { claude: '', codex: '', grok: '' },
  agentBackground: { claude: false, codex: false, grok: false },
  terminalFontFamily: '',
  terminalLineHeight: 1.2,
  terminalCursorStyle: 'block-blink',
  terminalScrollback: 10_000,
  terminalCopyOnSelect: false,
  terminalRenderer: 'webgl',
  worktreeBase: 'fresh',
  worktreeBootstrap: '',
  approvalsInApp: true,
  notifyNeedsInput: true,
  notifyFailed: true,
  notifyFinished: true,
  notifyLongTurnMinutes: 0,
  notifyOnlyWhenUnfocused: true,
  notifySound: false,
  notifyBadge: true,
  notifySnoozeMinutes: 10,
  theme: 'system',
  accent: 'blue',
  compactRows: false,
};

/**
 * What the clipboard is offering a terminal or chat-composer paste.
 *
 * Files are handed over as paths rather than bytes. A PTY can paste those
 * paths directly; a structured host can turn an image path into its native
 * multimodal input without hauling base64 through the renderer.
 */
export type ClipboardPaste =
  | { kind: 'text'; text: string }
  | { kind: 'attachments'; attachments: ChatAttachment[] }
  | { kind: 'empty' };

/**
 * A file the reader deliberately added to a chat draft.
 *
 * Only this small descriptor crosses process boundaries, never the file's
 * bytes. `name`, `size` and `kind` are display metadata read from `path` by
 * the main process and re-checked by the daemon before a turn starts; the
 * renderer never gets to assert that an arbitrary file is an image.
 */
export interface ChatAttachment {
  path: string;
  name: string;
  size: number;
  kind: 'image' | 'file';
}

/** A message the daemon is holding until its session can take it. */
export interface QueuedChatMessage {
  id: number;
  text: string;
  attachments: ChatAttachment[];
}

/** What became of a submitted message. Refused means the writer keeps it. */
export type ChatSubmitResult =
  | { outcome: 'sent' }
  | { outcome: 'queued'; position: number }
  | { outcome: 'refused'; reason: string };

/** Where the effective MCP server declaration visible to this session came from. */
export interface McpConfigScope {
  kind: 'project' | 'user' | 'global' | 'managed' | 'plugin' | 'unknown';
  /** Short copy for the badge: Project, User (global), System, … */
  label: string;
  /** A safe path or explanation. Never includes configuration values or credentials. */
  detail?: string;
}

/** One agent-neutral view of an MCP server configured for a live session. */
export interface McpServerView {
  name: string;
  title: string | null;
  description: string | null;
  version: string | null;
  websiteUrl: string | null;
  status: string;
  error: string | null;
  authStatus: string;
  scope: McpConfigScope;
  /** stdio, HTTP, SSE, Claude connector, or the best safe description available. */
  transport: string | null;
  /** HTTP origin only. Commands, arguments, query strings and environment stay private. */
  endpoint: string | null;
  tools: string[];
  resourceCount: number;
  capabilities: string[];
  actions: {
    reconnect: boolean;
    authenticate: boolean;
    clearAuthentication: boolean;
  };
}

/** MCP inventory as seen by one running agent session, never by global guessing. */
export type McpServerList =
  | { ok: true; servers: McpServerView[] }
  | { ok: false; reason: string; servers: [] };

export type McpServerAction =
  | 'reconnect'
  | 'authenticate'
  | 'reauthenticate'
  | 'clear-authentication';

export interface McpServerActionResult {
  ok: boolean;
  message: string;
  /** OAuth URL returned by the agent. The renderer opens only http(s). */
  authorizationUrl?: string;
}

/** A message went into its session, whichever client wrote it. */
export interface ChatDeliveredEvent {
  id: string;
  message: QueuedChatMessage;
  stillQueued: number;
}

/** A session was forgotten, by whichever client asked. */
export interface SessionRemovedEvent {
  id: string;
}

/** A phone this daemon has paired with. */
export interface GatewayDevice {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number | null;
  connected: boolean;
}

export interface GatewayStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  /** This PC's local addresses, for typing into a phone by hand. */
  addresses: string[];
  /** Why it is on but not listening. */
  error: string | null;
  devices: GatewayDevice[];
}

/** One standing offer to pair. `payload` is the secret the QR code carries. */
export interface GatewayPairing {
  payload: string;
  expiresAt: number;
  hosts: string[];
  port: number;
}

/** The surface exposed to the renderer through the preload bridge. */
export interface FolderListing {
  path: string | null;
  parent: string | null;
  directories: Array<{ name: string; path: string }>;
}

export interface SessionCheckout {
  root: string;
  worktrees: Array<{ path: string; branch: string | null }>;
}

export type SessionIsolation =
  | { kind: 'existing'; path: string }
  | { kind: 'new'; branch: string };

export type AgentLoginResult =
  | { kind: 'host' }
  | { kind: 'browser'; url: string; code?: string };

export interface SertumApi {
  startAgentLogin(id: string): Promise<AgentLoginResult>;
  /** Another client ended a session this window may be showing. */
  onSessionRemoved(cb: (event: SessionRemovedEvent) => void): () => void;
  gatewayStatus(): Promise<GatewayStatus>;
  /** Turns phone access on or off. Off drops any phone connected; pairings stay. */
  setGatewayEnabled(enabled: boolean): Promise<GatewayStatus>;
  beginGatewayPairing(): Promise<GatewayPairing>;
  cancelGatewayPairing(): Promise<void>;
  revokeGatewayDevice(id: string): Promise<GatewayStatus>;
  onGatewayChanged(cb: (status: GatewayStatus) => void): () => void;
  /**
   * Starts a session. Leave `transport` unset unless a terminal is genuinely
   * what is wanted: the daemon owns the adapters, so it resolves the
   * transport from the agent's declared `structured-conversation` answer and
   * from `background`/`remoteControl`, both of which need an interactive
   * process. A named transport is honoured, and an impossible combination is
   * refused with a reason rather than half-applied.
   */
  createSession(spec: Partial<SessionSpec>): Promise<SessionSnapshot>;
  listSessions(): Promise<SessionSnapshot[]>;
  sessionDiagnostics(id: string): Promise<SessionDiagnostics>;
  killSession(id: string): Promise<void>;
  /** Interrupt the active turn through its adapter, not with PTY bytes. */
  interruptTurn(id: string): Promise<boolean>;
  /** Enable or release the adapter's structured tool-execution gate. */
  setToolGate(id: string, paused: boolean): Promise<boolean>;
  /**
   * Change how the agent decides permissions for the rest of the session.
   * Resolves the mode the agent says is now in effect, or the reason it
   * would not change -- never a silent no-op.
   */
  setPermissionMode(id: string, mode: PermissionMode): Promise<PermissionModeResult>;
  /** The models this session could switch to, from its agent's catalogue. */
  sessionModels(id: string): Promise<AgentModelList>;
  setSessionModel(id: string, model: string): Promise<ModelChangeResult>;
  sessionEfforts(id: string): Promise<AgentEffortList>;
  setSessionEffort(id: string, effort: string): Promise<EffortChangeResult>;
  /**
   * Rename a session. The label is Sertum's own, so this works for every
   * agent -- including a plain shell, which has no notion of a session name.
   * Resolves the stored label, which may differ from the request when an
   * empty name falls back to the folder.
   */
  renameSession(id: string, label: string): Promise<string | null>;
  /**
   * Every agent's answer to every capability, declared once by its adapter.
   * Fixed for the life of the app, so one read at startup is enough.
   */
  agentCapabilities(): Promise<Record<AgentKind, AgentCapabilities>>;
  /**
   * End a session and forget it. Resolves false if the process survived even
   * SIGKILL, in which case the session is kept rather than stranded.
   */
  removeSession(id: string): Promise<boolean>;
  /**
   * Put text on the system clipboard.
   *
   * Goes through the main process on purpose: navigator.clipboard needs a
   * secure context, which the dev server is and a packaged file:// build is
   * not, so the browser API would work in development and fail once shipped.
   */
  copyText(text: string): Promise<void>;
  /**
   * Copy or paste through the platform, so a text field behaves exactly as it
   * does everywhere else. The Edit menu routes here for every surface except
   * a terminal, whose selection and image-aware paste are its own.
   */
  copySelection(): Promise<void>;
  pasteSelection(): Promise<void>;
  /**
   * Read the system clipboard for a paste into a terminal or chat composer.
   *
   * Read here rather than in the renderer because bitmap bytes have to be
   * spilled to a file before either route can keep them as a durable draft.
   */
  readClipboard(): Promise<ClipboardPaste>;
  /** Pick one or more files to add to a chat draft. */
  pickChatAttachments(startIn?: string): Promise<ChatAttachment[]>;
  /** A bounded PNG thumbnail for an image attachment, or null for a file. */
  readChatAttachmentPreview(attachment: ChatAttachment): Promise<string | null>;
  /** Git worktrees for the repository containing `cwd` (wireframe C9). */
  listWorktrees(cwd: string): Promise<WorktreeInventory | null>;
  /**
   * Remove a worktree. `force` discards uncommitted work in it.
   *
   * Refused by the main process whenever a session is working in the folder,
   * and `force` does not override that -- see removeWorktree in main.
   */
  removeWorktree(
    root: string,
    worktreePath: string,
    force: boolean,
  ): Promise<WorktreeRemoveResult>;
  /**
   * Get a worktree for a branch, creating it or reusing a managed one.
   * Agent-neutral: a worktree is git's, so every agent takes the same path.
   */
  provisionWorktree(
    cwd: string,
    branch: string,
    copyIncludes: boolean,
  ): Promise<WorktreeProvisionResult>;
  /** Read changed paths directly from Git (wireframe C11). */
  readDiff(cwd: string): Promise<DiffInventory | null>;
  /** Load one selected path's unified diff without involving an agent. */
  readDiffFile(root: string, path: string): Promise<DiffFilePatch>;
  /** Permanently discard the currently reported worktree changes. */
  discardDiff(root: string): Promise<DiffDiscardResult>;
  /**
   * Commit the selected paths, optionally pushing (wireframe C15). Git is
   * asked directly; no agent is involved and no terminal is written to.
   */
  commitDiff(request: DiffCommitRequest): Promise<DiffCommitResult>;
  /**
   * Commit the selected paths, optionally pushing (wireframe C15). Git is
   * asked directly; no agent is involved and no terminal is written to.
   */
  commitDiff(request: DiffCommitRequest): Promise<DiffCommitResult>;
  /**
   * Commit the selected paths, optionally pushing (wireframe C15). Git is
   * asked directly; no agent is involved and no terminal is written to.
   */
  commitDiff(request: DiffCommitRequest): Promise<DiffCommitResult>;
  /**
   * Commit the selected paths, optionally pushing (wireframe C15). Git is
   * asked directly; no agent is involved and no terminal is written to.
   */
  commitDiff(request: DiffCommitRequest): Promise<DiffCommitResult>;
  /** What a pull request for the current branch would need (wireframe C16). */
  readPullRequest(root: string): Promise<PullRequestContext>;
  /** Open the pull request through the GitHub CLI. */
  createPullRequest(request: {
    root: string;
    title: string;
    body: string;
    draft: boolean;
  }): Promise<PullRequestResult>;
  /**
   * Commit the selected paths, optionally pushing (wireframe C15). Git is
   * asked directly; no agent is involved and no terminal is written to.
   */
  commitDiff(request: DiffCommitRequest): Promise<DiffCommitResult>;
  /** Show a folder in the OS file manager. */
  revealPath(target: string): Promise<void>;
  /** Open an http(s) URL in the browser. Any other scheme is refused. */
  openExternal(url: string): Promise<boolean>;
  /**
   * An image a message points at, as a `data:` URL, or null when it is not a
   * readable local image inside the session's own folder.
   *
   * Null is the ordinary answer rather than an error -- a remote address, a
   * path outside the folder, a missing file and a non-image all give it, and
   * the chat view keeps the link it already drew.
   */
  readLocalImage(cwd: string, src: string): Promise<string | null>;
  /** Answer a tool call B5 is holding open. */
  answerApproval(
    request: { id: string; sessionId: string; tool: string; subject: string },
    answer: ApprovalAnswer,
  ): Promise<void>;
  /**
   * Every call still holding a turn open. Asked once at startup, because a
   * recreated window has no copy of what was waiting and a conversation
   * session's ask has no timeout behind it to release the turn.
   */
  pendingApprovals(): Promise<PendingApproval[]>;
  /** A call is waiting on a person (wireframe B5). */
  onApprovalNeeded(fn: (request: PendingApproval) => void): () => void;
  /** That call no longer has a turn behind it; take the bar down. */
  onApprovalGone(fn: (id: string) => void): () => void;
  /** Remappable shortcuts, as E6 lists them. */
  getKeybindings(): Promise<Keybinding[]>;
  /** Record a chord. Refused, with a reason, when it collides. */
  setKeybinding(id: string, accelerator: string): Promise<KeybindingResult>;
  resetKeybindings(): Promise<Keybinding[]>;
  /** Permission rules, as E2 lists and edits them. */
  getPermissionRules(): Promise<PermissionRule[]>;
  addPermissionRule(rule: Omit<PermissionRule, 'id'>): Promise<PermissionRule[]>;
  removePermissionRule(id: string): Promise<PermissionRule[]>;
  /** Mute a session's notifications until it finishes (E5). */
  muteSession(id: string, muted: boolean): Promise<boolean>;
  /** Quiet one session for the configured snooze (C20 note 152). */
  snoozeSession(id: string): Promise<void>;
  /** A notification was clicked: bring this session forward (C20 note 150). */
  onSessionReveal(fn: (id: string) => void): () => void;
  /** Native folder picker. Resolves null if the user cancels. */
  pickDirectory(startIn?: string): Promise<string | null>;
  /** Native file picker, for browsing to an agent's CLI. Resolves null if the user cancels. */
  pickFile(startIn?: string): Promise<string | null>;
  /**
   * Runs auto-detection for one agent right now, ignoring any saved override
   * -- what Settings' "Detect" button and manual-path validation both call.
   */
  detectAgentBinary(agent: ManagedAgent): Promise<BinaryDetection>;
  /** Absolute path used when a session does not specify one. */
  defaultCwd(): Promise<string>;
  /** Validates a folder before we try to spawn an agent in it. */
  inspectDirectory(dir: string): Promise<DirectoryInfo>;
  /**
   * The session's conversation, read from the agent's own transcript on
   * disk. Works for owned and monitored sessions alike, because the
   * transcript is on disk whoever owns the process. Polled by the chat view;
   * an empty answer carries the reason.
   *
   * `known` is the `version` of the snapshot the caller already holds. When
   * it still matches, the answer is `{ unchanged: true }` and the megabytes
   * stay where they are.
   */
  readConversation(id: string, request?: ConversationReadRequest): Promise<ConversationRead>;
  readConversationPage(id: string, request: ConversationPageRequest): Promise<ConversationSnapshot>;
  readConversationItem(id: string, request: ConversationItemRequest): Promise<ConversationItemRead>;
  onConversationChanged(cb: (e: ConversationChangedEvent) => void): () => void;
  /**
   * Send a message into a `stream` session over the agent's structured chat
   * protocol. Resolves false when the session cannot take one — wrong
   * transport, or its process has exited.
   */
  submitChatMessage(
    id: string,
    text: string,
    attachments?: ChatAttachment[],
  ): Promise<ChatSubmitResult>;
  listMcpServers(id: string): Promise<McpServerList>;
  manageMcpServer(
    id: string,
    name: string,
    action: McpServerAction,
  ): Promise<McpServerActionResult>;
  /** False when the message is already going in, or gone. */
  removeQueuedMessage(id: string, messageId: number): Promise<boolean>;
  onChatDelivered(cb: (e: ChatDeliveredEvent) => void): () => void;
  /** Health of the plane 2 adapters. */
  adapterStatus(): Promise<AdapterStatus>;
  /** Stops and restarts the Codex app server; the retry after a fix outside Sertum. */
  restartCodexServer(): Promise<CodexRecovery>;
  /** Runs the `repair` the last status offered, then restarts the server. */
  repairCodexServer(): Promise<CodexRecovery>;
  /** Agent sessions running outside this app. */
  discoverSessions(): Promise<DiscoveredSession[]>;
  /** Open a terminal onto a daemon-hosted session. */
  attachSession(d: DiscoveredSession): Promise<SessionSnapshot>;
  /** Track a session we cannot render, as a live status row. */
  monitorSession(d: DiscoveredSession): Promise<SessionSnapshot>;
  /**
   * Past sessions this agent can resume in this folder, newest first. Reads
   * the agent's own record — Claude's transcript directory, Codex's
   * `thread/list` — never the process table, so a session whose process
   * exited long ago still appears. Empty for an agent that declined
   * `session-resume`.
   */
  listResumableSessions(agent: AgentKind, cwd: string): Promise<ResumableSession[]>;
  /**
   * Starts a brand-new structured-conversation session bound to a past
   * conversation's own id, continuing it rather than beginning blank.
   */
  resumeSession(r: ResumableSession, label?: string): Promise<SessionSnapshot>;
  /** Raise the OS window that owns a session we cannot render. */
  focusExternal(pid: number): Promise<FocusOutcome>;
  /** Opens Privacy & Security › Automation, where our grant lives. */
  openAutomationSettings(): Promise<void>;
  write(id: string, data: string): void;
  resize(id: string, size: PtySize): void;
  onData(cb: (e: PtyDataEvent) => void): () => void;
  onExit(cb: (e: PtyExitEvent) => void): () => void;
  /**
   * Ask the daemon to replay a session's recent output. The replay arrives
   * through `onPtyReplay`, ordered against the live `onData` stream: every
   * byte before it is inside it, every byte after follows it. Used for
   * sessions that predate this window — the daemon kept them alive.
   */
  replayPty(id: string): Promise<void>;
  onPtyReplay(cb: (e: PtyDataEvent) => void): () => void;
  /**
   * Stop sertumd and every session it owns — the deliberate end of
   * everything, distinct from closing the window, which ends nothing.
   */
  stopDaemon(): Promise<void>;
  onSessionUpdated(cb: (s: SessionSnapshot) => void): () => void;
  /** Persisted display preferences. */
  getSettings(): Promise<Settings>;
  /** Merges a patch and returns the settings as stored. */
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  platform: NodeJS.Platform;
}
