---
name: sftp-commander-link
description: Give the user a chat link that opens a folder of this host in SFTP Commander in their Orca, with files already marked. Use in an Orca chat, also on a remote host, when the user wants to see, fetch, upload or compare files, or asks you to open or set a pane in SFTP Commander.
---

# Link to a folder in SFTP Commander

You write a small `.sftpcmd` file on the host you run on and link to it in your answer. When the user clicks the link, SFTP Commander on their computer opens the folder and marks the files. The file can only navigate and mark; the user starts every transfer.

## Steps

1. Find the folder's absolute path, and check that the folder and every file you want marked exist.
2. Write this JSON to `$ORCA_CHAT_SCRATCH_DIR/open.sftpcmd`:

   ```json
   {
     "version": 1,
     "id": "2026-01-31T09:15:42",
     "right": { "path": "/srv/app/logs", "select": ["error.log", "access.log"] }
   }
   ```

3. Link to the file by its absolute path, with the variable expanded, and say what the link shows:

   ```markdown
   [Open the logs in SFTP Commander](/home/me/.config/orca/chat-scratch/1234/open.sftpcmd)
   ```

4. Do not claim that the folder is open. Nothing moves until the user clicks the link or its tab comes to the front, and you get no answer back. After Orca was restarted, the tab may ask the user to press "Show in SFTP Commander" for the first new link.

## Rules

- **Reuse the same file for every link in the chat.** Orca cannot close the tab a link opens; with one file there is one tab. Every link to it shows the newest content, so say so if an earlier link in the chat no longer applies.
- **Never put the file in the repository.** It would show up as a change, and rewriting it could move the panes without a click. Without `ORCA_CHAT_SCRATCH_DIR`, use a file outside the repository that no other chat uses, such as `~/.cache/sftp-commander/<chat topic>.sftpcmd`.
- Do not use `sftpcommander://` links. Orca ignores them.

## Fields

| Field | Meaning |
|---|---|
| `version` | Always `1`. |
| `id` | A string that is new for every link you give, such as the current time. A file whose text was already opened does not open by itself again. |
| `left`, `right` | The panes to move; at least one. Use `right` for a folder on a remote host, `left` together with `"host": "local"` for one on the user's own computer. A pane you leave out stays as it is. |
| `path` | The folder, absolute. |
| `select` | Optional: up to 200 names of files or folders directly in `path`. All must exist. |
| `host` | Optional. Without it: the host of the workspace the user has in focus, normally this chat's. `"local"` is the user's computer. |

Any other field, a missing folder or a missing entry is refused as a whole: the user sees the reason and no pane moves.
