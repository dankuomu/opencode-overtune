# External Agent API (OverTune Desktop)

Bundled window plugins can register one local agent per manifest ID.
Use `ctx.GetService("ExternalAgent")` on native Desktop. This is an
OverTune extension, not part of the upstream OpenCode server API.
Neither enabling a plugin nor listing its agent starts a subprocess.

- `Register(name, executable, installationURL, loginLabel, callback)`
  takes a bare executable name and an HTTPS URL. The callback receives
  `(runToken, jsonString)`. The token names a single process lifetime,
  **not** an account credential. Never persist it.
- `Available(pluginID)` checks whether that window lists the plugin and
  the active session is on the writable local service.
- `Connect()` starts the registering plugin's check from a user command.
- `Emit(runToken, JSON.stringify(event))` returns false for a stale or
  overflowing run. End the child immediately if delivery fails.

## Messages

Desktop sends `open` or `login` with `program` (absolute executable),
`directory` and optional previous `session`. Spawn without a shell.
Login is interactive and must not expose credentials to Desktop. Emit
`signedIn` on success; Desktop then checks the session separately.
For `open`, emit `ready` with a nonempty session string, optional
`current` model ID and `choices` pairs [id, label]. A restored session
must retain its original ID. Never replay history as new output.

- `prompt {text}` → zero or more `text {text}` and `tool {key,title,status,output}`
  events, then `end {stopped}`. Tool updates reuse the same key.
- `permission {id,title,target,options:[{id,name}]}` → `answer {id,option}`.
  A null option cancels the request. Reject unknown options; do not
  automatically approve anything.
- `model {model}` → `ready` after confirmation. Use `models {current,choices}`
  for unsolicited changes.
- `cancel` → `end {stopped:true}`. Desktop closes the run after five
  seconds without an acknowledgement.
- `close` → release the child and stop emitting. Also release on disposal.
- `error {reason}` ends the run. Reasons: login, unsupported, readonly,
  connection or protocol. Never include raw logs or secrets.

Desktop owns chat routing, history and confirmation UI. It never falls
back to a different engine when a plugin is missing. The first adapter
is in `plugins/overtune-antigravity-native/`; Quick Connect invokes
its public connect command. No direct OAuth or quota endpoint is needed.
