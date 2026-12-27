/** English source strings (namespace `worker.`). */
export default {
  'worker.error.orcaCommand': 'Orca could not do this: {detail}',
  'worker.error.orcaCommandMissing': 'The orca command was not found on this computer. Install it from Orca\'s settings.',
  // Status bar
  'worker.status.activeTooltip': 'Active transfers: {running} running, {queued} queued',
  'worker.status.errors_one': 'SFTP · {count} error',
  'worker.status.errors_other': 'SFTP · {count} errors',
  'worker.status.errorsTooltip': 'Some SFTP Commander transfers failed',
  'worker.status.paused_one': 'SFTP · {count} paused',
  'worker.status.paused_other': 'SFTP · {count} paused',
  'worker.status.pausedTooltip': 'SFTP Commander transfers are paused',
  'worker.status.remoteToRemoteTooltip': 'Remote ⇄ remote active: {left} and {right}',
  'worker.status.connectedTooltip': 'Connected to {host} ({online})',
  'worker.status.hostsOnline_one': '{count} host online',
  'worker.status.hostsOnline_other': '{count} hosts online',
  'worker.status.connecting': 'SFTP · connecting...',
  'worker.status.connectingTooltip': 'Connecting to {hosts}',
  'worker.status.online': 'SFTP · {count} online',
  'worker.status.hostsReady_one': '{count} host ready: {hosts}',
  'worker.status.hostsReady_other': '{count} hosts ready: {hosts}',

  // Notification when the transfer queue settles
  'worker.notify.failedTitle': 'SFTP Commander — some transfers failed',
  'worker.notify.doneTitle': 'SFTP Commander — done',
  'worker.notify.failedBody': '{completed}, {failed}.',
  'worker.notify.completed_one': '{count} completed',
  'worker.notify.completed_other': '{count} completed',
  'worker.notify.failed_one': '{count} failed',
  'worker.notify.failed_other': '{count} failed',
  'worker.notify.doneBody_one': '{count} transfer finished successfully.',
  'worker.notify.doneBody_other': '{count} transfers finished successfully.',

  // Palette command results
  'worker.command.connectedTo': 'Connected to {host}',
  'worker.command.disconnected': 'Disconnected',
  'worker.command.status': '{connection} · {active}, {queued}, {paused}, {completed}.',
  'worker.command.active_one': '{count} active',
  'worker.command.active_other': '{count} active',
  'worker.command.queued_one': '{count} queued',
  'worker.command.queued_other': '{count} queued',
  'worker.command.paused_one': '{count} paused',
  'worker.command.paused_other': '{count} paused',
  'worker.command.completed_one': '{count} completed',
  'worker.command.completed_other': '{count} completed',
  'worker.command.pausedAll': 'All SFTP transfers paused.',
  'worker.command.resumedAll': 'Paused SFTP transfers resumed.',
  'worker.command.hostsFound_one': 'Found {count} host in Orca and ~/.ssh/config.',
  'worker.command.hostsFound_other': 'Found {count} hosts in Orca and ~/.ssh/config.',

  // Host source labels
  'worker.hosts.orcaSshConnected': 'Orca SSH · Connected',
  'worker.hosts.orcaSshConnecting': 'Orca SSH · Connecting',
  'worker.hosts.orcaRemote': 'Orca Remote',
  'worker.hosts.orcaRemoteTunnel': 'Orca Remote · SSH tunnel',
  'worker.hosts.orcaRemoteVpn': 'Orca Remote · VPN ({host})',
  'worker.hosts.sshConfig': 'SSH config',
  'worker.hosts.sshConfigWithHost': 'SSH config ({host})',
  'worker.hosts.manual': 'Manual ({user}@{host})',
  'worker.hosts.manualNoUser': 'Manual ({host})',

  // Endpoint name for the local machine in transfers
  'worker.side.local': 'Local',

  // Errors
  'worker.error.hostNotFound': 'Host not found: {hostId}',
  'worker.error.folderMissing': 'Folder does not exist: {path}',
  'worker.error.bookmarkPathMissing': 'A bookmark needs a folder path.',
  'worker.error.bookmarkHostMissing': 'A remote bookmark needs its host.',
  'worker.error.needsSshBinding':
    'The Orca remote server "{name}" needs a user/SSH binding once before SFTP can open.',
  'worker.error.noRemoteHost': 'No remote host connected. Select a host to open the SFTP bridge.',
  'worker.error.sessionDisconnected': 'SFTP session disconnected. Click reconnect to continue.',
  'worker.error.invalidUploadName': 'Invalid file name for upload.',
  'worker.error.uploadSessionInvalid': 'Upload session expired or invalid.',
  'worker.error.uploadSessionNotFound': 'Upload session not found.',
  'worker.error.unsupportedImage': 'Unsupported image format: {name}',
  'worker.error.diffReadFailed': "Couldn't read the files to compare.",
  'worker.error.connectSourceHost': 'Connect to the source host before starting transfers.',
  'worker.error.connectTargetHost': 'Connect to the target host before starting transfers.',
  'worker.error.selectRemoteHost': 'Select at least one remote host to transfer.',
  'worker.error.invalidFolderName': 'Invalid folder name.',
  'worker.error.invalidFileName': 'Invalid file name.',
  'worker.error.invalidNewName': 'Invalid new name.',
  'worker.error.alreadyExists': '"{name}" already exists. Choose another name.',
  'worker.error.originalKeptAs': '“{name}” could not be replaced. The previous file is now at {kept}.',
  'worker.error.renameLeftStaged':
    '"{name}": the temporary name "{path}" was left in place because it may hold your file. Nothing was deleted.',
  'worker.error.noFreeStagingName': 'No free temporary name was found next to "{name}".',
  'worker.error.renameSourceReplaced':
    '"{name}" already exists, and another program created "{source}" again meanwhile. Nothing was replaced; the file you renamed is kept as "{kept}".',
  'worker.error.renameFailed': 'Could not rename "{name}": {reason}',
  'worker.error.toolExited': '{tool} ended with status {code}.',
  'worker.error.renameNotRestored':
    '"{source}" could not be renamed to "{name}", and it could not be put back under its old name either. Nothing was deleted; the file is kept as "{kept}".',
  'worker.error.renameRefusedLeftStaged':
    '"{source}" was not renamed and is back under its old name, but the temporary name "{path}" could not be removed; it is a second name of the same file. Nothing was deleted.',
  'worker.error.renameDoneLeftStaged':
    '"{name}" was renamed, but the temporary name "{path}" could not be removed; it is a second name of the same file. Nothing was deleted.',
  'worker.error.noFreeBackupName': 'No free backup name found for "{name}".',
  'worker.error.unsafeTargetName': 'Refused "{name}": this name would write outside the target folder.',
  'worker.error.plannedEntryChanged': '"{path}" changed since the comparison: compare again.',
  'worker.error.deleteRootBlocked': 'Blocked for safety: deleting "/" is not allowed.',
  'worker.error.deletePathBlocked': 'Blocked for safety for this path: {path}',
  'worker.error.invalidMode': 'Invalid permissions. Use octal format such as 644 or 755.',
  'worker.error.pathIsFolder': 'The selected path is a folder.',
  'worker.error.fileTooLarge': 'File too large ({size} KB > {limit} KB limit).',
  'worker.error.folderInEditor': "A folder can't be opened in the editor.",
  'worker.error.fileTooLargeForEditor': 'File too large for the quick editor ({size} KB > {limit} KB limit).',
  'worker.error.binaryFile': 'This file looks binary. Use "Force open as text" to view it anyway.',

  // SSH connection
  'worker.ssh.timeout': 'Timed out connecting via SSH to "{target}". Check that the VPN/host is reachable.',
  'worker.ssh.spawnFailed': "Couldn't start OpenSSH: {message}",
  'worker.ssh.closedWithCode': 'SSH connection closed (code {code}).',
  'worker.ssh.unknownCode': 'unknown',
  'worker.ssh.commandHandshakeFailed': 'The remote command did not start: the server never confirmed it (no process ID). Nothing was run.',
  'worker.ssh.commandFailed': 'Error running the remote command.',
  'worker.ssh.passwordMissing': 'No password set for "{name}". Edit the host and save the password.',
  'worker.ssh.closedBeforeReady': 'SSH connection closed before it was ready.',
  'worker.ssh.connectionClosed': 'The connection to "{name}" was closed.',
  'worker.ssh.commandExitCode': 'Remote command failed with code {code}.',
  'worker.ssh.openFailed': 'Couldn\'t open SFTP on "{name}".',
  'worker.ssh.hostKeyChanged':
    'The host key of {host} has changed and no longer matches your known_hosts file. Someone may be intercepting the connection (man-in-the-middle attack), so the connection was refused. Check the new key with the server\'s administrator, then update known_hosts.',
  'worker.ssh.hostKeyRevoked': 'The host key of {host} is marked as revoked in your known_hosts file. The connection was refused.',
  'worker.ssh.hostKeyRevokedByFile': 'The host key of {host} is revoked in {file}. The connection was refused.',
  'worker.ssh.revocationUnchecked': 'The revocation list {file} could not be checked, so the host key of {host} was not accepted.',
  'worker.ssh.hostKeyIpMismatch':
    'The host key of {host} matches your known_hosts file, but the key recorded there for its IP address {ip} is different (CheckHostIP yes). Someone may be intercepting the connection (DNS spoofing), so the connection was refused. Check the key with the server\'s administrator, then correct the entry for {ip} in known_hosts.',
  'worker.ssh.hostKeyVerificationFailed': 'The host key of {host} could not be verified, so the connection was refused: {detail}',
  'worker.ssh.hostKeyUnknownStrict':
    'The host key of {host} is not in your known_hosts file, and your SSH configuration (StrictHostKeyChecking yes) does not allow adding new host keys automatically. Run "{command}" once in a terminal, check the fingerprint it shows and confirm it, then connect again.',
  'worker.ssh.hostKeyUnknownNoUserFile':
    'The host key of {host} is not in your global known_hosts files, and your SSH configuration (UserKnownHostsFile none) has no file to record new host keys in, so the connection was refused, as OpenSSH would refuse it. Add the host key to a GlobalKnownHostsFile, or set a UserKnownHostsFile for this host.',

  // Log tail
  'worker.tail.streamClosed': 'Stream closed ({code})',
  'worker.tail.tailExited': 'tail exited ({code})',

  // Compress / extract (also printed to stderr by the shell command)
  'worker.archive.noItems': 'Select at least one file or folder to compress.',
  'worker.archive.invalidItemName': 'Invalid name for compression: "{name}"',
  'worker.archive.invalidArchiveName': 'Invalid archive name.',
  'worker.archive.unsupportedExtension': 'Unsupported extension for extraction: "{name}"',
  'worker.archive.toolMissingOnServer': 'The \'{tool}\' tool is not installed on the server.',
  'worker.archive.toolNotFound': 'The \'{tool}\' tool was not found.',
  'worker.archive.toolMissing': 'The \'{tool}\' tool is not installed.',
  'worker.archive.toolsMissing': 'Neither \'{tool}\' nor \'{alt}\' is installed.',
  'worker.archive.outputIsInput': 'The archive "{name}" would replace one of the items being compressed. Choose another name.',
  'worker.archive.targetExists': '"{name}" already exists and was left unchanged.',
  'worker.archive.targetIsFolder': '"{name}" is a folder and cannot be replaced.',
  'worker.archive.keptInFolder':
    'A folder took the name "{name}" meanwhile; nothing was replaced. The new file was moved into it and is kept as "{path}".',
  'worker.archive.invalidFolderName': 'Invalid folder name: "{name}"',
  'worker.archive.commandFailed': 'The archive command failed.',
  'worker.archive.keptWithErrors': 'Existing files were left unchanged; tar reported the problems above.',
  'worker.archive.cancelled': 'The operation was cancelled.'
}
