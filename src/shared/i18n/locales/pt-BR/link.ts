import type en from '../en/link.ts'

/** Brazilian Portuguese strings (namespace `link.`). */
export default {
  'link.show': 'Mostrar no SFTP Commander',
  'link.busy': 'Abrindo no SFTP Commander …',
  'link.openPanel': 'Abra o painel do SFTP Commander para ver.',
  'link.alreadyShown': 'Esta pasta já foi aberta, então os painéis ficam como estão.',
  'link.held': 'Esta aba tem uma nova pasta do agente. Abra-a com o botão.',
  'link.localHost': 'Este computador',
  'link.marked_one': '{count} item marcado',
  'link.marked_other': '{count} itens marcados',
  'link.error.invalid': 'Este link não é válido: {detail}',
  'link.error.whichHost': 'Não dá para saber a que host este link se refere: o host do workspace em foco é desconhecido.',
  'link.error.unknownHost': 'O SFTP Commander não conhece o host “{host}”.',
  'link.error.needsBinding': '{host} precisa primeiro dos dados SSH. Adicione-os no SFTP Commander.',
  'link.error.connect': 'Não foi possível conectar a {host}: {detail}',
  'link.error.noFolder': 'A pasta não existe em {host}: {path}',
  'link.error.notAFolder': 'Não é uma pasta em {host}: {path}',
  'link.error.denied': 'Sem acesso a esta pasta em {host}: {path}',
  'link.error.missingEntries': 'Não encontrado em {path}: {names}',
  'link.error.superseded': 'Os painéis ficam como estão: enquanto isso, outra pasta já foi aberta.'
} satisfies Record<keyof typeof en, string>
