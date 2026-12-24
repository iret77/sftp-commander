import type en from '../en/link.ts'

/** German strings (namespace `link.`). */
export default {
  'link.show': 'In SFTP Commander zeigen',
  'link.busy': 'Wird in SFTP Commander geöffnet …',
  'link.openPanel': 'Öffne das Panel von SFTP Commander, um es zu sehen.',
  'link.alreadyShown': 'Dieser Ordner wurde schon geöffnet, deshalb bleiben die Bereiche, wie sie sind.',
  'link.held': 'In diesem Tab wartet ein neuer Ordner vom Agenten. Öffne ihn mit dem Button.',
  'link.localHost': 'Dieser Computer',
  'link.marked_one': '{count} Eintrag markiert',
  'link.marked_other': '{count} Einträge markiert',
  'link.error.invalid': 'Dieser Link ist ungültig: {detail}',
  'link.error.whichHost': 'Unklar, welchen Host dieser Link meint: Der Host des fokussierten Workspace ist unbekannt.',
  'link.error.unknownHost': 'SFTP Commander kennt den Host „{host}“ nicht.',
  'link.error.needsBinding': '{host} braucht zuerst SSH-Angaben. Trage sie in SFTP Commander ein.',
  'link.error.connect': 'Keine Verbindung zu {host}: {detail}',
  'link.error.noFolder': 'Ordner nicht gefunden auf {host}: {path}',
  'link.error.notAFolder': 'Kein Ordner auf {host}: {path}',
  'link.error.denied': 'Kein Zugriff auf diesen Ordner auf {host}: {path}',
  'link.error.missingEntries': 'Nicht gefunden in {path}: {names}',
  'link.error.superseded': 'Die Bereiche bleiben, wie sie sind: Inzwischen wurde schon ein anderer Ordner geöffnet.'
} satisfies Record<keyof typeof en, string>
