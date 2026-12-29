<img align="left" src="public/lasx.svg" width="42" height="42" alt="">

# LasX

**A desktop meeting assistant by [RedRatInHat](https://github.com/RedRatInHat).** Follow both sides of a call, ask about a document or a screen selection, and decide whether an agent can read or change files.

[Download a preview](https://github.com/RedRatInHat/LasX/releases) · [Meeting controls](docs/fork/README.md) · [Руководство на русском](docs/fork/README.ru.md) · [Build from source](docs/DEVELOPMENT.md) · [MIT license](LICENSE)

![LasX meeting overlay with separate speaker lines, a question about code and the live model picker](docs/fork/images/model.png)

*In this example, the speaker asks what happens when a queue is empty. You can attach the relevant code and choose the model, reasoning effort and speed for the next answer.*

RedRatInHat maintains LasX as a technical fork.[^source] We test changes together on `main` and prepare focused pull requests for the original project. The examples below describe `main`. A tagged preview contains the features available when it was built.

## Quick start

1. Open [LasX releases](https://github.com/RedRatInHat/LasX/releases) and select the package for your platform. [Preview 1](https://github.com/RedRatInHat/LasX/releases/tag/rrh-3.10.0-preview.1) provides a Windows x64 installer and a Linux amd64 `.deb`. Compare the download with `SHA256SUMS` before installation.[^preview]
2. Choose **You** for your microphone and **Them** for the other side of the call. Pick a speech engine and language separately for each. [Audio setup](docs/user-guide/audio-setup.md)
3. Select an [AI provider](docs/user-guide/ai-providers.md). For local answers, connect Ollama or LM Studio. For Codex, sign in through the official CLI and choose **Codex (subscription)**. External services may require a subscription or charge for usage.
4. Open a workspace, add a reference document to its Library and start a meeting. With **Knowledge** on, ask a question about the document. Use **Ask** for typed questions or **Assist** for the current conversation.

To update a preview, download a newer build from the same releases page. See [Building a preview](docs/fork/DISTRIBUTION.md) for the exact packaging steps.

## Agent modes

Choose a mode in the meeting header. The selected meeting profile supplies instructions in all three modes. Available permissions depend on the provider and its CLI.

| Mode | What the agent can do | Example |
| --- | --- | --- |
| **Interview** | Answer from the conversation and enabled sources | Summarize the trade-offs discussed in the call. |
| **Assistant** | Search for and read accessible local files, with read-only access | Find the queue implementation and explain its behavior when empty. |
| **Autonomous** | Run commands and edit files within the granted permissions | Add a regression test for an empty queue and run it. |

Check the project folder and permissions before enabling file access. LasX remembers the selection per provider. A [separate CLI profile](docs/fork/README.md#1-choose-what-the-agent-may-do) can keep the agent's settings separate from your everyday configuration.

## Meeting controls

![Assist menu with Auto-Answer, silence and answer delays, and an area selected for capture](docs/fork/images/sources.png)

- **Assist** uses the current conversation. On Windows, select a window, an application, a display or an area from the arrow beside Assist. Each invocation takes a fresh image while that source is enabled. Select **Stop screenshots** to clear it.
- **Ask** lets you type a question, paste an image or attach a screenshot. Check the attachments before sending. To revisit a previous screenshot after the screen has changed, select its answer in history.
- **Auto-Answer** follows the Assist settings. Adjust the pause and answer delays in the same menu. In **Settings → AI Actions → AI Behavior**, skip routine connection checks or enter one complete phrase to ignore per line.
- **Model controls** change the next request. Reasoning effort and accelerated speeds appear where supported. Faster modes can consume more of a subscription allowance.
- **Overlay** settings control opacity and blur independently. Use the text menus to adjust transcript and answer fonts.

> [!IMPORTANT]
> With Auto-Answer enabled, another speaker's question can trigger a screenshot, a file read or a command within the selected permissions. Turn it off for manual control. Stopping a request does not undo completed edits.

## Keyboard shortcuts

Default Windows bindings during a meeting. Global actions depend on successful registration. You can change them under **Settings → Hotkeys**.

| Shortcut | Action |
| --- | --- |
| `Space` | Start or stop Assist in the focused overlay, outside text fields. |
| `Ctrl+Shift+Space` | Start Assist from another app. Press again to stop, then once more to include a clarification. |
| `Ctrl+Shift+1` through `5` | Optional global actions in order — What to Say, Shorten, Follow-Up, Recap and Ask. |
| `Ctrl+Shift+S` | Capture an image for Ask when the provider and model support it. Press `Enter` in Ask to send. |
| `Ctrl+Shift+H` | Toggle Hide from screen share. Support varies by platform and capture method. |

[All shortcuts and platform notes](docs/user-guide/keyboard-shortcuts.md) · [Meeting layout](docs/user-guide/meeting-layout.md)

## Workspaces and local processing

| Task | Options |
| --- | --- |
| Transcribe a call | Separate local engines such as GigaAM or Parakeet, or a configured cloud provider. [Speech engines](docs/user-guide/ai-providers.md) |
| Refine Russian and English speech | On compatible Windows systems, use GigaAM v4 Streaming and a second pass on CUDA. [Настройка CUDA](docs/fork/CUDA-STT.ru.md) |
| Answer from documents | Add files to the [Library](docs/user-guide/library.md). For local hybrid search, use Ollama with an embedding model such as BGE-M3. [RAG setup](docs/user-guide/rag-context.md) |
| Prepare for a call | Review [workspace chat](docs/user-guide/workspace-chat.md), [talking points](docs/user-guide/talking-points.md) and the [brief](docs/user-guide/live-notes-and-brief.md). |
| Follow up | Review the transcript, [edit speaker labels](docs/user-guide/edit-transcripts.md) and choose what goes into [workspace memory](docs/user-guide/memory.md). |

## Privacy

Local speech recognition processes audio on your device. The answer provider is a separate choice. A remote model can receive transcript excerpts, images, retrieved documents and agent tool results. Review the enabled sources, provider and permissions before each call.

Obtain permission to transcribe, record or share meeting material. Check the rules for your workplace, class or interview. Test screen sharing in your actual meeting app before relying on window exclusion.

## Development

LasX uses Tauri 2, Rust, React and TypeScript. Install the [platform prerequisites](docs/DEVELOPMENT.md#prerequisites) first.

```sh
git clone https://github.com/RedRatInHat/LasX.git
cd LasX
npm ci
npx tauri dev
```

| Check | Command |
| --- | --- |
| Frontend tests | `npm test` |
| TypeScript and production frontend | `npm run build` |
| Rust library tests | `cargo test --lib` in `src-tauri/` |

## Contributing

Start with the [contribution workflow](CONTRIBUTING.md). Fork-specific branding and packaging stay on LasX branches. For upstream work, base each change on its intended target and report the checks performed on that branch.

[User guide](docs/user-guide/README.md) · [Troubleshooting](SUPPORT.md) · [Security reports](SECURITY.md) · [Architecture](docs/ARCHITECTURE.md) · [Translations](docs/contributing-translations.md)

## License and attribution

LasX uses the [MIT license](LICENSE). Original copyright © 2026 Vahid Alizadeh. See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components and their licenses.

[^source]: LasX is based on [NexQ](https://github.com/naxhq/NexQ) by Vahid Alizadeh and [its contributors](https://github.com/naxhq/NexQ/graphs/contributors). RedRatInHat maintains this fork and publishes its own previews.

[^preview]: Preview 1 was published under the NexQ name. Its installer, executable and data directory retain that name. It shares local data with the original app. Back up your data and exit the running app before switching builds.
