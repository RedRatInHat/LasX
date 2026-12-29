# LasX security reports

LasX handles meeting audio, transcripts, screen captures, local documents and provider credentials. RedRatInHat maintains the fork and distributes its own previews.[^source]

## Report a problem privately

Keep vulnerability details, reproduction steps and logs out of public issues, pull requests and discussions. Check the [LasX Security tab](https://github.com/RedRatInHat/LasX/security) for a private reporting option. If none is available, request a private channel from [RedRatInHat](https://github.com/RedRatInHat) before sharing details.

In a private report, include the LasX release tag or commit, OS version, affected feature, the agent mode and permissions if relevant, the expected behavior and the observed impact. Reproduce the problem with synthetic meeting data. Remove credentials, document contents and personal paths from examples.

If the same problem affects the original application, follow its [private disclosure policy](https://github.com/naxhq/NexQ/blob/main/SECURITY.md).

## Check a preview

Download the package and `SHA256SUMS` from the same [LasX release](https://github.com/RedRatInHat/LasX/releases). Compare the hash for your exact filename. A matching hash checks that the file matches the published bytes. It does not establish who published them.

Preview updates are manual. The original project's signing key and automatic update channel do not authenticate LasX builds. See [Building a LasX preview](docs/fork/DISTRIBUTION.md) for packaging and verification.

[^source]: LasX is a technical fork of [NexQ](https://github.com/naxhq/NexQ). The original project manages its own releases and disclosure process.
