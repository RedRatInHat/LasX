# LasX meeting controls

RedRatInHat tests changes together in LasX before proposing individual pull requests upstream.[^source] This guide follows `main`. Check the release notes when using a tagged preview.

[Русский](README.ru.md) · [Provider setup](../user-guide/ai-providers.md#live-agent-modes) · [Keyboard shortcuts](../user-guide/keyboard-shortcuts.md)

[Download a LasX preview](https://github.com/RedRatInHat/LasX/releases) or [build from source](DISTRIBUTION.md). Preview builds share the original app’s data directory. Back up your data before switching. Updates are manual.

## 1. Choose what the agent may do

Open the mode button in the meeting header. **Interview** answers from the conversation and enabled sources. **Assistant** can use Codex to search for local files and inspect them. Its permissions are read-only. **Autonomous** can also run commands and change files. The meeting scenario supplies instructions in all three modes.

![Assistant mode with Ask me and a project folder selector](images/agents.png)

Choose a project directory and a permission level supported by your harness. LasX remembers the mode, folder and permission per provider. It checks previously selected permissions against the current model. If the combination is unavailable, change it in the agent menu. Microphone activation and approvals for individual commands expire with the meeting.

For a separate Codex configuration, turn on **Separate CLI profile**, restart LasX and sign in to that profile if necessary. Its home is the `codex-nexq` directory in the shared application data directory. Project instructions still apply. The setting is available only to harnesses that declare profile support.

## 2. Decide when and what to send

Open the arrow beside **Assist** on Windows. **GigaAM silence** controls how long a pause ends a phrase. **Answer delay** controls the quiet wait for a question without a provider turn signal. The two controls below show an example using 500 ms and 300 ms. The screenshot selection lasts for the current meeting.

![Auto-Answer, both delays and a selected screen area](images/sources.png)

Choose a window, up to three windows from an application, a display or a rectangular area. A click, the Assist shortcut and a confirmed automatic question all use that source. **Stop screenshots** clears the source. You can keep manual Assist while turning off **Auto-Answer**.

**With Auto-Answer on, another speaker can trigger a screenshot, file access or a command with the chosen agent’s permissions.** Images, transcripts, retrieved passages and file contents can reach your model provider. Use an appropriate source and get permission to share the material. Local speech recognition covers the audio stage only.

During a meeting, `Ctrl+Shift+Space` starts Assist from another app. Press again to stop that turn, then once more to include a clarification. In the focused meeting window, use `Space`. Stopping does not roll back an edit. Before dispatch, a newer question can replace capture preparation. A timer reset cannot grant an older question new agent or Library access.

## 3. Choose the next model

![Live model picker with effort and speed options](images/model.png)

Open the model chip next to the actions. **Default** follows the saved preference, including preferred Fast when available. **Profile** indicates inherited speed. **Standard** explicitly requests normal speed even if Codex prefers Fast. Acceleration options appear only when listed for the selected model and can consume more subscription allowance. Once capture begins, changes in this picker apply to the next turn. A provider switch or loss of access can cancel the pending turn.

Open an earlier answer to ask about its screenshot after the screen has changed. Inspect attached images in **Ask** and remove any you do not want to send. A fresh Assist capture and the attachments in Ask are separate choices.

The walkthrough uses a synthetic meeting and example model names. Screen-source controls and the CUDA setup below target Windows. Available models and permissions depend on the installed CLI.

## 4. Local speech and Library

Install GigaAM Streaming in LasX before enabling CUDA. On Windows x64, follow the [CUDA setup](CUDA-STT.ru.md) or run `scripts/setup-gigaam-cuda.ps1` with a dedicated `-Root` and then `-VerifyOnly`. Set `NEXQ_CUDA_STT_HOME` to that root before starting LasX. For each input choose GigaAM Streaming, Russian, 320 ms and Multilingual v2 for the second pass. Streaming uses GigaAM v4. The second pass refines the completed utterance locally.

For a one-time Library import, close all LasX windows and exit the tray process. Use an isolated workspace with General disabled. Pass its ID or `default` for the default isolated workspace, an absolute root and an explicit list of absolute files.

```powershell
$root = Join-Path $HOME "meeting-notes"
$note = Join-Path $root "queue.md"
& .\nexq.exe --index-library default $root $note
```

LasX validates the whole list against the resolved root. It never walks the folder. Names must be unique. A matching copy can be reindexed. Resolve a different file with the same name in Library first. The legacy `--index-interview` entry point requires `NEXQ_LIBRARY_ROOT` and uses the default isolated workspace. Select a local embedding provider in settings before indexing if the documents must stay on the device.

[^source]: LasX is based on [NexQ](https://github.com/naxhq/NexQ) by Vahid Alizadeh and contributors. Preview 1 and some screenshots retain the original name. The executable, environment variables and profile paths keep their existing names for compatibility.
