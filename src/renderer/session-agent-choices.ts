import type { AgentKind } from '../shared/types';
import { agentIcon } from './agent-icon';
import { agentName } from './chips';

export const SESSION_AGENTS = ['claude', 'codex', 'grok'] as const;

export type AgentAvailability = Partial<Record<AgentKind, boolean>>;

/** Compact icon choice for the desktop and phone New Session forms (C1). */
export function sessionAgentChoices(
  agents: readonly AgentKind[],
  getAgent: () => AgentKind | null,
  select: (agent: AgentKind) => void,
) {
  const element = document.createElement('div');
  element.className = 'session-agent-choices';
  element.setAttribute('role', 'group');
  element.setAttribute('aria-label', 'Agent');
  let showAll = false;
  let availability: AgentAvailability = {};
  const buttons = agents.map((agent) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn ghost session-agent-choice';
    button.append(agentIcon(agent));
    button.onclick = () => {
      select(agent);
      draw();
    };
    return { agent, button };
  });
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'btn ghost';
  more.onclick = () => {
    showAll = !showAll;
    draw();
  };
  element.append(...buttons.map(({ button }) => button), more);

  function draw(): void {
    for (const { agent, button } of buttons) {
      const missing = availability[agent] === false;
      const selected = agent === getAgent();
      const name = agentName(agent) + (missing ? ' (CLI not detected)' : '');
      button.hidden = missing && !showAll && !selected;
      button.title = name;
      button.setAttribute('aria-label', name);
      button.setAttribute('aria-pressed', String(selected));
      button.classList.toggle('missing', missing);
    }
    more.hidden = !agents.some((agent) => availability[agent] === false);
    more.textContent = showAll ? 'Detected only' : 'Show all';
  }

  draw();
  return {
    element,
    setAvailability(next: AgentAvailability, keepSelection = false) {
      availability = next;
      const first = agents.find((agent) => next[agent] !== false);
      const selected = getAgent();
      if (!keepSelection && !showAll && first && (!selected || next[selected] === false)) select(first);
      draw();
    },
  };
}
