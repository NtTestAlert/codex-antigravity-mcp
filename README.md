# Codex Antigravity MCP

A local stdio MCP server for Google's installed [Antigravity CLI](https://antigravity.google/docs/cli/headless/).
Each turn starts `agy -p` with streaming JSON. The bridge never launches the CLI on MCP startup or on a schedule.

## Setup

Use Node.js 20.3 or later and a current Antigravity CLI. Tested with agy 1.6.5 on Windows.
From this directory, run:

```sh
npm ci
npm run build
node dist/index.js --doctor
```

The doctor prints the selected executable and profile paths and runs `agy --no-server login --status`.
Exit code 0 means the CLI reports a login. If sign-in is needed, run
`node dist/index.js --login` interactively under the same environment.
No credentials are copied by this bridge. It searches PATH and the standard
`%LOCALAPPDATA%\agy\bin\agy.exe` or `~/.local/bin/agy` location.
Set `AGY_BRIDGE_PATH` to an absolute executable path to override discovery.

Example Codex configuration (adjust the path for your checkout):

```toml
[mcp_servers.antigravity]
command = "node"
args = ["C:/path/to/codex-antigravity-mcp/dist/index.js"]
tool_timeout_sec = 3700

[mcp_servers.antigravity.env]
AGY_BRIDGE_PROFILE = "isolated"
# AGY_BRIDGE_HOME = "D:/profiles/agy-reviews"
# AGY_BRIDGE_PATH = "D:/tools/agy.exe"
```

## Session separation

- **isolated** (default) sets HOME, USERPROFILE and per-user application data paths for the child process to a dedicated home under `~/.agy-reviews`. Override the root with an absolute `AGY_BRIDGE_HOME`. CLI conversations live under `.gemini/antigravity-cli` there. The bridge always passes `--no-server` to avoid attaching to a shared server.
- **main** uses your normal home, CLI settings and conversation store. Set `AGY_BRIDGE_PROFILE=main` to make it the default. `AGY_BRIDGE_HOME` only changes the isolated home, even when main is the default.
- The separate home isolates local history and settings. The CLI may still use the same OS sign-in, inherited provider credentials and quota. The agent and commands it runs have your OS permissions and can access the selected workspace. Tools that rely on your usual home directory may need configuration in the isolated profile.
- Only IDs saved by this bridge in the selected home are accepted. Follow-ups use `--conversation` with that exact ID, never `--continue`. They reuse the original directory and mode, and are serialized per conversation across bridge processes. Successful turns save metadata under `.codex-antigravity-mcp/sessions`. Responses longer than 50,000 characters include an `answer_file` with the full text.

## Choosing a profile per call

`agy_ask`, `agy_followup`, `agy_start`, `agy_list_models` and `agy_get_quota` accept an optional `profile` of `"main"` or `"isolated"`. Omit it to use `AGY_BRIDGE_PROFILE` (defaults to `isolated`). For example, with an isolated default, these arguments start a conversation in the main profile:

```json
{ "cwd": "C:/Workspace/project", "prompt": "Review the latest changes.", "profile": "main" }
```

Save the returned `profile` and `session_id` together. Repeat `"profile": "main"` on follow-ups to that session. A mismatched profile fails without searching the other home. Wait, cancel and card status use the original run ID. Model and quota caches are separate for each profile.

To lock the server to its default profile, set `"allow_profile_override": false` in the **startup profile's** config file and restart the MCP server. The server hides the field and rejects calls that supply it. Selecting a different profile never changes which config file governs the server.

## Tools

- `agy_ask` takes an absolute `cwd` and a `prompt`. Optional `mode` is `plan`, `auto` or `accept-edits`. Leaving it out uses the CLI's settings. The bridge disables slash command expansion. [Auto mode](https://antigravity.google/docs/cli/modes/) requires AGY's terminal sandbox. On Windows 10 the CLI falls back to default mode.
- `agy_followup` takes `session_id` and `prompt`. Both tools accept optional `model`, `effort`, and `timeout_sec` (1–3600, default 900). Use an exact model slug. The prompt is passed as one command-line argument without a shell, so local process inspection and OS command length limits apply.
- In an interactive MCP Apps host, use `agy_start` with either the ask or follow-up parameters, then `agy_wait` with the returned `run_id`. The inline card shows the prompt, streamed responses, grouped actions, elapsed time, cancellation and details. `agy_cancel` stops a running request. Completed runs remain available for up to 30 minutes on that connection. At 64 retained runs, the oldest completed result is evicted first. `agy_ui_probe` tests rendering without contacting the CLI. Other hosts use the blocking tools.
- `agy_list_models` and `agy_get_quota` run `agy models` and `agy usage --json` on demand. Successful results are cached in memory per MCP process for one hour and one minute respectively. Use `refresh: true` to refresh.

On supported hosts, a successful card requests the selected profile's quota after completion. The card shows the remaining five-hour and weekly percentages for each pool, with local reset times when available. It shares the quota tool's one-minute cache. If quota is unavailable, the answer still displays.

## Permissions and configuration

`agy_ask`, `agy_followup` and `agy_start` accept an optional boolean `turbo`. **Setting it to true auto-approves all AGY tool calls, including writes and shell commands**, using [`--dangerously-skip-permissions`](https://antigravity.google/docs/cli/headless/). Only use this for trusted requests and workspaces. An isolated profile separates settings and history but gives no OS-level protection.

The bridge resolves `turbo` independently on every turn, including follow-ups. For example, `{"session_id":"…","prompt":"Run the tests","turbo":true}` enables it once. Omit the field to use the startup default again, or pass `false` to use the CLI's normal permission checks. The conversation's `mode` stays unchanged. A denial never triggers an automatic retry with Turbo.

Set `"turbo": true` to enable it by default. To prevent a client from enabling it, keep `"turbo": false` and set `"allow_turbo_override": false`. This hides the parameter and rejects explicit overrides. Restart the MCP server after editing the config.

Optional configuration in `<startup profile home>/.codex-antigravity-mcp/config.json` (defaults shown)

```json
{
  "ui_enabled": "auto",
  "idle_exit_sec": 0,
  "allow_profile_override": true,
  "turbo": false,
  "allow_turbo_override": true
}
```

Set `ui_enabled` to true or false to override the client's advertised MCP Apps support.
A positive `idle_exit_sec` (up to 86400) shuts the bridge down after inactivity, once work finishes. Pings do not reset it. Hosts may require a manual reconnect. Restarting loses retained run IDs but saves conversation metadata.

## Tests

`npm test` builds the bridge and exercises it through a real MCP client with a fake CLI.
`npm run test:live` uses an authenticated isolated profile for two short prompts and consumes account quota. On Windows it also checks the conversation database location used by agy 1.6.5.
