# Changelog

## 0.5.3

### Changed
- New catalog description and a "Why SFTP Commander" section in the README, so the plugin is told apart from SFTP Bridge.
- The README is now available in all four languages of the plugin: English, Deutsch, Español and Português (Brasil).
- Continuous integration: every pull request runs the typecheck, the build (the committed bundles must match the sources), the manifest validation and the full test suite with the Orca CLI, plus the workflow linter.

## 0.5.2

### Security
- Host key settings that your `~/.ssh/config` sets only for a host's alias (`UserKnownHostsFile`, `GlobalKnownHostsFile`, `HostKeyAlias`, `HashKnownHosts`, `StrictHostKeyChecking`, also from `Match` blocks) now apply when the plugin connects to that host's direct or VPN address. Before, a key pinned only for the alias was not checked there, so a foreign key could be accepted as new and receive the password (#7).
  - The ssh2 path checks the key under the alias (as `ssh <alias>` would, by its HostName and Port or its HostKeyAlias) and under the address. A changed or revoked key under either is refused, so keys recorded by earlier versions for the address stay in force.
  - The OpenSSH path reaches the address through the alias with the alias's host key settings, the stricter `StrictHostKeyChecking` of alias and address, and the address's own port.
  - The message for an unknown host under `StrictHostKeyChecking yes` now suggests recording the key through the alias (#9).
- For a non-default port, a key listed under the plain host name (without `[host]:port`) is now accepted as OpenSSH does, and a key revoked there is treated as OpenSSH treats it (#5).
- Your SSH configuration is read anew for every connection attempt, so changes take effect without restarting Orca. Known-hosts paths that contain spaces are read correctly.

### Fixed
- Renaming, choosing a backup name, moving a finished archive into place and extracting a single `.gz` file in "keep existing" mode no longer replace a file that another program creates at the same moment, and a rename no longer loses a version an editor saves at the same moment. Where the file system supports hard links, the step is atomic; on other file systems and for folders the plugin checks and then renames, as before (#1).
- Cancelling a remote job while its command channel is still opening no longer leaves the command running on the server (#2).
- Tests: the BusyBox extract test reports "skipped" when BusyBox is missing and checks the command shape everywhere, the compress-cancel test catches a reintroduced fixed time limit, and the disconnect cleanup test no longer races (#3).
- `package-lock.json` carries the package's own name and version (#4).

## 0.5.1

### Security
- Extracting a tar archive with "keep existing" on a server whose `tar` is BusyBox could run commands from the archive: a member named like an option (for example `--to-command=…`) was read as a `tar` option. Member names now follow `--`, so they are always file names. Local and remote extraction were affected.
- With `UserKnownHostsFile none` in your SSH configuration, the ssh2 path ignored the global known_hosts files and used `~/.ssh/known_hosts` instead, so a key other than the one pinned in `GlobalKnownHostsFile` could be accepted as new and receive the password. Keys are now checked against the global files only, and an unknown host is refused under every `StrictHostKeyChecking` setting, as OpenSSH does when there is no user file to record it in.
- `HostKeyAlias` from your SSH configuration is now respected on the ssh2 path: host keys are looked up and recorded under the alias (without a port), as OpenSSH does.

## 0.5.0

First release as **SFTP Commander**, a continuation of [SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) by Hygor Fragas, with thanks for the groundwork. The code is that of 0.4.1, which equals the upstream PR chain hygorfragas/sftp-bridge#1–#11.

### Changed
- New name and plugin id: `sftp-commander` (published as `iret77.sftp-commander`). It installs next to SFTP Bridge, not over it; saved hosts and settings are not carried over.
- New icon, cover and screenshot.
- Temporary files during atomic saves are named `.<file>.<random>.sftp-commander.tmp`.
- README credits the original project; the LICENSE keeps the original copyright.

## 0.4.1

Brings the fork's main to exactly the code of the upstream PR chain hygorfragas/sftp-bridge#1 → #2 → #3 → #9 → #4 → #7 → #5 → #6 → #8 → #10 → #11. No behaviour changes for users beyond 0.4.0.

### Fixed
- The SFTP request guard now lives in its own module (`src/worker/sftp-request-guard.ts`) and has unit tests.
- Two transfer tests ("pauses mid-download", "streams Remote A -> Remote B") now pause deterministically instead of racing the clock. They used to fail under host load.
- Tests that open SSH connections run with an isolated HOME and a stand-in `ssh` on PATH, so they never touch the real `~/.ssh`.

## 0.4.0

Fork release combining the changes offered upstream in hygorfragas/sftp-bridge#1 to #11.

### Added
- Localization: English, Português (Brasil), Español and Deutsch, following Orca's UI language (#1).
- Archive operations run as cancellable jobs without fixed time limits, with a progress bar and a Cancel action (#10).
- Extracting and compressing ask before overwriting existing files: extract into a new subfolder, keep existing, overwrite or cancel; use another archive name, replace or cancel (#8).

### Fixed
- Security: file names sent by the server can no longer write outside the download target (#2).
- Security: SSH host keys are verified on the ssh2 path. There is no silent fallback after a host-key failure, and the password goes only to real password prompts (#3).
- Your `StrictHostKeyChecking`, `HashKnownHosts` and known_hosts files from `~/.ssh/config` are respected, and usernames are never guessed (no more `root@host` attempts) (#9).
- Rename, new file and backups never overwrite existing files without confirmation (#4).
- Transfer queue:
  - no zero-filled files after cancel and restart, and no double runs after pause and resume;
  - files that grew since the listing are no longer cut off;
  - no endless hang after a disconnect;
  - no worker crash on EPIPE (#7).
- Quick editor:
  - no lost typing during a save, CRLF is kept, and non-UTF-8 files open read-only;
  - saves are atomic and keep permissions (#5).
- Actions after switching a pane's host can no longer hit the wrong server. Finder drops go through the conflict check, and the live tail stops with the panel (#6).
- Stopping the live log viewer also ends `tail -F` on the remote host (#11).
- Integration of the above:
  - the SFTP request guard covers `setstat` and the OpenSSH rename/fsync extensions, and passes their "not supported" errors through;
  - a host-key rejection can no longer race into the ssh2 fallback;
  - tests never touch the real `~/.ssh`.
