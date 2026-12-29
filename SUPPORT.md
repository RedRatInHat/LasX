# LasX support

Use the [meeting controls guide](docs/fork/README.md) for the features maintained by RedRatInHat.[^source] The [Russian edition](docs/fork/README.ru.md) covers the same workflow.

## Set up a meeting

- [Download a LasX preview](https://github.com/RedRatInHat/LasX/releases) or [build from source](docs/DEVELOPMENT.md).
- [Configure the microphone and system audio](docs/user-guide/audio-setup.md).
- [Choose speech engines and AI providers](docs/user-guide/ai-providers.md).
- [Add documents and set up local search](docs/user-guide/rag-context.md).
- [Check shortcuts](docs/user-guide/keyboard-shortcuts.md) and the [troubleshooting guide](docs/user-guide/troubleshooting.md).

## Report a problem

1. Note your LasX release tag or commit, OS, speech engines, answer provider and active mode.
2. Reproduce the behavior with a short example. Replace private meeting data and documents with synthetic material.
3. If a log is needed, use **Settings → About → Diagnostics**. Inspect every excerpt and screenshot for names, paths, secrets and conversation content before sharing.
4. For a regression in a LasX pull request, use the [relevant discussion on the pull request](https://github.com/RedRatInHat/LasX/pulls). If you have a fix, see [Contributing](CONTRIBUTING.md).

The fork has no separate issue tracker. Only use the original project's [issue tracker](https://github.com/naxhq/NexQ/issues) for problems reproduced there. Search for existing reports first.

## Security

Keep vulnerability details private. Read [Security](SECURITY.md) before sharing a report.

[^source]: LasX is based on [NexQ](https://github.com/naxhq/NexQ). RedRatInHat maintains the fork and its preview builds independently.
