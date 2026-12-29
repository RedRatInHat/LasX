# Contributing to LasX

RedRatInHat uses LasX to integrate changes, test them together and prepare focused pull requests for the original project.[^source]

- **For LasX**, start from `RedRatInHat/LasX:main`. Target the same repository with improvements to the fork, its documentation or packaging.
- **For upstream**, start from the latest upstream `main`. Discuss larger changes with its maintainers first, including anything touching audio capture. Follow the [upstream contribution guide](https://github.com/naxhq/NexQ/blob/main/CONTRIBUTING.md). Keep LasX branding, packaging and unrelated changes out of the patch.
- **For dependent changes**, name the prerequisite branch and rebase after it lands. Compare the diff with the intended base. State which tests ran on your branch and which were performed on a complete LasX build.

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Contents

- [Ways to contribute](#ways-to-contribute)
- [Development setup](#development-setup)
- [Project structure](#project-structure)
- [Coding conventions](#coding-conventions)
- [Testing](#testing)
- [Adding a language to question detection](#adding-a-language-to-question-detection)
- [Commit messages](#commit-messages)
- [Branches and pull requests](#branches-and-pull-requests)
- [How releases work](#how-releases-work)
- [Licensing](#licensing)
- [Getting help](#getting-help)

## Ways to contribute

You do not need to write Rust to help.

- **Report bugs.** Follow the [support guide](SUPPORT.md). Include a reproducible example, your LasX tag or commit, OS and provider.
- **Test on macOS or Linux.** macOS (Apple Silicon) and Linux (x86_64) support are in beta. Real-world reports on different Macs, distributions, desktops (GNOME, KDE, Wayland or X11), audio setups and meeting apps are very valuable.
- **Improve the docs.** The [user guide](docs/user-guide/) and developer docs ([architecture](docs/ARCHITECTURE.md), [development](docs/DEVELOPMENT.md)) always need clearer steps and fresh screenshots.
- **Suggest features.** Describe the problem and a concrete use case. Check for related work before proposing a change.
- **Translate LasX.** Adding a language is a folder of JSON files and one command, and you can send it one screen at a time. See [Adding a language](docs/contributing-translations.md).
- **Teach question detection a language.** Finding a question that has no question mark is a word list per language, written as two text files. See [Adding a language to question detection](#adding-a-language-to-question-detection).
- **Add providers.** New STT languages, translation targets, and STT or LLM providers are well-scoped contributions.
- **Fix issues.** Include a regression test that demonstrates the original failure.
- **Review pull requests.** Trying a branch locally and reporting what you saw is real help.

For a new provider, window or database migration, agree on scope with the maintainers of the target project first.

## Development setup

### Prerequisites

| | Windows 10 / 11 | macOS (Apple Silicon) | Linux (x86_64) |
|---|---|---|---|
| Node.js | 20+ | 20+ | 20+ |
| Rust | stable via [rustup](https://rustup.rs/) | stable via rustup | stable via rustup |
| Platform SDK | [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/) (preinstalled on Windows 11) and the MSVC build tools | Xcode Command Line Tools: `xcode-select --install` | WebKitGTK 4.1, PipeWire and D-Bus development packages ([list](docs/DEVELOPMENT.md#linux-x86_64)) |
| Native build tools | CMake, Ninja and LLVM (needed by whisper.cpp) | CMake: `brew install cmake` | CMake and clang |

On Windows, install the native tools with:

```powershell
winget install --silent Kitware.CMake Ninja-build.Ninja LLVM.LLVM
```

`src-tauri/.cargo/config.toml` points `LIBCLANG_PATH` at `C:\Program Files\LLVM\bin` and uses the Ninja generator, so `cmake` and `ninja` must be on `PATH`. Open a new shell after installing.

See also the official [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

### Run the app

```bash
git clone https://github.com/RedRatInHat/LasX.git
cd LasX
npm ci
npx tauri dev
```

`npx tauri dev` stages ONNX Runtime (`scripts/fetch-onnxruntime.mjs`), starts the Vite dev server on port 5173, compiles the Rust backend and opens the app. Frontend changes hot-reload; Rust changes trigger a rebuild. The first Rust build takes a while because whisper.cpp is compiled from source.

On macOS, run `source scripts/macos-env.sh` once per shell before `npx tauri dev` (it overrides the Windows libclang/CMake defaults). `./build-mac.sh` builds the `.app` and `.dmg` and installs to `/Applications`; run `./build-mac.sh --help` for options.

On Linux, run `source scripts/linux-env.sh` once per shell before `npx tauri dev`. `./build-linux.sh` builds the `.deb`, `.rpm` and AppImage and installs the AppImage for your user; run `./build-linux.sh --help` for options.

More detail, including debugging and log locations, is in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Project structure

```
src/                     React + TypeScript frontend
  launcher/              Main window (900x650): meetings list, details, setup
  overlay/               In-meeting overlay (always on top, transparent)
  settings/              Settings panels
  calllog/               AI Call Log sidebar
  context/               Context Intelligence panel (documents, RAG)
  components/            shadcn/ui primitives and shared components
  stores/                Zustand stores, one per feature domain
  hooks/                 useXxx hooks: side effects and Tauri event listeners
  lib/
    types.ts             All TypeScript types (mirrors Rust structs)
    ipc.ts               Typed invoke() wrappers for every Tauri command
    events.ts            Typed Tauri event listeners
src-tauri/src/           Rust backend
  lib.rs                 Module registration and Tauri setup
  state.rs               AppState: Arc<Mutex<>> manager slots
  commands/              IPC command modules
  audio/                 Mic and system audio capture, VAD, recording
  stt/                   STT providers behind a trait-based router
  llm/                   Streaming LLM providers (cli_agent/ is the Claude CLI provider)
  intelligence/          Prompt assembly, transcript buffer, question detection
  rag/                   Local RAG: chunking, embeddings, FTS, vector search
  translation/           Translation providers, including offline OPUS-MT
  context/               Document loading (PDF, TXT, MD, DOCX)
  db/                    SQLite (rusqlite) and migrations
  credentials/           OS credential store
docs/user-guide/         End-user documentation
website/                 Project website (Astro), deployed to GitHub Pages
```

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how data flows between these pieces.

## Coding conventions

### Keep TypeScript and Rust in sync

- `src/lib/types.ts` is the single source of truth for frontend types and **must mirror the Rust structs exactly**. A mismatched field name or shape breaks IPC serialization silently: no compile error, just missing data at runtime.
- Every Tauri command has a typed wrapper in `src/lib/ipc.ts`. Components call the wrapper, never raw `invoke()`.
- Every backend event has a typed listener in `src/lib/events.ts`.

### Adding a Tauri command

1. Write the command in the right module under `src-tauri/src/commands/`:
   ```rust
   #[command]
   pub async fn my_command(arg: String, state: State<'_, AppState>, app: AppHandle) -> Result<MyResult, String>
   ```
2. Register it in `src-tauri/src/lib.rs` (new command groups must be added there too).
3. Add the types to `src/lib/types.ts` and a wrapper to `src/lib/ipc.ts`.
4. Backend-to-frontend notifications use `app_handle.emit("event_name", payload)` plus a listener in `events.ts`.

### Frontend

- **State:** Zustand stores in `src/stores/`, one per feature domain. Remember there are two windows (launcher and overlay), each with its own store instances; state crosses windows through IPC events.
- **Hooks:** side effects and event subscriptions live in `useXxx` hooks in `src/hooks/`.
- **Styling:** Tailwind CSS, shadcn/ui and the CSS custom properties used for theming. Avoid hard-coded colors.
- **Naming:** camelCase in TypeScript, snake_case in Rust.

### Design principles

LasX aims to feel like a premium instrument: bold, refined, alive. When you touch UI:

1. **Every pixel is intentional.** No leftover defaults.
2. **Motion earns attention.** Animation communicates state, never decorates.
3. **Hierarchy over density.** Size, weight, color and space create layers.
4. **Color with meaning.** Every color communicates something.
5. **Restraint is confidence.**

Please include before/after screenshots for any visual change. The full design context is in [`.impeccable.md`](.impeccable.md).

### Known pitfalls

- **Two-party audio:** "You" (mic) and "Them" (system audio) are independent streams with separate STT providers, mute controls and levels. Changes must handle both.
- **Web Speech hot-swap:** recreating `SpeechRecognition` mid-session breaks the browser API. Stop cleanly before switching.
- **RAG is async:** indexing reports progress via `rag_index_progress` events and must never block the UI thread.
- **Platform code:** gate OS-specific Rust with `#[cfg(target_os = "...")]` and keep Windows, macOS and Linux compiling.

## Testing

Run these before opening a pull request:

```bash
npx tsc --noEmit                 # TypeScript type check
npm test                         # Vitest (jsdom) frontend tests
npm run build                    # tsc + Vite production build
cd src-tauri && cargo test --lib # Rust unit tests
```

CI runs on pull requests to `main` that change more than docs or the website. The Windows job builds and tests the frontend, and the Windows, macOS and Linux jobs run `cargo check` and `cargo test --lib`.

- Add or update tests for behavior you change. Frontend tests live next to the code (`*.test.ts` / `*.test.tsx`); Rust tests are `#[cfg(test)]` modules in the same file.
- For audio, STT and overlay changes, also do a manual smoke test with `npx tauri dev` and describe what you tested in the PR.

## Adding a language to question detection

Each language has a pack in `src-tauri/resources/question-packs/`: `<code>.toml` (question words, interview prompts, tags and the most frequent words of the language) and `<code>.cases.tsv` (at least 30 questions and 30 other sentences, one per line, with `q` or `n` and a tab in front). Copy `_template.toml` and `_template.cases.tsv`, fill them in and run:

```bash
cd src-tauri && cargo test --lib question_packs -- --nocapture
```

The tests check the format and print precision and recall of your pack on its own cases, and a new pack can never change how another language reads its words. No Rust change is needed; the build embeds every pack it finds. The full guide, with the rules for each field, is [Adding a language to question detection](docs/contributing-question-detection.md).

## Commit messages

We use [Conventional Commits](https://www.conventionalcommits.org/). The changelog and the version bump are generated from commit messages, so the format matters.

```
<type>(<optional scope>): <description>
```

| Type | Use for | Version effect |
|---|---|---|
| `feat` | A new user-facing feature | minor (2.24.0 → 2.25.0) |
| `fix` | A bug fix | patch (2.24.0 → 2.24.1) |
| `perf` | A performance improvement | in changelog |
| `refactor` | Code change with no behavior change | none |
| `docs` | Documentation only | none |
| `test` | Adding or fixing tests | none |
| `chore` | Tooling, dependencies, housekeeping | none |
| `ci` | CI configuration | none |
| `style` | Formatting only | none |

A breaking change uses `feat!:` or a `BREAKING CHANGE:` footer and triggers a major bump.

Common scopes: `stt`, `llm`, `claude`, `audio`, `overlay`, `launcher`, `settings`, `intelligence`, `rag`, `context`, `calllog`, `translation`, `meetings`, `db`, `updater`, `tray`, `ui`, `macos`, `linux`, `build`.

```
feat(stt): add Deepgram Nova-3 provider
fix(overlay): window position not persisting between sessions
perf(player): cache waveform layer and cap peaks
docs: add macOS build steps to DEVELOPMENT.md
```

Write the description in the imperative mood and keep commits atomic: one logical change per commit.

## Branches and pull requests

1. **Fork** the repository and create a branch from `main`:
   ```bash
   git checkout -b fix/overlay-position main
   ```
   Name branches `<type>/<short-description>`, for example `feat/czech-stt`, `fix/deepgram-reconnect`, `docs/macos-setup`.
2. **Make your change** with focused, conventional commits.
3. **Run the checks** in [Testing](#testing).
4. **Open a pull request** against `main` and fill in the template. Link the relevant issue if there is one.
5. **Keep it small.** Smaller PRs get reviewed faster. Split refactors from behavior changes.

### Review expectations

- A maintainer will usually respond within a few days. If a week passes without a response, a friendly ping on the PR is welcome.
- CI must pass. Reviewers may ask for changes; push follow-up commits to the same branch rather than opening a new PR.
- A PR may be squash-merged, so give it a title that is itself a valid Conventional Commit message.
- Be patient and kind with each other. Reviews are about the code, never the person.

## How releases work

RedRatInHat publishes [LasX previews](https://github.com/RedRatInHat/LasX/releases) separately. Follow [Building a LasX community preview](docs/fork/DISTRIBUTION.md) for release builds. Keep version bumps, tags and changelog edits out of feature and fix PRs. The original project's release automation belongs to its maintainers.

## Licensing

LasX is distributed under the [MIT license](LICENSE). Preserve the original copyright and permission notice. Include the applicable [third-party notices](THIRD_PARTY_NOTICES.md) with distributions.

## Getting help

See [Support](SUPPORT.md) for setup and bug reports. Use [Security](SECURITY.md) for private vulnerability reporting.

[^source]: LasX is a technical fork of [NexQ](https://github.com/naxhq/NexQ) by Vahid Alizadeh and contributors.
