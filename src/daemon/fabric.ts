import { CodexChatHost } from '../main/adapters/codex-chat';
import { hasStructuredTransport, sessionCapability } from '../shared/session-capabilities';
import fs from 'node:fs';
import os from 'node:os';
import { localFolder } from './gateway-policy';
import { provisionWorktree, sessionCheckout } from '../main/worktrees';
import type { AgentLoginResult, SessionIsolation } from '../shared/types';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { agentSafeEnv, PtyManager } from '../main/pty-manager';
import {
  ClaudeChatHost,
  type ChatPermissionAsk,
} from '../main/adapters/claude-chat';
import { HookServer } from '../main/hook-server';
import { hydrateLoginEnv } from '../main/login-env';
import {
  buildClaudeSettings,
  mapClaudeHook,
  mapSubagentHook,
  runningSubagents,
  subagentOf,
  type StatusUpdate,
} from '../main/adapters/claude';
import {
  isUserThread,
  mapCodexStatus,
  threadSummary,
  type CodexThread,
  type CodexThreadStatus,
} from '../main/adapters/codex';
import {
  CodexAppServer,
  reapStrayAppServers,
  recordAppServer,
  resolveCodexBinary,
} from '../main/adapters/codex-app-server';
import { nvmFirewallRepair, runNvmRepair } from '../main/adapters/nvm-firewall';
import { discoverSessions } from '../main/adapters/discovery';
import { mapGrokEvent } from '../main/adapters/grok';
import {
  GrokEventLog,
  type GrokEventArrival,
} from '../main/adapters/grok-event-log';
import {
  readConfiguredModel,
  readSessionMeta,
} from '../main/adapters/session-meta';
import {
  noConversation,
  readConversation,
  readConversationItem,
  readConversationPage,
} from '../main/adapters/conversation';
import {
  findTranscriptForCwd,
  findTranscriptForSession,
  listResumableClaudeSessions,
} from '../main/adapters/transcript';
import {
  createAgentAdapters,
  type AgentAdapter,
  type AgentSessionRef,
} from '../main/adapters/agent-adapter';
import { approvalCardFor } from '../main/adapters/interactive-tools';
import { validateChatAttachments } from '../main/chat-attachments';
import { promptWithAttachments } from '../shared/chat-attachments';
import { readLocalImage } from '../main/local-image';
import { browseFolders } from '../main/workspace';
import { ChatQueue } from './chat-queue';
import { UploadSpool } from './upload-spool';
import { inspectProcessTree } from '../main/process-tree';
import {
  addRule,
  evaluate,
  getRules,
  removeRule,
  setRulesDir,
  subjectOf,
} from '../main/permission-rules';
import {
  DEFAULT_SETTINGS,
  type AgentKind,
  type AgentEffortList,
  type AgentModelList,
  type ApprovalAnswer,
  type BinaryDetection,
  type ChatAttachment,
  type ChatDeliveredEvent,
  type ChatSubmitResult,
  type CodexRecovery,
  type ConversationChangedEvent,
  type ConversationItemRead,
  type ConversationItemRequest,
  type ConversationPageRequest,
  type ConversationRead,
  type ConversationReadRequest,
  type ConversationSnapshot,
  type DiscoveredSession,
  type ManagedAgent,
  type EffortChangeResult,
  type ModelChangeResult,
  type McpServerAction,
  type PendingApproval,
  type PermissionMode,
  type PermissionModeResult,
  type PermissionRule,
  type PtySize,
  type ResumableSession,
  type SessionSnapshot,
  type SessionDiagnostics,
  type SessionSpec,
  type SessionStatus,
  type SessionTransport,
} from '../shared/types';

/** The gap that makes a PTY agent read Enter as a keypress, not part of a paste. */
const PTY_ENTER_DELAY_MS = 150;

/** How often live transcripts are checked for clients waiting on a change. */
const CONVERSATION_WATCH_MS = 500;

const MCP_SERVER_ACTIONS: ReadonlySet<McpServerAction> = new Set([
  'reconnect',
  'authenticate',
  'reauthenticate',
  'clear-authentication',
]);

/** What the session's activity line reads once a held call is answered. */
const ANSWERED_ACTIVITY: Record<
  ApprovalAnswer['decision'],
  (tool: string) => string
> = {
  allow: (tool) => `${tool}…`,
  deny: (tool) => `${tool} denied`,
  answer: (tool) => `${tool} answered`,
};

/**
 * The session fabric — everything Sertum knows about running agents, moved
 * out of the Electron main process so sessions are not children of a window.
 * This is the fabric owned by the independent broker process: the code here is the
 * fabric main.ts used to host, re-homed rather than redesigned, and the GUI
 * reaches it over the socket protocol instead of module scope.
 *
 * The fabric knows nothing about Electron, windows or notifications. Its
 * outputs are events (`session:updated`, `pty:data`, `approval:needed`, …)
 * and its inputs are requests dispatched by name — the same shapes the
 * renderer always consumed, which is what let the GUI become a proxy without
 * the renderer changing.
 */

/** The slice of Settings the fabric acts on, pushed by the GUI as it changes. */
export interface FabricSettings {
  approvalsInApp: boolean;
  agentBinaryPaths: Record<ManagedAgent, string>;
}

export interface Fabric {
  start(): Promise<void>;
  /** Kill every session and stop every adapter. The daemon's own quit. */
  shutdown(): Promise<void>;
  handle(method: string, params: unknown): unknown;
  onEvent(cb: (name: string, payload: unknown) => void): void;
}

