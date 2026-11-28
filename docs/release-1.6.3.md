# Mamba 1.6.3

- Automatic downloads prefer portable releases that run without setup and always use TorBox when it can serve the release; other services are a last resort.
- Automatic downloads speed-test up to three equivalent mirrors and keep the fastest; temporary TorBox test transfers are cleaned up.
- Large files download over 8 parallel, resumable connections, with automatic fallback to a single connection.
- Faster installs: archives are no longer decompressed twice, 7-Zip runs multithreaded, and unarchived releases are hard-linked instead of copied.
- Simplified search header, redesigned game details with media carousel, keyboard shortcuts, remembered window state, and many reliability fixes.

Validation: 249 automated tests pass; two Linux-only tests are skipped on Windows. Download speed improvements were verified with simulated servers, not live TorBox transfers.
