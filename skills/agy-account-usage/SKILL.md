---
name: agy-account-usage
description: >-
  Open the ToS-safe AGY Usage & Accounts interactive dashboard to view live
  Antigravity model quota percentages and reset countdowns, compare saved
  non-sensitive multi-account reset snapshots, or switch accounts via official
  Google OAuth (`agy logout` -> Antigravity native Sign-In). Use when the user
  asks to check Antigravity usage/quota, see reset times across accounts, or
  switch AGY IDs.
---

# AGY Usage & Accounts (ToS-Safe)

When the user asks to view Antigravity quota/usage, check remaining percentages
or reset times, compare previously checked accounts, or switch Antigravity
accounts safely:

1. Call the `open_usage_dashboard` tool from the `agy-account-usage_agy-usage`
   MCP server (pass `{}`).
2. That opens the interactive **AGY Usage & IDs** MCP App in the side pane (or
   inline) with live data from the official `agy login --status` and
   `agy usage --json` commands.
3. Also remind the user if helpful that the dashboard is available anytime from
   the **Left Sidebar** (`AGY Usage & IDs`) and the **Side Pane `+` menu**.

## Strict Google ToS Guardrails

- Never read, copy, export, or swap OAuth tokens, cookies, or OS keyring
  entries (such as Windows Credential Manager) to switch accounts.
- Never query Google backends using saved credentials of inactive accounts.
- Account switching must always use the official Google OAuth flow via the
  unmodified `agy logout` / `agy login` commands or Antigravity App's
  **Settings > Account**.