export function createFabric(opts: { userDataDir: string }): Fabric {
  const { userDataDir } = opts;
  setRulesDir(userDataDir);
  const uploads = new UploadSpool(path.join(userDataDir, 'uploads'));
  void uploads.sweep();

  let settings: FabricSettings = {
    approvalsInApp: DEFAULT_SETTINGS.approvalsInApp,
    agentBinaryPaths: { ...DEFAULT_SETTINGS.agentBinaryPaths },
  };

  const listeners: Array<(name: string, payload: unknown) => void> = [];
  const emit = (name: string, payload: unknown) => {
    for (const cb of listeners) cb(name, payload);
  };

  const hooks = new HookServer();

  /**
   * "Allow this session" from B5. Deliberately not a rule: it is remembered
   * only while the daemon lives, and is dropped with the session, so an
   * approval given to one run cannot silently govern the next.
   */
  const sessionAllows = new Map<string, Set<string>>();

  /**
   * Sessions whose agent is asking on a card only its own TUI can draw, by the
   * tool that asked. PTY-backed sessions only: a structured one is asked in the
   * app, on its control channel.
   */
  const agentOwnedAsks = new Map<string, string>();

  /**
   * The stored answer for one tool call, or null when nothing has an opinion.
   *
   * Shared by both places a permission question can arrive: Claude's
   * `PermissionRequest` hook for a PTY-backed session, and a conversation
   * session's own `can_use_tool` control request. One function, so a rule
   * cannot mean two different things depending on which transport asked.
   */
  const decidePermission: NonNullable<HookServer['evaluatePermission']> = (
    sessionId,
    payload,
  ) => {
    const session = ptys.get(sessionId);
    if (!session) return null;
    const input =
      payload.tool_input && typeof payload.tool_input === 'object'
        ? (payload.tool_input as Record<string, unknown>)
        : {};
    const tool = String(payload.tool_name ?? '');
    const subject = subjectOf(tool, input);

    if (sessionAllows.get(sessionId)?.has(`${tool}\u0000${subject}`)) {
      return { decision: 'allow', reason: 'Allowed for this session in Sertum.' };
    }

    const result = evaluate(tool, input, session.cwd);
    if (result.decision === 'ask') {
      return { decision: 'ask', subject, ruled: result.rule !== null };
    }
    return {
      decision: result.decision,
      reason: `${result.decision === 'deny' ? 'Denied' : 'Allowed'} by a Sertum permission rule: ${result.rule?.pattern ?? '*'}`,
    };
  };

  hooks.evaluatePermission = decidePermission;
  hooks.onApprovalGone = (id) => emit('approval:gone', id);
  // Which tools carry their own card is adapter knowledge, so the hook server
  // is told rather than made to import it.
  hooks.ownsItsOwnDialog = (payload) =>
    Boolean(
      approvalCardFor(
        String(payload.tool_name ?? ''),
        (payload.tool_input as Record<string, unknown> | undefined) ?? {},
      ),
    );

  /**
   * Puts one call on B5's bar, whichever channel it arrived on.
   *
   * The status move is plane 2 speaking rather than a guess about pixels:
   * Claude said a decision is wanted, either by firing `PermissionRequest`
   * or by holding a `can_use_tool` control request open.
   */
  function raiseApproval(request: PendingApproval): void {
    if (request.agentId) {
      // Held on the subagent's own line; `PtyManager` still turns the dot
      // amber for it, without claiming the main turn is the one waiting.
      ptys.applySubagent(request.sessionId, { id: request.agentId }, {
        activity: activityFor(request),
        asking: true,
      });
    } else if (request.blocksTurn !== false) {
      ptys.applyUpdate(request.sessionId, {
        status: 'needs-input',
        activity: activityFor(request),
      });
    }
    emit('approval:needed', request);
  }

  /**
   * A call is answered, so whoever asked is moving again. When that was a
   * subagent, the main turn was never the one waiting -- it may well have
   * ended -- and putting the session back to `working` would queue the next
   * message typed into a conversation free to take it.
   */
  function markAnswered(
    sessionId: string,
    agentId: string | undefined,
    activity: string,
  ): void {
    if (agentId) {
      ptys.applySubagent(sessionId, { id: agentId }, { activity, asking: false });
    } else {
      ptys.applyUpdate(sessionId, { status: 'working', activity });
    }
  }

  /** What the sidebar says while this call waits. A card is not an approval. */
  function activityFor(request: PendingApproval): string {
    switch (request.card?.kind) {
      case 'questions':
        return 'waiting on your answer';
      case 'plan':
        return 'review the plan';
      default:
        return `approve ${request.tool}?`;
    }
  }

  /**
   * B5 is opt-outable, and the switch is the presence of the handler: with
   * no handler the hook server never holds a call at all.
   */
  function syncApprovalHandler(): void {
    hooks.onApprovalNeeded = settings.approvalsInApp ? raiseApproval : undefined;
  }

  const codex = new CodexAppServer(
    () => settings.agentBinaryPaths.codex || resolveCodexBinary(),
  );
  const grokEvents = new GrokEventLog();

  /** See the note on the original in main.ts history: one spawn in flight. */
  let mintedGrokSession: { sessionId: string; grokSessionId: string } | null =
    null;

  // Constructed here, ahead of `ptys` and its listeners below, so
  // `ClaudeAdapter` can be given the same instance rather than a second one —
  // its interrupt needs to ask this host whether a session has a live
  // control channel before falling back to the hook queue.
  const claudeChat = new ClaudeChatHost();
  const agentAdapters = createAgentAdapters({
    codex,
    claudeControl: hooks,
    claudeChat,
    // Both are read at call time rather than passed as values: `codexChat`
    // and `ptys` are both built below this line, and an adapter method only
    // ever runs from a request handler, long after either exists.
    codexChat: () => codexChat,
    ptyInput: { write: (id, data) => ptys.write(id, data) },
  });

  /** Codex sessions awaiting their thread, oldest first. */
  const awaitingThread: Array<{ id: string; cwd: string }> = [];

  const ptys = new PtyManager((id, spec) => {
    const adapter = agentAdapters.get(spec.agent);
    const remoteArgs =
      spec.remoteControl && adapter?.capabilities['remote-control'].ok
        ? adapter.remoteControlArgs(spec.label)
        : [];
    const args = [...spec.args, ...remoteArgs];

    if (spec.agent === 'claude' && hooks.port) {
      return {
        args: [
          ...args,
          '--settings',
          buildClaudeSettings(hooks.urlFor(id), hooks.approvalTimeoutMs),
        ],
        adapterBound: true,
      };
    }

    if (spec.agent === 'codex' && codex.connected) {
      awaitingThread.push({ id, cwd: spec.cwd });
      return {
        args: [...args, '--remote', codex.remoteUrl, '-C', spec.cwd],
        adapterBound: true,
      };
    }

    if (spec.agent === 'grok') {
      const grokSessionId = randomUUID();
      mintedGrokSession = { sessionId: id, grokSessionId };
      return {
        args: [...args, '--session-id', grokSessionId],
        adapterBound: true,
      };
    }

    return remoteArgs.length ? { args } : {};
  });

  syncApprovalHandler();

  // ------------------------------------------------------- stream sessions

  const codexChat = new CodexChatHost(codex);
  const structuredHostFor = (id: string) => codexChat.has(id) ? codexChat : claudeChat;
  codexChat.on('update', ({ id, status, activity }) => ptys.applyUpdate(id, { status, activity }));
  codexChat.on('exit', ({ id, exitCode }) => ptys.markExited(id, exitCode));
  // A mode asked for while a turn was busy applies here, once it goes idle --
  // the snapshot only ever reports the mode actually in effect.
  codexChat.on('mode-applied', ({ id, mode }: { id: string; mode: PermissionMode }) =>
    ptys.applyMeta(id, { permissionMode: mode }),
  );
  // Codex rerouted a turn to a different model of its own accord. Its own
  // account of what is running outranks what was asked for, exactly as
  // mode-applied does above.
  codexChat.on('model-applied', ({ id, model }: { id: string; model: string }) =>
    ptys.applyMeta(id, { model }),
  );
  codexChat.on('approval-gone', (id: string) => emit('approval:gone', id));
  codexChat.on('approval', (request: PendingApproval) => {
    if (!settings.approvalsInApp) {
      codexChat.answer(request.id, request.sessionId, { decision: 'deny', scope: 'once' });
      return;
    }
    raiseApproval(request);
  });
  claudeChat.on('update', ({ id, status, activity }) =>
    ptys.applyUpdate(id, { status, activity }),
  );
  claudeChat.on('init', ({ id, sessionId, model, permissionMode }) =>
    ptys.applyMeta(id, { externalId: sessionId, model, permissionMode }),
  );
  claudeChat.on('exit', ({ id, exitCode }) => ptys.markExited(id, exitCode));

  /**
   * Calls a conversation session is holding open, keyed by the approval id
   * the UI answers with. The turn behind each one is genuinely stopped, so
   * this map is what turns a button press back into a resumed turn.
   */
  const controlAsks = new Map<
    string,
    { requestId: string; request: PendingApproval }
  >();

  /**
   * Answers one held control ask and forgets it.
   *
   * Returns whether the id belonged to this channel at all -- not whether the
   * write landed. A process that died while the bar was up owns the id and
   * cannot be written to, and handing that id on to the hook server, which
   * has never heard of it, would only look like a second attempt.
   */
  function settleControlAsk(
    id: string,
    answer: { behavior: 'allow' } | { behavior: 'deny'; message: string },
  ): boolean {
    const ask = controlAsks.get(id);
    if (!ask) return false;
    controlAsks.delete(id);
    claudeChat.answerPermission(ask.request.sessionId, ask.requestId, answer);
    return true;
  }

  /**
   * A conversation session is asking. This is the same question B5 already
   * answers for a PTY-backed session, arriving on the transport that session
   * actually has -- so it goes through the same rules, the same
   * session-scoped allows and the same bar rather than a parallel path.
   *
   * Unlike the hook, nothing here expires. A held hook has curl's deadline
   * behind it and must be released before it; a control request has only the
   * turn, and an interactive Claude leaves its own dialog up indefinitely
   * too. Answering late is correct; timing out would resume a turn with a
   * decision nobody made.
   */
  claudeChat.on('permission', (ask: ChatPermissionAsk) => {
    const reply = (
      answer: { behavior: 'allow' } | { behavior: 'deny'; message: string },
    ) => claudeChat.answerPermission(ask.id, ask.requestId, answer);

    // A tool whose card *is* the interaction surface. The two Sertum knows
    // how to draw come through with their card; anything else has a shape
    // Sertum would be guessing at, so it is refused with a reason rather than
    // shown as an approve/deny it never asked for.
    const card = approvalCardFor(ask.toolName, ask.input);
    if (ask.requiresUserInteraction && !card) {
      reply({
        behavior: 'deny',
        message: `${ask.displayName} asks for a decision on its own card, which Sertum's conversation view cannot show. Run this session's agent in a terminal to answer it.`,
      });
      return;
    }

    // A card deliberately skips the rules and the session-scoped allows. A
    // rule is a policy about whether a call is safe to run; it has no opinion
    // on which option a person would pick or whether a plan is right, and a
    // stale `allow` silently approving every plan is exactly the kind of
    // answer-nobody-gave this whole surface exists to prevent.
    const decision = card
      ? null
      : decidePermission(ask.id, {
          tool_name: ask.toolName,
          tool_input: ask.input,
        });
    if (decision && decision.decision !== 'ask') {
      if (decision.decision === 'allow') {
        reply({ behavior: 'allow' });
        markAnswered(ask.id, ask.agentId, `${ask.toolName}…`);
      } else {
        reply({ behavior: 'deny', message: decision.reason });
        markAnswered(ask.id, ask.agentId, `${ask.toolName} denied`);
      }
      return;
    }

    // With in-app approval switched off there is nowhere else for a
    // conversation session to ask -- it has no terminal and no dialog of its
    // own -- so it is refused with a reason rather than left holding.
    if (!settings.approvalsInApp) {
      reply({
        behavior: 'deny',
        message:
          'Approvals in Sertum are switched off, and a conversation session has no other place to ask. Turn them on in Settings › Agents & permissions.',
      });
      return;
    }

    const id = `ask-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const request: PendingApproval = {
      id,
      sessionId: ask.id,
      ...(ask.agentId ? { agentId: ask.agentId } : {}),
      tool: ask.toolName,
      subject: decision?.subject ?? subjectOf(ask.toolName, ask.input),
      description: ask.description,
      reason: ask.reason,
      // A rule written from this bar would reach wider than the call it was
      // written about, so the button that writes one is not offered -- and a
      // card has nothing a rule could usefully say in the first place.
      alwaysAllowable: !ask.suppressAlwaysAllow && !card,
      ...(card ? { card } : {}),
    };
    controlAsks.set(id, { requestId: ask.requestId, request });
    raiseApproval(request);
  });

  /**
   * The CLI withdrew an ask: the turn was interrupted, or something else
   * answered it. Nothing is owed in reply -- only the bar has to come down,
   * or it would be asking about a turn that has gone.
   */
  claudeChat.on('permission-cancelled', ({ id, requestId }) => {
    for (const [askId, ask] of controlAsks) {
      if (ask.request.sessionId !== id || ask.requestId !== requestId) continue;
      controlAsks.delete(askId);
      emit('approval:gone', askId);
      if (ask.request.agentId) {
        ptys.applySubagent(id, { id: ask.request.agentId }, { asking: false });
      }
    }
  });

  async function createCodexConversationSession(
    spec: Partial<SessionSpec>,
    resumeThreadId?: string,
  ): Promise<SessionSnapshot> {
    const id = randomUUID();
    const started = resumeThreadId
      ? await codexChat.resume(id, resumeThreadId)
      : await codexChat.start(id, spec.cwd ?? process.cwd());
    threadToSession.set(started.threadId, id);
    ptys.registerStream({
      id, label: spec.label ?? 'Codex', agent: 'codex',
      cwd: started.cwd || spec.cwd || process.cwd(),
      command: resolvedCommand('codex') ?? 'codex', args: [],
      pid: codex.serverPid!, externalId: started.threadId,
      controls: {
        kill: () => { void codexChat.terminate(id); },
        terminate: () => codexChat.terminate(id),
      },
    });
    ptys.applyMeta(id, { model: started.model || undefined, transcriptPath: started.path || undefined, permissionMode: started.mode });
    ptys.applyUpdate(id, { status: 'idle', activity: 'ready' });
    return ptys.get(id)!;
  }

  function createConversationSession(
    spec: Partial<SessionSpec>,
    resumeId?: string,
  ): SessionSnapshot {
    const id = randomUUID();
    const externalId = resumeId ?? randomUUID();
    const cwd = spec.cwd ?? process.cwd();
    const command = resolvedCommand('claude', spec.command);
    if (!command) throw new Error('Claude Code binary not found');
    const args = [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
      // `--resume` reuses the id it is given rather than minting one --
      // verified to append to the exact same transcript file across a fresh
      // process, which is why a resumed session's id is never `--session-id`.
      ...(resumeId ? ['--resume', resumeId] : ['--session-id', externalId]),
      // Declares an approval surface. Without it a headless session cannot
      // ask at all: anything that would prompt is refused with "no approval
      // surface in this session; permission request denied automatically",
      // which reaches the reader only as the agent explaining afterwards
      // that it lacked permission. With it, the CLI holds the turn and sends
      // a `can_use_tool` control request down its own stream. `stdio` names
      // that channel rather than a real MCP tool.
      '--permission-prompt-tool',
      'stdio',
      ...(hooks.port
        ? [
            '--settings',
            buildClaudeSettings(hooks.urlFor(id), hooks.approvalTimeoutMs),
          ]
        : []),
    ];

    const pid = claudeChat.spawn(id, {
      command,
      args,
      cwd,
      resuming: Boolean(resumeId),
      env: { ...agentSafeEnv(), SERTUM_SESSION_ID: id },
    });
    if (pid === null) {
      throw new Error(`Could not start ${command} for a conversation session`);
    }

    ptys.registerStream({
      id,
      label: spec.label ?? 'conversation',
      agent: 'claude',
      cwd,
      command,
      args,
      pid,
      externalId,
      controls: {
        kill: () => claudeChat.kill(id),
        terminate: (graceMs) => claudeChat.terminate(id, graceMs),
      },
    });
    // registerStream's default ('working' / 'starting…') is right for a
    // session about to run an initial turn, but nothing here sends one:
    // `system/init` only arrives once a turn opens ("Init opens every turn" --
    // see ClaudeChatHost), which for a fresh or resumed conversation session
    // means the process sits waiting for the reader's first message. Left at
    // the default, the pane read as permanently working -- a stop button
    // where the composer's send button belongs, and a waiting bubble reading
    // "starting…" that no event was ever going to clear -- exactly the
    // crying-wolf failure the two planes exist to prevent, and indistinguishable
    // from a genuinely hung process. Settling to idle here matches what
    // `createCodexConversationSession` already does for the same reason.
    ptys.applyUpdate(id, { status: 'idle', activity: 'ready' });
    // Its own control channel answers permission questions, so the
    // `PermissionRequest` hook must not raise a second bar for the same call.
    hooks.setHostAnsweredPermissions(id, true);
    const model = readConfiguredModel('claude');
    if (model) ptys.applyMeta(id, { model });
    return ptys.get(id)!;
  }

  // --------------------------------------------------- background sessions

  async function createBackgroundSession(
    spec: Partial<SessionSpec>,
  ): Promise<SessionSnapshot> {
    const command = resolvedCommand('claude', spec.command);
    if (!command) throw new Error('Claude Code binary not found');
    const cwd = spec.cwd ?? process.cwd();
    const label = spec.label?.trim() || 'background session';

    const announced = await runClaude(command, ['--bg', '-n', label], cwd);
    const short = /backgrounded · ([0-9a-f]{4,})/.exec(announced)?.[1];
    if (!short) {
      throw new Error(
        `claude --bg did not announce a session id: ${announced.slice(0, 200)}`,
      );
    }

    let externalId: string | null = null;
    for (let attempt = 0; attempt < 5 && !externalId; attempt += 1) {
      try {
        const roster = JSON.parse(
          await runClaude(command, ['agents', '--json'], cwd),
        ) as Array<{ id?: string; sessionId?: string }>;
        externalId = roster.find((row) => row.id === short)?.sessionId ?? null;
      } catch {
        // Retry below.
      }
      if (!externalId) await new Promise((r) => setTimeout(r, 700));
    }

    return ptys.create(
      {
        label,
        agent: 'claude',
        cwd,
        command,
        args: ['attach', short],
        background: true,
      },
      { origin: 'attached', externalId: externalId ?? short },
    );
  }

  const hostLogins = new Set<ManagedAgent>();

  async function startAgentLogin(id: string, phone: boolean): Promise<AgentLoginResult> {
    const session = ptys.get(id);
    if (!session || session.origin === 'monitored' || session.agent === 'shell') {
      throw new Error('Sign-in requires an agent session started by Sertum.');
    }
    if (session.agent === 'codex') {
      const result = await codex.request('account/login/start', {
        type: phone ? 'chatgptDeviceCode' : 'chatgpt',
      }) as { authUrl?: string; verificationUrl?: string; userCode?: string };
      const url = phone ? result.verificationUrl : result.authUrl;
      if (!url || (phone && !result.userCode) || new URL(url).protocol !== 'https:') {
        throw new Error('Codex did not provide a sign-in link.');
      }
      return { kind: 'browser', url, code: phone ? result.userCode : undefined };
    }

    const agent = session.agent;
    const command = resolvedCommand(agent);
    if (!command) throw new Error('The agent CLI could not be found on the PC.');
    if (hostLogins.has(agent)) throw new Error('Sign-in is already running on the PC.');
    hostLogins.add(agent);
    const args = agent === 'claude' ? ['auth', 'login'] : ['login', '--oauth'];
    await new Promise<void>((resolve, reject) => {
      const child = execFile(command, args, {
        cwd: os.homedir(), env: agentSafeEnv(), timeout: 5 * 60_000, windowsHide: true,
      }, (error) => {
        hostLogins.delete(agent);
        if (error && !child.pid) reject(new Error('Could not launch the agent sign-in CLI.'));
      });
      child.once('spawn', resolve);
      child.stdin?.end();
    });
    return { kind: 'host' };
  }

  function runClaude(
    command: string,
    args: string[],
    cwd: string,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        command,
        args,
        { cwd, env: agentSafeEnv(), timeout: 30_000, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) reject(new Error(stderr.trim() || err.message));
          else resolve(stdout);
        },
      );
    });
  }

  // ------------------------------------------------------- adapter wiring

  grokEvents.on('events', (arrival: GrokEventArrival) => {
    const { sessionId, grokSessionId, events } = arrival;
    const folded: StatusUpdate = {};
    let model: string | undefined;
    for (const event of events) {
      const update = mapGrokEvent(event);
      if (update.status) folded.status = update.status;
      if (update.activity) folded.activity = update.activity;
      if (typeof event.model_id === 'string') model = event.model_id;
    }
    if (folded.status || folded.activity) ptys.applyUpdate(sessionId, folded);
    ptys.applyMeta(sessionId, { externalId: grokSessionId, model });
  });

  const threadToSession = new Map<string, string>();
  const activeCodexTurns = new Map<string, string>();

  codex.on('notification', ({ method, params }) => {
    if (method === 'thread/started') {
      const thread = (params.thread ?? {}) as CodexThread;
      if (!thread.id || !isUserThread(thread)) return;
      // Structured hosts bind the thread/start response by id. Only CLI
      // threads can satisfy the legacy TUI queue, even in the same folder.
      if (thread.source !== undefined && thread.source !== 'cli') return;
      const match = awaitingThread.findIndex((w) => w.cwd === thread.cwd);
      const waiting =
        match >= 0 ? awaitingThread.splice(match, 1)[0] : awaitingThread.shift();
      if (!waiting) return;
      threadToSession.set(thread.id, waiting.id);
      ptys.applyMeta(waiting.id, { externalId: thread.id });
      ptys.applyUpdate(waiting.id, mapCodexStatus(thread.status));
      return;
    }

    const threadId = typeof params.threadId === 'string' ? params.threadId : null;
    const sessionId = threadId ? threadToSession.get(threadId) : undefined;
    if (!sessionId) return;

    if (method === 'turn/started') {
      const turn = (params.turn ?? {}) as { id?: unknown };
      if (typeof turn.id === 'string') activeCodexTurns.set(sessionId, turn.id);
      return;
    }
    if (method === 'turn/completed') {
      activeCodexTurns.delete(sessionId);
      return;
    }
    if (method === 'thread/status/changed') {
      if (codexChat.has(sessionId)) return;
      const update = mapCodexStatus(params.status as CodexThreadStatus | undefined);
      if (update.status || update.activity) ptys.applyUpdate(sessionId, update);
      return;
    }
    if (method === 'thread/name/updated') {
      const name = threadSummary({ id: threadId!, name: params.threadName as string });
      if (name) ptys.applyUpdate(sessionId, { activity: name });
    }
  });

  codex.on('log', (line: string) => console.warn('[codex]', line));

  hooks.on('hook', ({ sessionId, event, payload }) => {
    // A subagent's hook describes that subagent and nothing else. Mapping it
    // like the main thread's is what had a background agent's `Bash…`,
    // arriving after the main `Stop`, put a finished conversation back to
    // `working` and queue every message typed into it.
    const subagent = subagentOf(payload);
    if (subagent) {
      ptys.applySubagent(sessionId, subagent, mapSubagentHook(event, payload));
      return;
    }
    if (event === 'Stop') {
      const running = runningSubagents(payload);
      if (running) ptys.reconcileSubagents(sessionId, running);
    }

    // A question the agent's own TUI is drawing gets no bar here (see
    // `ownsItsOwnDialog`), so the activity line is the only thing that can say
    // where it *can* be answered. Still plane 2 speaking: the agent fired the
    // event that says a dialog is up.
    //
    // Remembered rather than written once, because the idle nudge that follows
    // a permission dialog about a second later is mapped to "Claude needs your
    // permission" and would otherwise replace this with a sentence that names
    // no surface. Cleared the moment the call resolves.
    if (event === 'PermissionRequest' && hooks.ownsItsOwnDialog?.(payload)) {
      const session = ptys.get(sessionId);
      if (session && !hasStructuredTransport(session)) {
        agentOwnedAsks.set(sessionId, String(payload.tool_name ?? 'The agent'));
      }
    }
    if (event === 'PostToolUse' || event === 'Stop' || event === 'SessionEnd') {
      agentOwnedAsks.delete(sessionId);
    }

    const update = mapClaudeHook(event, payload);
    const asking = agentOwnedAsks.get(sessionId);
    if (asking) {
      update.status = 'needs-input';
      update.activity = `${asking} is asking — answer it in the Terminal view`;
    }
    if (update.status || update.activity) ptys.applyUpdate(sessionId, update);

    const transcript = payload.transcript_path;
    const effort = (payload.effort as { level?: string } | undefined)?.level;
    if (typeof transcript === 'string' || effort) {
      ptys.applyMeta(sessionId, {
        transcriptPath: typeof transcript === 'string' ? transcript : undefined,
        effort: effort ?? undefined,
      });
    }
  });

  ptys.on('data', (e) => emit('pty:data', e));
  ptys.on('exit', (e: { id: string; exitCode: number }) => {
    grokEvents.unbind(e.id);
    hooks.clearControl(e.id);
    activeCodexTurns.delete(e.id);
    for (const [threadId, sessionId] of threadToSession) {
      if (sessionId === e.id) threadToSession.delete(threadId);
    }
    sessionAllows.delete(e.id);
    agentOwnedAsks.delete(e.id);
    // A dead process is holding nothing, so every bar asking about it comes
    // down rather than waiting for an answer that can no longer land.
    for (const [askId, ask] of controlAsks) {
      if (ask.request.sessionId !== e.id) continue;
      controlAsks.delete(askId);
      emit('approval:gone', askId);
    }
    emit('pty:exit', e);
  });
  const chatQueue = new ChatQueue({
    session: (id) => ptys.get(id),
    deliver: deliverChatMessage,
    steer: steerChatMessage,
    publish: (id, queue, stalled) => ptys.setMessageQueue(id, queue, stalled),
    delivered: (id, message, stillQueued) =>
      emit('chat:delivered', { id, message, stillQueued } satisfies ChatDeliveredEvent),
  });
  ptys.on('session-updated', (s: SessionSnapshot) => {
    emit('session:updated', s);
    chatQueue.sessionChanged(s);
  });

  /**
   * Put one message into a session by whichever route its transport has. A
   * structured host takes text plus attachment descriptors. A PTY takes one
   * prompt with explicit file paths, then Enter as its own keystroke.
   *
   * Multi-line text travels as a bracketed paste, because that is what the
   * agent's composer is built to receive whole. Encoding the newlines as ESC CR
   * (the Shift+Enter chord) was tried first: written in one burst with a trailing
   * CR, Claude's TUI read the whole thing as a paste, swallowed the CR into it,
   * and left the message sitting unsent. The CR is therefore delayed a beat so it
   * arrives as a real Enter press, verified against a live Claude session. Codex
   * needs the same write boundary even for a single line: `text + CR` in one write
   * leaves the text in its composer without submitting it.
   */
  async function deliverChatMessage(
    session: SessionSnapshot,
    text: string,
    attachments: ChatAttachment[],
  ): Promise<string | null> {
    const { id } = session;
    if (hasStructuredTransport(session)) {
      if (session.origin !== 'owned') return 'This session cannot take messages here.';
      const taken = await structuredHostFor(id).send(id, text.trim(), attachments);
      return taken ? null : 'The session did not take the message. Finish or stop the current turn, then try again.';
    }
    const prompt = promptWithAttachments(text, attachments);
    const body = prompt.includes('\n') ? `\x1b[200~${prompt}\x1b[201~` : prompt;
    if (!ptys.write(id, body)) return 'The session’s terminal is gone.';
    await new Promise((resolve) => setTimeout(resolve, PTY_ENTER_DELAY_MS));
    return ptys.write(id, '\r') ? null : 'The session ended before Enter could be sent.';
  }

  /**
   * Put one message into the turn already running, through the agent's
   * declared `turn-steer`. False sends it to the queue for the next boundary,
   * so an agent that declines -- or a turn that ended first -- loses nothing.
   */
  async function steerChatMessage(
    session: SessionSnapshot,
    text: string,
    attachments: ChatAttachment[],
  ): Promise<boolean> {
    const adapter = agentAdapters.get(session.agent);
    if (session.origin !== 'owned' || !adapter?.capabilities['turn-steer'].ok) return false;
    return adapter.steerTurn(sessionRef(session.id, session), text.trim(), attachments);
  }

  // ------------------------------------------------------------- polling

  let metaTimer: NodeJS.Timeout | null = null;
  function startMetaPolling() {
    if (metaTimer) return;
    metaTimer = setInterval(() => {
      for (const s of ptys.list()) {
        if (s.pid === null) continue;
        const transcript = transcriptFor(s);
        if (!transcript) continue;
        const meta = readSessionMeta(s.agent, transcript);
        ptys.applyMeta(s.id, { ...meta, transcriptPath: transcript });
      }
    }, 4000);
  }

  let monitorTimer: NodeJS.Timeout | null = null;
  function startMonitorPolling() {
    if (monitorTimer) return;
    monitorTimer = setInterval(async () => {
      const watched = ptys
        .list()
        .filter(
          (s) =>
            (s.origin === 'monitored' || s.origin === 'attached') &&
            s.externalId,
        );
      if (watched.length === 0) return;
      const found = await discoverSessions(new Set(), resolvedCommand);
      ptys.syncMonitored(
        found.map((f: { sessionId: string; status: SessionStatus }) => ({
          externalId: f.sessionId,
          status: f.status,
        })),
      );
    }, 3000);
  }

  /**
   * Tell clients a transcript moved, so none of them has to keep asking. A stat
   * per live session per tick, and a frame only when one changed. Reads the path
   * the meta poll already found, because finding one can mean a folder scan; a
   * session that has none yet is covered by its pane's own slower poll.
   */
  let conversationTimer: NodeJS.Timeout | null = null;
  const transcriptMarks = new Map<string, string>();
  function startConversationWatch() {
    if (conversationTimer) return;
    let checking = false;
    conversationTimer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const live = ptys.list().filter((s) => s.pid !== null && s.transcriptPath);
        await Promise.all(live.map(async (s) => {
          const stat = await fs.promises.stat(s.transcriptPath as string).catch(() => null);
          if (!stat) return;
          const mark = `${stat.size}:${stat.mtimeMs}`;
          if (transcriptMarks.get(s.id) === mark) return;
          transcriptMarks.set(s.id, mark);
          emit('conversation:changed', { id: s.id } satisfies ConversationChangedEvent);
        }));
        const ids = new Set(live.map((s) => s.id));
        for (const id of transcriptMarks.keys()) {
          if (!ids.has(id)) transcriptMarks.delete(id);
        }
      } finally {
        checking = false;
      }
    }, CONVERSATION_WATCH_MS);
  }

  /** The transcript a session's conversation comes from, or why it has none. */
  function conversationSource(
    id: string,
  ): { agent: AgentKind; transcript: string } | ConversationSnapshot {
    const session = ptys.get(id);
    if (!session) return noConversation('Session not found.');
    const answer =
      agentAdapters.get(session.agent)?.capabilities['conversation-view'];
    if (answer && !answer.ok) return noConversation(answer.reason);
    const transcript = transcriptFor(session);
    if (!transcript) {
      return noConversation(
        'No transcript yet — the conversation appears once the agent records its first turn.',
      );
    }
    return { agent: session.agent, transcript };
  }

  function transcriptFor(s: SessionSnapshot): string | null {
    if (s.transcriptPath) return s.transcriptPath;

    if (s.origin === 'monitored') {
      const sessionId = discoveredSessionId(s.externalId);
      if (s.agent === 'claude' && !sessionId) return null;
      return findTranscriptForSession(s.agent, sessionId, s.cwd);
    }

    if (s.agent === 'shell') return null;

    if (
      (hasStructuredTransport(s) || s.origin === 'attached') &&
      discoveredSessionId(s.externalId)
    ) {
      return findTranscriptForSession(
        s.agent,
        discoveredSessionId(s.externalId),
        s.cwd,
      );
    }

    if (s.agent === 'claude') return null;
    return findTranscriptForCwd(s.agent, s.cwd, s.startedAt);
  }

  function discoveredSessionId(externalId: string | null): string | null {
    if (!externalId || externalId.startsWith('pid:')) return null;
    return externalId;
  }

  function resolvedCommand(
    agent: AgentKind | undefined,
    explicit?: string,
  ): string | undefined {
    if (explicit) return explicit;
    if (!agent) return undefined;
    if (agent !== 'shell') {
      const override = settings.agentBinaryPaths[agent];
      if (override) return override;
    }
    return agentAdapters.get(agent)?.resolveBinary();
  }

  function binaryFound(agent: ManagedAgent): boolean {
    const cmd = resolvedCommand(agent);
    if (!cmd) return false;
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  const appServerRecordFile = () =>
    path.join(userDataDir, 'codex-app-server.json');

  /**
   * Starts (or restarts) the Codex app server and records it for the reaper.
   * Shared by start-up and the UI's retry, so a server brought up by the
   * retry is reaped after a crash exactly like one started at launch.
   */
  async function bringUpCodex(restart: boolean): Promise<CodexRecovery> {
    const up = restart ? await codex.restart() : await codex.start();
    console.log(
      up
        ? `[sertumd] codex app server on ${codex.remoteUrl}`
        : `[sertumd] codex not available; codex sessions run unmonitored` +
            (codex.lastError ? `\n${codex.lastError}` : ''),
    );
    if (up && codex.serverPid !== null) {
      recordAppServer(appServerRecordFile(), {
        ownerPid: process.pid,
        serverPid: codex.serverPid,
        port: codex.port,
      });
    }
    return up ? { ok: true } : { ok: false, reason: codex.unavailableReason };
  }

  // ------------------------------------------------------------ requests

  /**
   * How a session asked for without naming a transport is carried.
   *
   * The decision belongs here because the answers do: this process owns the
   * adapters, so it always knows which agents have a structured conversation
   * protocol and cannot be asked before it does. The renderer used to decide,
   * reading the capability record it had fetched at start-up -- and a record
   * that had not arrived, or whose one fetch failed, answered this question
   * with a silent `'pty'`. What that produced was a Claude session with no
   * control channel: its model, thinking and permission chips all declined,
   * its questions were drawn only in a TUI, and nothing anywhere reported a
   * failure. A client that names a transport is still honoured, so a caller
   * that genuinely wants a terminal says so.
   */
  function resolveTransport(spec: Partial<SessionSpec>): SessionTransport {
    if (spec.transport) return spec.transport;
    // Both need the agent's *interactive* process, so neither can be a
    // stream: `--remote-control` starts an interactive session by definition,
    // and the background host is a daemon of the agent's own with an attach
    // client for a terminal.
    if (spec.background || spec.remoteControl) return 'pty';
    const agent = spec.agent ?? 'claude';
    return agentAdapters.get(agent)?.capabilities['structured-conversation'].ok
      ? 'stream'
      : 'pty';
  }

  function createSession(spec: Partial<SessionSpec>) {
    const transport = resolveTransport(spec);
    if (transport === 'stream') {
      const agent = spec.agent ?? 'claude';
      const answer =
        agentAdapters.get(agent)?.capabilities['structured-conversation'];
      if (!answer?.ok) {
        throw new Error(
          answer && !answer.ok
            ? answer.reason
            : `${agent} has no structured conversation protocol`,
        );
      }
      // Only reachable when a client asked for `stream` *and* one of these,
      // since `resolveTransport` never chooses it for them. Refused rather
      // than half-honoured: the stream hosts build their own arguments, so
      // publishing would be dropped and the background flag ignored while the
      // snapshot went on claiming both.
      if (spec.remoteControl) {
        throw new Error(
          'Remote Control publishes an interactive session, so it cannot run on a structured conversation transport.',
        );
      }
      if (spec.background) {
        throw new Error(
          'A background-hosted session is carried by the agent’s own daemon, not by a structured conversation transport.',
        );
      }
      return agent === 'codex' ? createCodexConversationSession(spec) : createConversationSession(spec);
    }
    if (spec.background) {
      const agent = spec.agent ?? 'claude';
      const answer = agentAdapters.get(agent)?.capabilities['background-host'];
      if (!answer?.ok) {
        throw new Error(
          answer && !answer.ok
            ? answer.reason
            : `${agent} cannot host a session in the background`,
        );
      }
      return createBackgroundSession(spec);
    }
    const snapshot = ptys.create({
      ...spec,
      transport,
      command: resolvedCommand(spec.agent, spec.command),
    });
    if (mintedGrokSession?.sessionId === snapshot.id) {
      grokEvents.bind(snapshot.id, mintedGrokSession.grokSessionId);
      mintedGrokSession = null;
    }
    const model = readConfiguredModel(snapshot.agent);
    if (model) ptys.applyMeta(snapshot.id, { model });
    return { ...snapshot, model: model ?? snapshot.model };
  }

  /**
   * The session and adapter a model control may act through, or the reason
   * it may not.
   *
   * Both handlers below need the identical five-line preamble, and a `reason`
   * shaped exactly like the refusal half of both their result types is what
   * lets each return it untouched -- so a declined capability reaches the
   * picker as its own sentence rather than as a second, differently worded
   * one written here.
   */
  /** `modelSwitchable`'s twin, for the setting that sits beside it. */
  function effortSwitchable(
    id: string,
  ): { adapter: AgentAdapter; ref: AgentSessionRef } | { ok: false; reason: string } {
    const session = ptys.get(id);
    if (!session) return { ok: false, reason: 'That session is gone.' };
    const adapter = agentAdapters.get(session.agent);
    if (!adapter) return { ok: false, reason: 'That agent is unknown.' };
    const answer = sessionCapability(session, adapter.capabilities, 'thinking-level');
    if (!answer.ok) return answer;
    return { adapter, ref: sessionRef(id, session) };
  }

  function modelSwitchable(
    id: string,
  ): { adapter: AgentAdapter; ref: AgentSessionRef } | { ok: false; reason: string } {
    const session = ptys.get(id);
    if (!session) return { ok: false, reason: 'That session is gone.' };
    const adapter = agentAdapters.get(session.agent);
    if (!adapter) return { ok: false, reason: 'That agent is unknown.' };
    const answer = sessionCapability(session, adapter.capabilities, 'model-select');
    if (!answer.ok) return answer;
    return { adapter, ref: sessionRef(id, session) };
  }

  function sessionRef(id: string, s: SessionSnapshot) {
    return {
      id,
      externalId: s.externalId,
      activeTurnId: activeCodexTurns.get(id) ?? null,
      cwd: s.cwd,
      // Plane 2's own word on whether a turn is running, which is the only
      // thing that makes a model switch worth qualifying. Never inferred
      // from whether output is moving.
      working: s.status === 'working',
      // Likewise the model: a thinking-level catalogue belongs to one, and
      // Grok's switch has to name it. Null until an adapter has said.
      model: s.model,
    };
  }

  const methods: Record<string, (params: never) => unknown> = {
    'settings/apply': (p: Partial<FabricSettings>) => {
      settings = {
        approvalsInApp: p.approvalsInApp ?? settings.approvalsInApp,
        agentBinaryPaths: p.agentBinaryPaths ?? settings.agentBinaryPaths,
      };
      syncApprovalHandler();
      return null;
    },

    'session/create': (spec: Partial<SessionSpec>) => createSession(spec),
    'session/create-isolated': async (spec: Partial<SessionSpec> & { isolation: SessionIsolation }) => {
      const cwd = localFolder(await fs.promises.realpath(localFolder(spec.cwd)));
      if (spec.isolation.kind === 'existing') {
        const checkout = await sessionCheckout(cwd);
        const selected = localFolder(spec.isolation.path);
        const entry = checkout?.worktrees.find((tree) => path.resolve(tree.path) === selected);
        if (!entry) throw new Error('Choose an existing worktree from this repository.');
        return createSession({ ...spec, cwd: localFolder(await fs.promises.realpath(entry.path)) });
      }
      const result = await provisionWorktree(cwd, spec.isolation.branch, { base: 'fresh', skipHooks: true });
      if (!result.ok || !result.path) throw new Error(result.reason ?? 'Could not create that worktree.');
      return createSession({ ...spec, cwd: result.path });
    },
    'session/checkout': async (cwd: string) =>
      sessionCheckout(localFolder(await fs.promises.realpath(localFolder(cwd)))),
    'folder/list': browseFolders,
    'agent/availability': () => ({
      claude: binaryFound('claude'),
      codex: binaryFound('codex'),
      grok: binaryFound('grok'),
    }),
    'agent/login': (p: { id: string; phone?: boolean }) => startAgentLogin(p.id, p.phone === true),
    'session/list': () => ptys.list(),
    'session/diagnostics': async (id: string): Promise<SessionDiagnostics> => {
      const session = ptys.get(id);
      if (!session) throw new Error('That session is gone.');
      return {
        sessionId: id,
        capturedAt: Date.now(),
        processes: await inspectProcessTree(session.pid),
        subSessions: session.agent === 'codex' ? codexChat.subSessions(id) : [],
        recentActivity: ptys.recentActivity(id),
      };
    },
    'session/kill': (id: string) => ptys.kill(id),
    'session/remove': async (id: string) => {
      const removed = await ptys.remove(id);
      if (removed) {
        chatQueue.forget(id);
        // Another client may be showing this row, and nothing else tells it to go.
        emit('session:removed', { id });
      }
      return removed;
    },
    'session/rename': (p: { id: string; label: string }) => {
      const stored = ptys.rename(p.id, p.label);
      if (stored === null) return null;
      const session = ptys.get(p.id);
      const adapter = session && agentAdapters.get(session.agent);
      if (session && adapter?.capabilities['rename-remote'].ok) {
        void adapter.renameRemote(sessionRef(p.id, session), stored);
      }
      return stored;
    },
    'session/interrupt-turn': async (id: string) => {
      const session = ptys.get(id);
      const adapter = session && agentAdapters.get(session.agent);
      if (!session || !adapter?.capabilities['turn-interrupt'].ok) return false;
      // Set before asking, not after: a structured Claude session's own
      // control channel can answer and end the turn within the same tick as
      // this await resolves, and its `result` update is the authoritative
      // one. Setting the optimistic label first means that real event -- if
      // it lands during the await -- naturally supersedes it instead of
      // being clobbered by it.
      ptys.applyUpdate(id, { activity: 'interrupting…' });
      const accepted = await adapter.interruptTurn(sessionRef(id, session));
      if (!accepted) {
        ptys.applyUpdate(id, { activity: 'could not interrupt — no active turn' });
      }
      return accepted;
    },
    'session/tool-gate': async (p: { id: string; paused: boolean }) => {
      const session = ptys.get(p.id);
      const adapter = session && agentAdapters.get(session.agent);
      if (!session || !adapter?.capabilities['tool-gate'].ok) return false;
      const accepted = await adapter.setToolGate(
        sessionRef(p.id, session),
        p.paused,
      );
      return accepted && ptys.setToolsPaused(p.id, p.paused);
    },

    'pty/input': (p: { id: string; data: string }) => ptys.write(p.id, p.data),
    'pty/resize': (p: { id: string } & PtySize) =>
      ptys.resize(p.id, { cols: p.cols, rows: p.rows }),
    'pty/replay': (id: string) => {
      // Emitted as an event rather than returned, so it is ordered against
      // the live pty:data stream on the same socket: everything before this
      // frame is inside it, everything after follows it.
      emit('pty:replay', { id, data: ptys.replay(id) });
      return null;
    },

    /** A typed message, from any client, for any transport. */
    'chat/submit': (
      p: { id: string; text: string; attachments?: ChatAttachment[] },
    ): Promise<ChatSubmitResult> =>
      chatQueue.submit(
        p.id,
        p.text.replace(/\s+$/, ''),
        validateChatAttachments(Array.isArray(p.attachments) ? p.attachments : []),
      ),
    'mcp/list': (id: string) => {
      const session = ptys.get(id);
      if (!session || session.exitCode !== null || session.origin === 'monitored') {
        return { ok: false, reason: 'This session is not running here.', servers: [] };
      }
      const available = sessionCapability(
        session,
        agentAdapters.get(session.agent)?.capabilities,
        'mcp-management',
      );
      if (!available.ok) return { ok: false, reason: available.reason, servers: [] };
      if (session.agent === 'claude') return claudeChat.listMcpServers(id);
      if (session.agent === 'codex') return codexChat.listMcpServers(id);
      return { ok: false, reason: `${session.agent} does not expose structured MCP management.`, servers: [] };
    },
    'mcp/action': (p: { id: string; name: string; action: McpServerAction }) => {
      if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || !p.name.trim()) {
        return { ok: false, message: 'That MCP server action is not shaped correctly.' };
      }
      if (!MCP_SERVER_ACTIONS.has(p.action)) {
        return { ok: false, message: 'That MCP server action is not available.' };
      }
      const session = ptys.get(p.id);
      if (!session || session.exitCode !== null || session.origin === 'monitored') {
        return { ok: false, message: 'This session is not running here.' };
      }
      const available = sessionCapability(
        session,
        agentAdapters.get(session.agent)?.capabilities,
        'mcp-management',
      );
      if (!available.ok) return { ok: false, message: available.reason };
      if (session.agent === 'claude') return claudeChat.manageMcpServer(p.id, p.name, p.action);
      if (session.agent === 'codex') return codexChat.manageMcpServer(p.id, p.name, p.action);
      return { ok: false, message: `${session.agent} does not expose structured MCP management.` };
    },
    'chat/queue-remove': (p: { id: string; messageId: number }) =>
      chatQueue.remove(p.id, p.messageId),
    'upload/begin': (p: { name: string; size: number }) => uploads.begin(p),
    'upload/chunk': (p: { uploadId: string; offset: number; data: string }) => uploads.chunk(p),
    'upload/finish': (p: { uploadId: string }) => uploads.finish(p),
    'upload/abort': (p: { uploadId: string }) => uploads.abort(p),
    /**
     * An image a message names. Only a folder some session really has can be
     * read from, so no client can point this anywhere else on the disk.
     */
    'image/read-local': (p: { cwd: string; src: string }) =>
      ptys.list().some((s) => s.cwd === p.cwd) ? readLocalImage(p.cwd, p.src) : null,
    /**
     * A chat pane's poll. It names what the pane holds and is told only what
     * moved -- see `ConversationRead` for what re-sending it every second cost.
     */
    'conversation/read': async (
      p: { id: string } & ConversationReadRequest,
    ): Promise<ConversationRead> => {
      const source = conversationSource(p.id);
      return 'reason' in source
        ? source
        : readConversation(source.agent, source.transcript, p);
    },
    /** A page of history, for a pane scrolling beyond the window it holds. */
    'conversation/page': async (
      p: { id: string } & ConversationPageRequest,
    ): Promise<ConversationSnapshot> => {
      const source = conversationSource(p.id);
      return 'reason' in source
        ? source
        : readConversationPage(source.agent, source.transcript, p);
    },
    /** One item with its text whole, for a reader who asked for the rest. */
    'conversation/item': async (
      p: { id: string } & ConversationItemRequest,
    ): Promise<ConversationItemRead> => {
      const source = conversationSource(p.id);
      return 'reason' in source
        ? { reason: source.reason ?? 'There is no transcript.' }
        : readConversationItem(source.agent, source.transcript, p);
    },

    'discovery/list': () => discoverSessions(ptys.ownedPids(), resolvedCommand),
    'discovery/attach': (d: DiscoveredSession) =>
      ptys.create(
        {
          label: d.name,
          agent: d.agent,
          cwd: d.cwd || process.cwd(),
          command: resolvedCommand('claude'),
          args: ['attach', d.sessionId],
          background: true,
        },
        { origin: 'attached', externalId: d.sessionId },
      ),
    'discovery/monitor': (d: DiscoveredSession) =>
      ptys.registerMonitored({
        label: d.name,
        agent: d.agent,
        cwd: d.cwd,
        externalId: d.sessionId,
        pid: d.pid,
        status: d.status,
      }),

    /**
     * Past sessions this agent can resume in this folder — read from the
     * agent's own record, never the process table, so one whose process
     * exited long ago still appears. A session already live here is filtered
     * out: resuming it a second time would race the one already running for
     * the same id, which Codex's own "already has an active writer" refusal
     * confirms is not a state worth offering.
     */
    'session/resumable': async (p: { agent: AgentKind; cwd: string }): Promise<ResumableSession[]> => {
      const answer = agentAdapters.get(p.agent)?.capabilities['session-resume'];
      if (!answer?.ok) return [];
      const found =
        p.agent === 'codex' ? await codexChat.listResumable(p.cwd)
        : p.agent === 'claude' ? listResumableClaudeSessions(p.cwd)
        : [];
      const live = new Set(
        ptys.list()
          .filter((s) => s.origin === 'owned' && s.exitCode === null && s.externalId)
          .map((s) => s.externalId as string),
      );
      return found.filter((r) => !live.has(r.externalId));
    },
    /**
     * Starts a brand-new structured-conversation session bound to a past
     * conversation's own id. `spec.cwd` is deliberately the resumable
     * session's own folder, never asked for again here -- the picker already
     * showed it.
     */
    'session/resume': (p: { r: ResumableSession; label?: string }): Promise<SessionSnapshot> | SessionSnapshot => {
      const answer = agentAdapters.get(p.r.agent)?.capabilities['session-resume'];
      if (!answer?.ok) {
        throw new Error(answer && !answer.ok ? answer.reason : `${p.r.agent} cannot resume a past session`);
      }
      const spec: Partial<SessionSpec> = { label: p.label, cwd: p.r.cwd };
      return p.r.agent === 'codex'
        ? createCodexConversationSession(spec, p.r.externalId)
        : createConversationSession(spec, p.r.externalId);
    },

    'agent/capabilities': () =>
      Object.fromEntries(
        [...agentAdapters].map(([agent, adapter]) => [
          agent,
          adapter.capabilities,
        ]),
      ),
    'agent/detect': (agent: ManagedAgent): BinaryDetection => {
      const candidate = agentAdapters.get(agent)?.resolveBinary();
      if (!candidate) return { path: null };
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return { path: candidate };
      } catch {
        return { path: null };
      }
    },
    'adapters/status': () => ({
      claude: {
        connected: hooks.port > 0,
        port: hooks.port,
        events: hooks.eventCount,
        binaryFound: binaryFound('claude'),
      },
      codex: {
        connected: codex.connected,
        url: codex.connected ? codex.remoteUrl : '',
        events: codex.eventCount,
        binaryFound: binaryFound('codex'),
        error: codex.lastError,
        repair: nvmFirewallRepair(codex.lastError),
      },
      grok: {
        watching: grokEvents.watching,
        events: grokEvents.eventCount,
        binaryFound: binaryFound('grok'),
      },
    }),

    'codex/restart': () => bringUpCodex(true),
    /**
     * Runs the repair the status readout offered, then restarts. The repair
     * is re-derived from the server's current error rather than taken from
     * the request, so a client can only ever trigger the fix for the refusal
     * that is actually standing -- never name a module or command of its own.
     */
    'codex/repair': async (): Promise<CodexRecovery> => {
      const error = codex.lastError;
      const repair = nvmFirewallRepair(error);
      if (!error || !repair) {
        return codex.connected
          ? { ok: true }
          : { ok: false, reason: 'There is no known repair for this failure.' };
      }
      console.log(`[sertumd] running ${repair.commands.join(' && ')}`);
      const fixed = await runNvmRepair(repair, error);
      if (!fixed.ok) return fixed;
      return bringUpCodex(true);
    },

    'rules/get': () => getRules(),
    'rules/add': (rule: Omit<PermissionRule, 'id'>) => addRule(rule),
    'rules/remove': (id: string) => removeRule(id),

    /**
     * Every call still holding a turn open.
     *
     * A window that reloads, or is closed to the tray and reopened, has no
     * copy of what is waiting -- and a conversation session's ask has no
     * timeout behind it, so a bar lost with the window would strand the turn
     * for good. The daemon is the one that knows, so it is asked on connect.
     * A session is only ever on one of the two channels, so each session's
     * own calls keep the order they arrived in.
     */
    'approval/pending': () => [
      ...codexChat.pending(),
      ...hooks.pending(),
      ...[...controlAsks.values()].map((a) => a.request),
    ],

    /**
     * Change how the agent decides permissions for the rest of the session.
     *
     * Only a conversation session has a channel to say it on; a PTY-backed
     * one carries whatever mode it was started with, and is told so rather
     * than left to wonder why nothing happened. The mode recorded is the one
     * the agent echoed back, never the one that was asked for.
     */
    'session/permission-mode': async (p: {
      id: string;
      mode: PermissionMode;
    }): Promise<PermissionModeResult> => {
      const session = ptys.get(p.id);
      if (!session) return { ok: false, reason: 'That session is gone.' };
      const answer = sessionCapability(session, agentAdapters.get(session.agent)?.capabilities, 'permission-mode');
      if (!answer.ok) return answer;
      if (!answer.modes?.includes(p.mode)) return { ok: false, reason: 'This agent does not support that mode.' };
      const result = await structuredHostFor(p.id).setPermissionMode(p.id, p.mode);
      // The host returns only after Codex reports the effective combination.
      if (result.ok) ptys.applyMeta(p.id, { permissionMode: result.mode });
      return result;
    },

    /**
     * The models this session could switch to, from the agent's own
     * catalogue.
     *
     * Asked per session rather than per agent because that is where the
     * answer actually lives: Claude's catalogue is the account's, read off
     * the session's own control channel, and a session that has exited or
     * that Sertum does not own has no channel to read it from. The capability
     * answer is checked here for the same reason every other control does --
     * so a decline arrives as its reason rather than as an empty list.
     */
    'session/models': async (id: string): Promise<AgentModelList> => {
      const ready = modelSwitchable(id);
      if ('reason' in ready) return ready;
      const listed = await ready.adapter.listModels(ready.ref);
      // An agent that named what it is on while listing has just told us
      // something the transcript poll could not: opening the picker is the
      // first moment a session with no turns behind it can say. Recorded the
      // same way an adapter event would be, so the chip and the tick agree.
      if (listed.ok && listed.current) ptys.applyMeta(id, { model: listed.current });
      return listed;
    },

    /**
     * Switch this session to one of them.
     *
     * The model recorded is the one the adapter reports back -- Claude
     * resolves an alias to a concrete id before answering, so what lands in
     * the snapshot is the same name the next turn will report and the chip
     * does not change again underneath the reader.
     *
     * It is recorded even when a turn is running, because
     * `SessionSnapshot.model` has always meant "the model this session runs"
     * -- it is seeded from the agent's configuration before any turn has
     * happened -- and from here on that is the new one. The turn already in
     * flight keeps the old model, which is what `appliesToNextTurn` carries
     * up to the composer to say.
     */
    'session/model': async (p: { id: string; model: string }): Promise<ModelChangeResult> => {
      const ready = modelSwitchable(p.id);
      if ('reason' in ready) return ready;
      // Never a name the renderer invented: it has to be one this session's
      // own agent just listed, so a stale picker cannot ask for a model the
      // account no longer has.
      const listed = await ready.adapter.listModels(ready.ref);
      if (!listed.ok) return listed;
      if (!listed.models.some((m) => m.id === p.model)) {
        return { ok: false, reason: 'That model is not one this session offers.' };
      }
      const result = await ready.adapter.setModel(ready.ref, p.model);
      if (!result.ok) return result;
      // The row that was just validated is the only place the agent's own
      // name for this model exists -- what `setModel` reports back is the
      // slug a turn will report, which is not what the picker said. Carrying
      // the label lets the chip and the confirmation under the composer use
      // the same words the reader clicked.
      const label = listed.models.find((m) => m.id === p.model)?.label ?? null;
      ptys.applyMeta(p.id, { model: result.model, modelLabel: label });
      return { ...result, label };
    },

    'session/efforts': async (id: string): Promise<AgentEffortList> => {
      const ready = effortSwitchable(id);
      if ('reason' in ready) return ready;
      const listed = await ready.adapter.listEfforts(ready.ref);
      if (listed.ok && listed.current) ptys.applyMeta(id, { effort: listed.current });
      return listed;
    },

    /**
     * Switch how hard this session thinks.
     *
     * `session/model`'s twin, including the validation: the level has to be
     * one this session's own agent just listed, so a stale picker cannot ask
     * for a level a different model offered. What lands in the snapshot is
     * the level the adapter reports back rather than the one requested,
     * because Claude answers a level its model cannot run with a success it
     * then ignores -- the adapter reads it back, and this records what it
     * read.
     */
    'session/effort': async (p: { id: string; effort: string }): Promise<EffortChangeResult> => {
      const ready = effortSwitchable(p.id);
      if ('reason' in ready) return ready;
      const listed = await ready.adapter.listEfforts(ready.ref);
      if (!listed.ok) return listed;
      const row = listed.efforts.find((e) => e.id === p.effort);
      if (!row) {
        return { ok: false, reason: 'That thinking level is not one this session offers.' };
      }
      const result = await ready.adapter.setEffort(ready.ref, p.effort);
      if (!result.ok) return result;
      // The agent's own name for the level it landed on, which is the row's
      // only when it landed on the one that was asked for.
      const label = result.effort === row.id ? row.label : null;
      ptys.applyMeta(p.id, { effort: result.effort });
      return { ...result, label };
    },

    'approval/answer': (p: {
      id: string;
      sessionId: string;
      tool: string;
      subject: string;
      answer: ApprovalAnswer;
    }) => {
      // Resolve identity from daemon-owned state, never from renderer-supplied tool/path.
      const codexAsk = codexChat.pending().find(a => a.id === p.id);
      if (codexAsk) {
        if (!codexChat.answer(p.id, p.sessionId, p.answer)) throw new Error('That Codex request cannot be answered anymore.');
        // Every other client is still showing this call.
        emit('approval:gone', p.id);
        return null;
      }
      const pending = controlAsks.get(p.id)?.request ?? hooks.pending().find(a => a.id === p.id);
      if (!pending || pending.sessionId !== p.sessionId) return null;
      p = { ...p, tool: pending.tool, subject: pending.subject };
      if (p.answer.decision === 'allow' && p.answer.scope === 'session') {
        const set = sessionAllows.get(p.sessionId) ?? new Set<string>();
        set.add(`${p.tool}0000${p.subject}`);
        sessionAllows.set(p.sessionId, set);
      }
      if (p.answer.decision === 'allow' && p.answer.scope === 'always') {
        const session = ptys.get(p.sessionId);
        addRule({
          tool: p.tool || '*',
          pattern: p.subject,
          scope: session?.cwd ?? '*',
          decision: 'allow',
        });
      }
      // The same button answers either channel. A conversation session's
      // call is held on its own control stream; a PTY-backed session's is
      // held as an open hook response, and the id says which.
      //
      // `answer` rides the deny channel because that is the only one that
      // carries a message, but it is a card's outcome rather than a refusal:
      // the words are the user's answer, and the activity line says so.
      const settled =
        p.answer.decision === 'allow'
          ? settleControlAsk(p.id, { behavior: 'allow' })
          : settleControlAsk(p.id, {
              behavior: 'deny',
              message:
                p.answer.reason?.trim() ||
                (p.answer.decision === 'answer'
                  ? 'The user dismissed the question without answering.'
                  : 'Denied in Sertum.'),
            });
      if (!settled) hooks.resolveApproval(p.id, p.answer);
      // Every other client is still showing this call.
      emit('approval:gone', p.id);
      markAnswered(
        p.sessionId,
        pending.agentId,
        ANSWERED_ACTIVITY[p.answer.decision](p.tool),
      );
      return null;
    },
  };

  return {
    async start() {
      try {
        const port = await hooks.start();
        console.log(`[sertumd] hook endpoint on 127.0.0.1:${port}`);
      } catch (err) {
        console.error('[sertumd] hook server failed to start:', err);
      }

      const hydrated = await hydrateLoginEnv();
      console.log(
        hydrated
          ? '[sertumd] environment taken from your login shell'
          : '[sertumd] using the inherited environment; login shell did not answer',
      );

      try {
        const reaped = await reapStrayAppServers(appServerRecordFile());
        if (reaped) {
          console.log(`[sertumd] reaped ${reaped} orphaned codex app server(s)`);
        }
        await bringUpCodex(false);
      } catch (err) {
        console.error('[sertumd] codex app server failed to start:', err);
      }

      startMonitorPolling();
      startMetaPolling();
      startConversationWatch();
    },

    async shutdown() {
      // Background sessions Sertum created live under Claude's own daemon,
      // so killing their attach PTYs is only a detach. A complete Sertum
      // shutdown explicitly stops those owned background agents as well.
      const backgroundStops = ptys.list()
        .filter((session) => session.background && session.agent === 'claude')
        .map(async (session) => {
          const backgroundId = session.args[1] ?? session.externalId;
          if (!backgroundId) return;
          try {
            await runClaude(
              session.command,
              ['stop', backgroundId],
              session.cwd,
            );
          } catch (err) {
            console.error(
              `[sertumd] could not stop background session ${backgroundId}:`,
              err,
            );
          }
        });
      await Promise.all(backgroundStops);
      if (metaTimer) clearInterval(metaTimer);
      if (conversationTimer) clearInterval(conversationTimer);
      if (monitorTimer) clearInterval(monitorTimer);
      ptys.disposeAll();
      claudeChat.disposeAll();
      void uploads.dispose();
      void hooks.stop();
      codex.stop();
      grokEvents.stopAll();
    },

    handle(method, params) {
      const fn = methods[method];
      if (!fn) throw new Error(`unknown method: ${method}`);
      return fn(params as never);
    },

    onEvent(cb) {
      listeners.push(cb);
    },
  };
}
