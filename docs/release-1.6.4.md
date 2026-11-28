# Mamba 1.6.4

- Large TorBox downloads packaged as stored ZIPs are written straight into the game folder while downloading, with every file CRC-checked; no separate extraction pass is needed.
- Fixed installs failing with "EPERM: operation not permitted, rename" when Windows briefly locks freshly extracted files.
- Retry reuses a finished extraction instead of extracting the archive again.
- Download tracking files are no longer copied into installed game folders.

Validation: 255 automated tests pass; two Linux-only tests are skipped on Windows. Streamed ZIP installs were verified with real 7-Zip archives and simulated servers (about 3.4x faster than download-then-extract on an SSD), not with live TorBox transfers.
