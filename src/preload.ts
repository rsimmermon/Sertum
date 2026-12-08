import { contextBridge, ipcRenderer } from 'electron';
import type {
  ConversationChangedEvent,
  ConversationItemRequest,
  GatewayStatus,
  SessionRemovedEvent,
  ConversationPageRequest,
  ConversationReadRequest,
  AgentEffortList,
  AgentModelList,
  EffortChangeResult,
  ModelChangeResult,
  AgentKind,
  ChatAttachment,
  ChatDeliveredEvent,
  ApprovalAnswer,
  DiffCommitRequest,
  PendingApproval,
  PermissionRule,
  ManagedAgent,
  MenuState,
  ResumableSession,
  SertumApi,
  PtyDataEvent,
  PtyExitEvent,
  PtySize,
  SessionSnapshot,
  SessionDiagnostics,
  SessionSpec,
  PermissionMode,
} from './shared/types';

/** Subscribe helper that returns an unsubscribe function. */
function on<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: Electron.IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: SertumApi = {
  createSession: (spec: Partial<SessionSpec>) =>
    ipcRenderer.invoke('session:create', spec),
  listSessions: () => ipcRenderer.invoke('session:list'),
  sessionDiagnostics: (id: string): Promise<SessionDiagnostics> =>
    ipcRenderer.invoke('session:diagnostics', id),
  copyText: (text: string) => ipcRenderer.invoke('clipboard:write', text),
  copySelection: () => ipcRenderer.invoke('clipboard:copy-selection'),
  pasteSelection: () => ipcRenderer.invoke('clipboard:paste-selection'),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  pickChatAttachments: (startIn?: string): Promise<ChatAttachment[]> =>
    ipcRenderer.invoke('chat:pick-attachments', startIn),
  readChatAttachmentPreview: (attachment: ChatAttachment) =>
    ipcRenderer.invoke('chat:attachment-preview', attachment),
  listWorktrees: (cwd: string) => ipcRenderer.invoke('worktree:list', cwd),
  removeWorktree: (root: string, path: string, force: boolean) =>
    ipcRenderer.invoke('worktree:remove', { root, path, force }),
  provisionWorktree: (cwd: string, branch: string, copyIncludes: boolean) =>
    ipcRenderer.invoke('worktree:provision', { cwd, branch, copyIncludes }),
  readDiff: (cwd: string) => ipcRenderer.invoke('diff:read', cwd),
  readDiffFile: (root: string, path: string) =>
    ipcRenderer.invoke('diff:file', { root, path }),
  discardDiff: (root: string) => ipcRenderer.invoke('diff:discard', root),
  commitDiff: (request: DiffCommitRequest) =>
    ipcRenderer.invoke('diff:commit', request),
  readPullRequest: (root: string) => ipcRenderer.invoke('pr:read', root),
  createPullRequest: (request: {
    root: string;
    title: string;
    body: string;
    draft: boolean;
  }) => ipcRenderer.invoke('pr:create', request),
  revealPath: (target: string) => ipcRenderer.invoke('shell:reveal', target),
  openExternal: (url: string) =>
    ipcRenderer.invoke('shell:open-external', url),
  readLocalImage: (cwd: string, src: string) =>
    ipcRenderer.invoke('image:read-local', { cwd, src }),
  answerApproval: (
    request: { id: string; sessionId: string; tool: string; subject: string },
    answer: ApprovalAnswer,
  ) => ipcRenderer.invoke('approval:answer', { ...request, answer }),
  pendingApprovals: (): Promise<PendingApproval[]> =>
    ipcRenderer.invoke('approval:pending'),
  onApprovalNeeded: (fn: (request: PendingApproval) => void) => {
    const handler = (_e: unknown, request: PendingApproval) => fn(request);
    ipcRenderer.on('approval:needed', handler);
    return () => ipcRenderer.removeListener('approval:needed', handler);
  },
  onApprovalGone: (fn: (id: string) => void) => {
    const handler = (_e: unknown, id: string) => fn(id);
    ipcRenderer.on('approval:gone', handler);
    return () => ipcRenderer.removeListener('approval:gone', handler);
  },
  getKeybindings: () => ipcRenderer.invoke('keys:get'),
  setKeybinding: (id: string, accelerator: string) =>
    ipcRenderer.invoke('keys:set', { id, accelerator }),
  resetKeybindings: () => ipcRenderer.invoke('keys:reset'),
  getPermissionRules: () => ipcRenderer.invoke('rules:get'),
  addPermissionRule: (rule: Omit<PermissionRule, 'id'>) =>
    ipcRenderer.invoke('rules:add', rule),
  removePermissionRule: (id: string) => ipcRenderer.invoke('rules:remove', id),
  muteSession: (id: string, muted: boolean) =>
    ipcRenderer.invoke('session:mute', { id, muted }),
  snoozeSession: (id: string) => ipcRenderer.invoke('session:snooze', id),
  onSessionReveal: (fn: (id: string) => void) => {
    const handler = (_e: unknown, id: string) => fn(id);
    ipcRenderer.on('session:reveal', handler);
    return () => ipcRenderer.removeListener('session:reveal', handler);
  },
  killSession: (id: string) => ipcRenderer.invoke('session:kill', id),
  interruptTurn: (id: string) =>
    ipcRenderer.invoke('session:interrupt-turn', id),
  setToolGate: (id: string, paused: boolean) =>
    ipcRenderer.invoke('session:tool-gate', { id, paused }),
  setPermissionMode: (id: string, mode: PermissionMode) =>
    ipcRenderer.invoke('session:permission-mode', { id, mode }),
  sessionModels: (id: string): Promise<AgentModelList> =>
    ipcRenderer.invoke('session:models', id),
  setSessionModel: (id: string, model: string): Promise<ModelChangeResult> =>
    ipcRenderer.invoke('session:model', { id, model }),
  sessionEfforts: (id: string): Promise<AgentEffortList> =>
    ipcRenderer.invoke('session:efforts', id),
  setSessionEffort: (id: string, effort: string): Promise<EffortChangeResult> =>
    ipcRenderer.invoke('session:effort', { id, effort }),
  renameSession: (id: string, label: string) =>
    ipcRenderer.invoke('session:rename', { id, label }),
  agentCapabilities: () => ipcRenderer.invoke('agent:capabilities'),
  removeSession: (id: string) => ipcRenderer.invoke('session:remove', id),
  pickDirectory: (startIn?: string) =>
    ipcRenderer.invoke('dialog:pick-directory', startIn),
  pickFile: (startIn?: string) => ipcRenderer.invoke('dialog:pick-file', startIn),
  detectAgentBinary: (agent: ManagedAgent) =>
    ipcRenderer.invoke('agent:detect', agent),
  defaultCwd: () => ipcRenderer.invoke('workspace:default-cwd'),
  inspectDirectory: (dir: string) =>
    ipcRenderer.invoke('workspace:inspect', dir),
  readConversation: (id: string, request?: ConversationReadRequest) =>
    ipcRenderer.invoke('conversation:read', id, request),
  readConversationPage: (id: string, request: ConversationPageRequest) =>
    ipcRenderer.invoke('conversation:page', id, request),
  readConversationItem: (id: string, request: ConversationItemRequest) =>
    ipcRenderer.invoke('conversation:item', id, request),
  onConversationChanged: (cb) => on<ConversationChangedEvent>('conversation:changed', cb),
  onSessionRemoved: (cb) => on<SessionRemovedEvent>('session:removed', cb),
  gatewayStatus: () => ipcRenderer.invoke('gateway:status'),
  setGatewayEnabled: (enabled) => ipcRenderer.invoke('gateway:set-enabled', enabled),
  beginGatewayPairing: () => ipcRenderer.invoke('gateway:pair-begin'),
  cancelGatewayPairing: () => ipcRenderer.invoke('gateway:pair-cancel'),
  revokeGatewayDevice: (id) => ipcRenderer.invoke('gateway:revoke', id),
  onGatewayChanged: (cb) => on<GatewayStatus>('gateway:changed', cb),
  submitChatMessage: (id: string, text: string, attachments: ChatAttachment[] = []) =>
    ipcRenderer.invoke('chat:submit', { id, text, attachments }),
  startAgentLogin: (id) => ipcRenderer.invoke('agent:login', id),
  listMcpServers: (id: string) => ipcRenderer.invoke('mcp:list', id),
  manageMcpServer: (id, name, action) =>
    ipcRenderer.invoke('mcp:action', { id, name, action }),
  removeQueuedMessage: (id: string, messageId: number) =>
    ipcRenderer.invoke('chat:queue-remove', { id, messageId }),
  onChatDelivered: (cb) => on<ChatDeliveredEvent>('chat:delivered', cb),
  adapterStatus: () => ipcRenderer.invoke('adapters:status'),
  restartCodexServer: () => ipcRenderer.invoke('codex:restart'),
  repairCodexServer: () => ipcRenderer.invoke('codex:repair'),
  discoverSessions: () => ipcRenderer.invoke('discovery:list'),
  attachSession: (d) => ipcRenderer.invoke('discovery:attach', d),
  monitorSession: (d) => ipcRenderer.invoke('discovery:monitor', d),
  listResumableSessions: (agent: AgentKind, cwd: string) =>
    ipcRenderer.invoke('session:resumable', { agent, cwd }),
  resumeSession: (r: ResumableSession, label?: string) =>
    ipcRenderer.invoke('session:resume', { r, label }),
  focusExternal: (pid: number) => ipcRenderer.invoke('discovery:focus', pid),
  openAutomationSettings: () =>
    ipcRenderer.invoke('shell:automation-settings'),
  write: (id, data) => ipcRenderer.send('pty:input', { id, data }),
  resize: (id, size: PtySize) =>
    ipcRenderer.send('pty:resize', { id, ...size }),
  onData: (cb) => on<PtyDataEvent>('pty:data', cb),
  onExit: (cb) => on<PtyExitEvent>('pty:exit', cb),
  replayPty: (id: string) => ipcRenderer.invoke('pty:replay', id),
  onPtyReplay: (cb) => on<PtyDataEvent>('pty:replay', cb),
  stopDaemon: () => ipcRenderer.invoke('daemon:stop'),
  onSessionUpdated: (cb) => on<SessionSnapshot>('session:updated', cb),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  platform: process.platform,
};

contextBridge.exposeInMainWorld('sertum', api);

/** Menu commands arrive as fire-and-forget signals. */
contextBridge.exposeInMainWorld('sertumMenu', {
  on: (channel: string, cb: () => void) => on(`menu:${channel}`, cb),
  /** Tells main which menu items can currently do anything. */
  setState: (state: MenuState) => ipcRenderer.send('menu:state', state),
});
