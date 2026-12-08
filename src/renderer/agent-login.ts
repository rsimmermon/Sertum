import type { SessionSnapshot } from '../shared/types';
import { agentName } from './chips';

/** Account sign-in belongs to the agent CLI, outside the conversation. */
export function openAgentLogin(session: SessionSnapshot): void {
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  const dialog = document.createElement('div');
  dialog.className = 'dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  const heading = document.createElement('h3');
  heading.textContent = 'Sign in to ' + agentName(session.agent);
  dialog.setAttribute('aria-label', heading.textContent);
  const status = document.createElement('p');
  status.className = 'dialog-sub';
  status.setAttribute('role', 'status');
  status.textContent = 'Start sign-in for this agent on the PC hosting the session.';
  const code = document.createElement('input');
  code.className = 'field';
  code.readOnly = true;
  code.hidden = true;
  code.setAttribute('aria-label', 'One-time sign-in code');
  code.onclick = () => code.select();

  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  const close = document.createElement('button');
  close.className = 'btn ghost';
  close.textContent = 'Close';
  close.onclick = () => overlay.remove();
  const start = document.createElement('button');
  start.className = 'btn primary';
  start.textContent = 'Start sign-in';
  start.onclick = async () => {
    start.disabled = true;
    status.textContent = 'Starting sign-in…';
    try {
      const result = await window.sertum.startAgentLogin(session.id);
      if (!overlay.isConnected) return;
      if (result.kind === 'host') {
        status.textContent = 'Complete sign-in in the browser on the PC. If the session still reports expired credentials, resume the conversation.';
        return;
      }
      if (result.code) {
        code.hidden = false;
        code.value = result.code;
      }
      status.textContent = result.code
        ? 'Enter this one-time code in the browser, then return to the conversation.'
        : 'Complete sign-in in the browser, then return to the conversation.';
      start.textContent = 'Open browser';
      start.disabled = false;
      start.onclick = async () => {
        if (!(await window.sertum.openExternal(result.url).catch(() => false))) {
          status.textContent = 'Could not open the sign-in page. Try again.';
        }
      };
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : String(error);
      start.disabled = false;
    }
  };

  actions.append(close, start);
  dialog.append(heading, status, code, actions);
  overlay.append(dialog);
  document.body.append(overlay);
  start.focus();
}
