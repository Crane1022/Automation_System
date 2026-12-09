# Vendored n8n skills — provenance

These skills were installed **unmodified** from two upstream repositories because Widebed
Automation deliberately mirrors n8n's workflow model: `{{ }}` expressions, `$json`/`$node`
references, trigger/action/logic node vocabulary, and n8n JSON import (see
[docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)). The domain knowledge transfers even
though the tool-calling parts of these skills target n8n's own API, not Widebed's.

## Source 1 — `n8n-io/skills` (Apache-2.0)
<https://github.com/n8n-io/skills> — official skills by the n8n team.

Installed: `n8n-agents-official`, `n8n-ai-nodes-official`, `n8n-binary-and-data-official`,
`n8n-code-nodes-official`, `n8n-credentials-and-security-official`, `n8n-data-tables-official`,
`n8n-debugging-official`, `n8n-error-handling-official`, `n8n-expressions-official`,
`n8n-loops-official`, `n8n-node-configuration-official`, `n8n-subworkflows-official`,
`n8n-workflow-lifecycle-official`.

Full license text: [`_vendor-licenses/n8n-io-skills.LICENSE`](_vendor-licenses/n8n-io-skills.LICENSE).

## Source 2 — `czlonkowski/n8n-skills` (MIT)
<https://github.com/czlonkowski/n8n-skills> — community skills.

Installed: `n8n-validation-expert` (the official repo has no standalone equivalent).

Full license text: [`_vendor-licenses/czlonkowski-n8n-skills.LICENSE`](_vendor-licenses/czlonkowski-n8n-skills.LICENSE).

## Deliberately NOT installed

Skills from either repo that exist only to drive **n8n's own live MCP server** against a
real n8n instance — they do nothing useful here, because this project runs Widebed, not n8n:
`n8n-extending-mcp-official`, `using-n8n-mcp-skills` / `n8n-mcp-tools-expert`,
`n8n-self-hosting`, `n8n-multi-instance`.

## What this does and doesn't give you

- **Does**: teaches Claude Code good habits that transfer directly — expression safety
  (reference nodes by name, not bare `$json`), error-handling shape, credential/security
  discipline, node-configuration gotchas, validation checklists, subworkflow patterns, AI
  agent design (memory, RAG, tool use, human review).
- **Doesn't**: know Widebed's actual node type keys, REST API, or credential model — these
  skills talk about n8n's nodes/tools, not Widebed's. A follow-up, hand-written
  `.claude/skills/widebed/SKILL.md` (not yet created) is still the right place for
  Widebed-specific operating knowledge; see the chat history / SYSTEM-REPORT.md for that plan.
