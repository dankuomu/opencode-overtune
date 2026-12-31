<p align="center">
  <img src="docs/assets/overtune.svg" alt="" width="88" height="88">
</p>

<h1 align="center">Overtune</h1>

<p align="center">
  <strong>(over)Tuned to how you work.</strong><br>
  One workspace to manage your AI agents without being tied to a single project, interface, or provider.
</p>

<p align="center">
  <a href="#download">Download</a> · <a href="#run-from-source">Run from source</a> · <a href="#quick-start">Quick start</a> · <a href="#architecture">Architecture</a> · <a href="#updates">Updates</a>
</p>

<p align="center">
  Built on <a href="https://github.com/anomalyco/opencode-rune">OpenCode (Rune)</a>.
</p>

## Download

| Platform | Stable 0.6.6 |
| --- | --- |
| macOS (Apple Silicon) | [Download DMG](https://github.com/dankuomu/opencode-overtune/releases/download/v0.6.6/Overtune-stable-0.6.6-macos-arm64.dmg) |
| macOS (Intel) | [Download DMG](https://github.com/dankuomu/opencode-overtune/releases/download/v0.6.6/Overtune-stable-0.6.6-macos-x64.dmg) |
| Windows (x64) | [Download installer](https://github.com/dankuomu/opencode-overtune/releases/download/v0.6.6/Overtune-stable-0.6.6-windows-x64.exe) |

[View the latest release](https://github.com/dankuomu/opencode-overtune/releases/latest).

![Overtune start screen with project folders on the left and connections for OpenAI, Claude, API keys and OpenAI-compatible servers](docs/assets/overtune-start.png)

<p align="center"><em>Development preview: connect a subscription or point Overtune at a local OpenAI-compatible server.</em></p>

## Work across projects

**Which agent is waiting for me?** One agent is reviewing a pull request while another needs permission to run a command in a different project. With a dozen chats open, finding the one that's blocked can take longer than answering it.

Choose **Preferences → Interface layout → Overtune** to group conversations by project. Each session has its own status, including subagents. Open the chat that needs you and leave the others running.

![Overtune workspace with a coordinator, a child session and status dots across six projects](docs/assets/overtune-workspace.png)

## Tune your workspace

**Why should my workspace follow my folder structure?** A release might span the API, the web app and the docs. Switch from **Projects** to **Tags** to group those chats under one release without moving any files. When you need room for a preview, collapse the sidebar. Each session keeps a clickable status dot.

Review a prototype beside the chat in **Artifacts**. For example, open a color mixer and drag the slider to try a different blend. Select a control to leave a private note, then choose **Add to chat for discussion** when you want the agent to see it.

<p align="center">
  <img src="docs/assets/overtune-artifact.png" width="460" alt="An interactive color mixer in the Artifacts panel with two swatches, a blend slider and a generated palette">
</p>

## Choose your providers

Switch models in the same conversation when you reach a limit. OpenCode keeps the thread, so you can continue with another provider without copying messages between apps.

Connect the subscriptions and API keys your OpenCode server supports. The optional **Daily Usage** plugin shows estimated spending and remaining quotas for providers that report them.

## Run from source

To build Overtune yourself, use this repository. Downloads from the upstream Rune project do not include the Overtune layout.

For TeamTune delegation and HyperTune media receipts, follow the [patched CLI build instructions](server-plugins/teamtune.md). The standard npm CLI does not include the server changes.

Install Git and use rustup to install Rust. Use Xcode Command Line Tools on macOS or the MSVC C++ build tools and Windows SDK on Windows. The repository pins Rust in [rust-toolchain.toml](rust-toolchain.toml). For a local session, make sure the OpenCode CLI is available on your `PATH`.

```sh
git clone https://github.com/dankuomu/opencode-overtune.git
cd opencode-overtune
opencode --version
cargo run --locked -p opencode-desktop -- --live
```

A local build may show **OpenCode (Rune)** in the title bar. The Overtune layout is available in Preferences. To update a source build, pull the latest changes and run the Cargo command again.

## Quick start

1. Open **Preferences → Interface layout → Overtune**. You can switch back to Top tabs, Side tabs or Inbox at any time.
2. Start a chat in each of two projects. In **Projects**, expand a project to see its sessions and their subagents. Collapse the sidebar and select a status dot to return to a chat.
3. Switch to **Tags** and create a tag such as `Release`. Right-click a conversation to move it there. Its subagents follow it, and its working directory stays the same.
4. On a server with the experimental OpenCode Artifacts API, ask the agent to *create a single-page HTML artifact with a clickable counter*. Open **Artifacts** beside the chat, try the counter and select the button to add a note. You can also inspect the source or download the files as a ZIP.

If the panel says **Artifacts are unavailable on this server**, check which OpenCode server the chat uses. The [Overtune skill](skills/overtune-artifacts/SKILL.md) describes how an agent works with artifacts; it does not install the server API.

## Architecture

Overtune is a native Rust desktop client built on [Rune](https://github.com/anomalyco/rune). The desktop app owns the window layout, sidebar and previews. The OpenCode service owns sessions, runs tools and connects to model providers.

```mermaid
flowchart LR
    Tree["Projects and Tags"] <--> Host["Desktop plugin host"]
    Art["Artifacts panel"] <--> Host
    Art --> Preview["Isolated browser preview"]
    Host <--> Local["Local UI state and private notes"]
    Host <--> Client["OpenCode client"]
    Client <--> Server["OpenCode service"]
    Server <--> Providers["Model providers"]
```

**What stays local?** Moving a conversation to a tag changes how the sidebar groups it. The session still belongs to the same project and server. Artifact files come from that server, while review notes stay in the local plugin store until you choose to add one to the original chat. You can review it in the composer before sending.

### Where to make a change

| Area | Start here |
| --- | --- |
| Project tree, subagents and compact status dots | [Session tree](plugins/overtune-sessions-tree/init.js) |
| Tag assignments, colors and icons | [Tag store](plugins/overtune-sessions-tree/tags.js) |
| Artifact previews, source files and notes | [Artifacts panel](plugins/browser/artifacts.js) |
| Chat attachments and ZIP export | [Native artifact bridge](apps/desktop/src/plugin_host/native/browser/artifacts.rs) |
| Layout choices and preferences | [Settings](features/settings/src/) |
| Desktop integration and plugin APIs | [Plugin host](apps/desktop/src/plugin_host/) · [Plugin contract](crates/opencode-plugin-spec/contract.json) |
| Server requests and streaming | [OpenCode client](crates/opencode-kit/) |
| Update checks and installer verification | [Updater](features/updater/) · [Manifest signer](scripts/sign-overtune.mjs) |

For the underlying Rust crates, dependency rules and embedding examples, see the [Rune architecture guide](ARCHITECTURE.md) and the [standalone session viewer](crates/session-view/examples/read_only.rs).

## Updates

The [build workflow](.github/workflows/overtune-sign.yml) targets macOS on Apple Silicon and Intel, and Windows x64. Stable and Nightly have separate app identities, desktop preferences and update channels. They can still connect to the same OpenCode service.

| Channel | How it ships |
| --- | --- |
| **Stable** | A maintainer selects a version and explicitly enables publication for that build. |
| **Nightly** | Pushes to `main` trigger builds. Publication requires `OVERTUNE_PUBLISH_NIGHTLY=true` in the repository variables. |

From 0.7.0, choose **Download** and then **Restart** to update in the app. Overtune checks the channel's Ed25519 signature, file size and SHA-256 before preparing the update. If the Mac app cannot be replaced in place or the Windows copy is portable, open the downloaded installer manually. Users on 0.6.6 and earlier also need to run the installer once. The manifest signature does not replace macOS notarization or Windows Authenticode.

Updates from Rune follow a separate path. A [weekly workflow](.github/workflows/overtune-upstream.yml) checks upstream `dev` for changes and proposes a pull request against `main`. A maintainer reviews the changes before merging.

## Development

For plugin work, use the fast build with live reload. It skips the Office viewer and standalone stories.

```sh
scripts/dev-fast.sh          # macOS / Linux
pwsh scripts/dev-fast.ps1    # Windows
```

Before submitting a change, run the app and exercise the affected workflow. For a sidebar change, for example, switch between Projects and Tags, collapse the sidebar and reopen a child session. This repository uses the running app and static checks instead of an automated test suite.

```sh
cargo check --locked -p opencode-desktop
scripts/guardrails.sh          # macOS / Linux / Git Bash
pwsh scripts/guardrails.ps1    # Windows PowerShell
```

Run the guardrails command for your platform with Node.js 18+ or Bun. See [fast builds](docs/fast-builds.md), [writing a plugin](crates/opencode-plugin-spec/docs/writing-a-plugin.md) and [repository conventions](AGENTS.md).

## License and credits

Overtune is an independent fork of [OpenCode (Rune)](https://github.com/anomalyco/opencode-rune) maintained by dankuomu. Thanks to Anomaly and the OpenCode and Rune contributors for the desktop client, UI framework and agent service.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
