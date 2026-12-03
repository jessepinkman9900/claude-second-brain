'use client'

import * as React from 'react'
import { icons } from './diagram-icons'

const agents = [
  { key: 'claude', name: 'Claude Code', color: '#D97757' },
  { key: 'openai', name: 'Codex' },
  { key: 'cursor', name: 'Cursor' },
  { key: 'githubcopilot', name: 'GitHub Copilot' },
]

/** Dashed button that copies the install command, with the agents it works with. */
export function CopyCommand(props: { command: string }) {
  const { command } = props
  const [copied, setCopied] = React.useState(false)

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }

  return (
    <button type="button" className="csb-hero-copy" onClick={onCopy} aria-label={`Copy ${command}`}>
      <span className="csb-hero-agents" aria-hidden="true">
        {agents.map((agent) => (
          <span className="csb-hero-agent" key={agent.key} title={agent.name}>
            <svg
              viewBox={icons[agent.key]?.viewBox}
              width="14"
              height="14"
              style={agent.color ? { color: agent.color } : undefined}
              // biome-ignore lint/security/noDangerouslySetInnerHtml: static icon markup from diagram-icons.ts
              dangerouslySetInnerHTML={{ __html: icons[agent.key]?.body ?? '' }}
            />
          </span>
        ))}
      </span>
      <code>{copied ? 'Copied!' : command}</code>
      {/* Copy and check, drawn at 16 px (rules in ICONS.md). */}
      <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        {copied ? (
          <path fill="none" d="M3 8.5l3.25 3.25L13 4.75" />
        ) : (
          <>
            <rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.75" />
            <path fill="none" d="M2.25 10V4a1.75 1.75 0 0 1 1.75-1.75h6" />
          </>
        )}
      </svg>
    </button>
  )
}
