import type en from '../en/link.ts'

/** Spanish strings (namespace `link.`). */
export default {
  'link.show': 'Mostrar en SFTP Commander',
  'link.busy': 'Abriendo en SFTP Commander …',
  'link.openPanel': 'Abre el panel de SFTP Commander para verlo.',
  'link.alreadyShown': 'Esta carpeta ya se abrió, así que los paneles se quedan como están.',
  'link.held': 'Esta pestaña tiene una nueva carpeta del agente. Ábrela con el botón.',
  'link.localHost': 'Este equipo',
  'link.marked_one': '{count} elemento marcado',
  'link.marked_other': '{count} elementos marcados',
  'link.error.invalid': 'Este enlace no es válido: {detail}',
  'link.error.whichHost': 'No se sabe a qué host se refiere este enlace: se desconoce el host del espacio de trabajo enfocado.',
  'link.error.unknownHost': 'SFTP Commander no conoce el host “{host}”.',
  'link.error.needsBinding': '{host} necesita primero los datos SSH. Añádelos en SFTP Commander.',
  'link.error.connect': 'No se pudo conectar con {host}: {detail}',
  'link.error.noFolder': 'No existe la carpeta en {host}: {path}',
  'link.error.notAFolder': 'No es una carpeta en {host}: {path}',
  'link.error.denied': 'Sin acceso a esta carpeta en {host}: {path}',
  'link.error.missingEntries': 'No se encontró en {path}: {names}',
  'link.error.superseded': 'Los paneles se quedan como están: una solicitud posterior ya los movió.'
} satisfies Record<keyof typeof en, string>
