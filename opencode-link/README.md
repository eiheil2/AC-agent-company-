# dsh-opencode-link

A DSH model provider backed by the **user-installed OpenCode CLI**, with a Settings/Plugins control panel for CLI configuration, model discovery, and an explicit connection test. This is an initial bridge, not a feature-for-feature port of `dsh-agy-link`.

## Control panel

Open **Settings → OpenCode control panel**, or open **Plugins → Installed plugins → dsh-opencode-link → Configure**. The same panel is available in both places.

- Edit the OpenCode executable, workspace directory, agent, default model, advertised model IDs, reasoning display, isolated-server mode, and timeout; select **Save changes** to persist through the active profile.
- **Scan models** runs `opencode models --standalone` in the DSH Host environment and populates a selectable catalog; it does not send a model prompt.
- Model discovery also queries OpenCode's read-only model API for context capacities. Existing configurations without `contextWindow` resolve it on demand from that same workspace's catalog, allowing DSH model-switch compaction to use a known capacity. Queries use the shared OpenCode service; inference still follows the isolated-server setting. No model prompt is sent for this lookup.
- **Send test prompt** is an explicit action. It submits one small request using the saved default model and may consume provider quota. It uses the OpenCode `plan` agent in a temporary empty workspace and archives the CLI session, but this is **not a sandbox**: OpenCode's configured plugins, tools, and permissions remain in effect, outside DSH's tool approval layer. Opening the panel does not make a model request.
- The panel reports whether the Host can start its configured CLI. Error responses do not expose process stderr or credential values.

The Settings form writes only the plugin's volatile configuration fields through DSH's configuration service; changes are reflected without a plugin restart, and changing the model list refreshes the DSH model picker. Status, discovery, and test requests use authenticated DSH Connection Fetch routes; the Host only admits the owner Peer.

## What it does

- Registers the `opencode` LLM provider in DSH and advertises configured model IDs.
- When `enableMemoryTools` and `standalone` are enabled, a DSH chat request can register a temporary MCP endpoint in a private OpenCode process. The Host binds the endpoint to the live Agent and the tools admitted for the current step. The endpoint uses the [legacy MCP handshake and native tool presentation](https://opencode.ai/docs/mcp-servers/) on OpenCode 2.3.2. If registration fails, the OpenCode request proceeds without memory tools.
- Spawns the OpenCode CLI directly (no shell), reads its NDJSON text/reasoning events, and converts them into DSH stream chunks.
- Reconstructs the prompt from the DSH request transcript for each call. The default OpenCode agent name is `plan`; each request uses `--standalone`, archives the new OpenCode session, and never supplies `--auto`.
- Uses OpenCode's own configuration and authentication. This plugin does not read, store, or print provider credentials.

## Requirements and setup

1. Install OpenCode using its [official CLI instructions](https://opencode.ai/docs/cli/).
2. Configure and authenticate the provider in OpenCode itself. Do this interactively outside DSH (for example, `opencode auth login <provider>`); this plugin has no credential-entry or login UI.
3. The bundle uses `opencode` on the Host's PATH. Set `DSH_OPENCODE_BIN`, `DSH_OPENCODE_WORKSPACE`, and `DSH_OPENCODE_MODEL` to select the executable, project directory, and model for your deployment.

```sh
DSH_OPENCODE_BIN=/absolute/path/to/opencode
DSH_OPENCODE_MODEL=provider/model
DSH_OPENCODE_WORKSPACE=/absolute/path/to/project
DSH_OPENCODE_AGENT=plan
```

4. Install this local bundle through DSH's **Plugins → Add plugin → Local directory**, selecting the `opencode-link` directory; or use the matching profile's plugin CLI to add that local directory.
5. Open the control panel to scan and save a model, then select the advertised `OpenCode CLI` provider and model in the DSH model picker.

You can publish more than one model in the panel or config. `defaultModel` is included automatically if it is not already in the list. OpenCode model IDs are passed verbatim to `--model`; they should match `opencode models` output (including the provider prefix when required). A configured model does not prove the provider is authenticated or available.

## Configuration fields

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Register or omit the provider route; use the Plugins page switch to disable the bundle. |
| `enableMemoryTools` | `true` | Expose the existing DSH memory/archive/artifact/deletion/context/file-view tools to OpenCode through a process-scoped MCP bridge. The DSH Host still performs the final Agent, task, ACL, taint and candidate checks. |
| `opencodeBin` | `opencode` | CLI executable path/name; change it on other machines. |
| `defaultModel` | `opencode/deepseek-v4.1-flash-free` in this local bundle | Default advertised model ID. |
| `models` | One OpenCode free model in this local bundle | Model IDs, display names, and optional positive integer `contextWindow` capacities in tokens. Explicit capacities take priority over OpenCode discovery and are preserved by the control panel. |
| `workspaceRoot` | Host working directory | Working directory passed to OpenCode. Blank uses the Host process working directory. |
| `agent` | `plan` | OpenCode agent name. Its own permission policy still applies. |
| `standalone` | `true` | Ask OpenCode to use a private server for the request. |
| `showThinking` | `true` | Add OpenCode's `--thinking` flag and relay reasoning events. |
| `timeoutMs` | `600000` | Maximum model-request process lifetime, bounded to 1 second–1 hour. |

## Important limits and security notes

- Each DSH call starts a fresh OpenCode process. DSH history is flattened into a role-labeled prompt; no OpenCode conversation is resumed. Prompts over 60,000 UTF-8 bytes fail rather than being truncated.
- Text and reasoning parts are relayed from OpenCode's JSON event stream. This is part-level streaming, not a guarantee of token-by-token output. Usage is forwarded only when OpenCode includes token counts.
- The temporary MCP server exposes the DSH memory tools visible to the bound Agent. Other OpenCode tools follow OpenCode's own permissions and run outside DSH's tool approval layer. The default OpenCode agent is `plan`.
- The bridge does not pass `--auto`. Non-interactive permission prompts may be rejected according to OpenCode policy; DSH does not silently relax that policy.
- DSH `temperature`, `maxTokens`, `stop`, and reasoning-effort controls are rejected with `UNSUPPORTED_OPTION` rather than silently ignored. Image bytes are not sent; this adapter does not claim multimodal support.
- Hosted free inference may be quota-limited even though OpenCode's code is open source. If a test reports quota or authentication failure, check OpenCode in the same Host environment; do not paste credentials into DSH.
- This version has no account pool, quota dashboard, browser sign-in, translation feature, or OpenCode session manager.

## Verification

The local CLI reports version `2.3.2`. A minimal live request through this adapter using the current user's normal OpenCode environment returned `OC_LINK_OK` with token usage. The control panel's **Send test prompt** runs the same bridge path but is not triggered automatically. Automated tests exercise transcript mapping, CLI argument safety, event conversion, route same-origin checks, model discovery parsing, cancellation, timeout, and output failures. No API key or secret value is read or printed.

To verify tool discovery with the installed CLI and an isolated fixture, run the following from the workspace root. The test starts a private OpenCode process and waits for its `tools/list` request.

```sh
DSH_TEST_OPENCODE_BIN=.local/opencode/bin/opencode node --test opencode-link/test/standalone-mcp.test.mjs
```

OpenCode's documented CLI usage: [CLI commands](https://opencode.ai/docs/cli/commands/).
