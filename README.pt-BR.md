# SFTP Commander para Orca

[English](./README.md) · [Deutsch](./README.de.md) · [Español](./README.es.md) · **Português (Brasil)**

**Arquivos locais e remotos, lado a lado na Orca.** O SFTP Commander é um gerenciador de arquivos de dois painéis para seus hosts SSH e Servidores Orca Remotos: navegue, copie, sincronize, edite e acompanhe logs sem sair da IDE.

**[Instalar pelo diretório de plugins da Orca](https://orca.dev/plugins/iret77/sftp-commander)** · [Changelog](./CHANGELOG.md)

![SFTP Commander](./assets/cover.png)

Baseado no **[SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) de [Hygor Fragas](https://github.com/hygorfragas)** — obrigado, Hygor, pelo trabalho de base. Veja os [Créditos](#créditos).

## Visão geral

| **Prévia da sincronização** antes de mover qualquer coisa | **Compare conflitos** antes de sobrescrever |
| --- | --- |
| ![Prévia da sincronização antes de mover qualquer coisa](./assets/screenshot-sync.png) | ![Compare conflitos antes de sobrescrever](./assets/screenshot-conflict.png) |
| **Entregue um arquivo remoto a um agente** | **Acompanhe logs ao vivo** com filtro |
| ![Entregue um arquivo remoto a um agente](./assets/screenshot-agent.png) | ![Acompanhe logs ao vivo com filtro](./assets/screenshot-log.png) |
| **Copie de servidor para servidor** | **Fila de transferências:** pausar, retomar, reordenar |
| ![Copie de servidor para servidor](./assets/screenshot-servers.png) | ![Fila de transferências: pausar, retomar, reordenar](./assets/screenshot.png) |

## Instalação

1. Abra o [SFTP Commander no diretório de plugins](https://orca.dev/plugins/iret77/sftp-commander) e escolha **Open in Orca** e depois **Install**.
2. Abra o **SFTP Commander** na barra lateral direita da Orca. Seus hosts da Orca e os de `~/.ssh/config` já aparecem na lista.

Requer Orca 1.4.248 ou mais recente. O plugin roda com acesso total, porque abre conexões SSH e lê e grava seus arquivos; a Orca pergunta antes de instalar.

## Conexões

Uma só lista para todos os seus hosts:

- **Hosts SSH** configurados na Orca (`orca host list`) e no `~/.ssh/config` (herdando `ProxyJump`, `IdentityFile`, `ssh-agent` e rotas de VPN)
- **Servidores Orca Remotos** (`ssh-tunnel` vinculados automaticamente + servidores pareados via IP de VPN com detecção inteligente e vínculo em 1 clique)
- **Conexões SSH manuais** (chave privada ou usuário/senha salvos no keyring criptografado do SO via `secrets:own`)

## Por que o SFTP Commander

O SFTP Commander nasceu do SFTP Bridge e hoje é um projeto independente, mantido ativamente. Ele oferece:

- **Hosts verificados:** as chaves de host SSH são conferidas com o seu `known_hosts`, respeitando `StrictHostKeyChecking`, `HostKeyAlias`, `UserKnownHostsFile` e os aliases do `~/.ssh/config`, antes de qualquer senha ser enviada.
- **Sem perda silenciosa de dados:** renomear, criar arquivos, backups, extrair e compactar não substituem arquivos existentes sem perguntar, e downloads não conseguem gravar fora da pasta de destino.
- **Uma fila confiável:** pausar, retomar e cancelar funcionam sem arquivos corrompidos ou preenchidos com zeros; cancelar um job remoto encerra o comando no servidor.
- **Seu idioma:** English, Deutsch, Español e Português (Brasil), seguindo o idioma da interface da Orca.

## Recursos

**Controles do Commander.** A partir de 520 px, dois painéis aparecem por padrão, salvo se você escolher abas. Na lista, ↑/↓ move o cursor, Espaço marca itens, Tab troca de painel e Backspace sobe uma pasta. Digite para filtrar e pressione ↓ para voltar à lista. Use os segmentos do caminho e o histórico para navegar.

Pressione `/` na lista e depois **V** (ver), **E** (editar), **C** (copiar), **M** (mover), **N** (nova pasta) ou **X** (excluir). Escape cancela. A barra mostra os atalhos do seu idioma.

Os comandos também têm botões. Copiar, mover e excluir se aplicam às marcas visíveis ou, sem marcas, ao cursor. O clique duplo nunca transfere arquivos. Para mover é preciso um destino livre e links simbólicos não são aceitos. Cada item é copiado e comparado byte a byte antes de excluir os originais. Em caso de interrupção, verifique ambas as pastas.

- **Segue seu workspace do Orca:** ao trocar de workspace no Orca, o painel vai para o host e a pasta desse workspace: um workspace local no painel esquerdo, um em host SSH ou Servidor Orca Remoto no direito. O botão de workspace (ícone de branch) ao lado de Início abre a qualquer momento, nesse painel, a pasta do workspace em foco e troca para o host dele se preciso; no menu da seta, «Abrir automaticamente ao trocar de workspace» liga ou desliga isso em cada painel.
- **Favoritos por host:** a estrela no cabeçalho de cada painel mostra a pasta do workspace ativo, seus favoritos desse host e suas sincronizações salvas; «Favoritar pasta» também está no menu de contexto.
- **Sincronizar pastas com prévia:** «Sincronizar pastas» compara as pastas dos dois painéis por tamanho e data de modificação e mostra o que é novo, alterado ou existe só no destino antes de transferir qualquer coisa. As cópias mantêm a data de modificação da origem, e o que mudou depois da prévia não é sobrescrito nem apagado. As transferências usam a fila normal; apagar arquivos que existem só no destino fica desligado até você ativar. Sincronizações podem ser salvas e repetidas pelos favoritos.
- **Abrir terminal aqui:** abre um terminal no workspace ativo do Orca, via SSH direto na pasta exibida.
- **Passar para um agente:** inicia um agente do Orca no workspace ativo com uma tarefa sobre um arquivo, com as últimas linhas no prompt, o arquivo inteiro como cópia local privada fora do workspace ou só host e caminho. Para um agente em um Remote Orca Server, as últimas linhas vão para um arquivo privado lá, não para o prompt.
- **Local ⇄ Remoto e Remoto A ⇄ Remoto B (multi-sessão):**
  - Abre por padrão em **`Local × Remoto`**, mas ao passar o mouse no cabeçalho de qualquer painel (`LOCAL ⌄` ou `REMOTO ⌄`), você pode trocar a origem para qualquer outro servidor e transferir arquivos diretamente **entre dois servidores remotos** (SSH, Servidor Orca Remoto via VPN/Túnel ou manual, em qualquer direção).
  - Transferências **Remoto ⇄ Remoto** fazem streaming direto em memória (blocos de 64 KB) sem arquivos temporários no disco local, mantendo **pause/resume exato**, **Diff visual** e **backup `.bak`**.
- **Sincronização automática com a Orca + Gerenciador de Conexões:**
  - Hosts e Servidores Orca Remotos já conectados na Orca ficam automaticamente prontos (🟢) no SFTP Commander, com sincronização em segundo plano (detecta novos hosts, reconexões e desconexões automaticamente).
  - Gerenciador dedicado de **Conexões e Hosts SFTP (`🖥️`)** e **Central Rápida (`⚡` / Status Bar)** com barra superior sempre fixa, status real ao vivo (🟢 conectado · 🟡 reconectando · 🔴 desconectado) e indicadores `Esq`/`Dir` dos hosts em uso.
- **Responsividade inteligente (Abas ↔ Menu ↔ Dividido):**
  - **Modo Dividido (`>= 520px`, estilo Electerm):** painéis lado a lado com divisor redimensionável, **Navegação Sincronizada (`🔗 Sync`)**, drag-and-drop entre painéis, **arrastar direto do Finder do macOS** para upload e uma barra de transferências de uma linha com o progresso total, que se expande na lista completa (abre sozinha quando uma transferência falha).
  - **Modo Abas (`< 520px` ou manual):** `Local` | `Remoto` | `Transferências` com badge de status dinâmico; abaixo de `370px` as abas viram um menu dropdown compacto.
- **Persistência completa de sessão:** lembra o host e a pasta de cada painel (dois painéis no mesmo host mantêm cada um a sua pasta), layout, divisor e estado do `Sync` ao sair e voltar ao painel.
- **Segurança máxima contra sobrescrita:** detecção automática de conflitos em uploads, downloads e transferências remoto-a-remoto com **destaque explícito do servidor de destino** (mesmo quando os caminhos são idênticos), **Diff visual linha a linha**, opção **Criar backup `.bak` antes de substituir**, **Renomear e manter ambos** ou **Pular conflitantes**.
- **Fila de Transferências completa:** pausar, iniciar/retomar do byte exato (`.orca-sftp.part`), parar/cancelar, prioridade (`Alta`, `Normal`, `Baixa`), reordenação (`Topo`, `Subir`, `Descer`), velocidade, ETA e item na Status Bar da Orca. O SFTP informa os horários dos arquivos em segundos inteiros: se outro programa substituir um arquivo no servidor durante uma transferência ou pausa por outro do mesmo tamanho e horário, não é possível distingui-lo.
- **Busca recursiva em subpastas (`Subpastas`):** localiza arquivos em diretórios profundos tanto no Local quanto no Remoto (`find`) e abre direto no editor ou preview.
- **Visualizador de Logs ao Vivo (`tail -f`):** acompanhe logs remotos ou locais em streaming com filtro em tempo real, pausa de scroll e quebra de linha.
- **Editor rápido + Preview de Markdown e Imagens:** edite `.md`, `.txt`, `.srt`, `.json`, `.yml`, `.env` e código direto no painel (`⌘S` / `⌘F`), alterne **Editar ↔ Preview** em arquivos Markdown e visualize imagens (`.png`, `.jpg`, `.svg`, `.webp`, `.gif`) com zoom sem precisar baixar.
- **Menu de contexto (botão direito):** enviar/baixar (normal ou prioritário), editar, visualizar imagem, `tail -f`, compactar (`.zip` / `.tar.gz` no servidor ou local), descompactar (`.zip`, `.tar.gz`, `.tgz`, `.tar`, `.tar.bz2`, `.tar.xz`, `.gz`, `.7z`, `.rar`; compactar e descompactar rodam sem limite de tempo e podem ser cancelados), nova pasta, novo arquivo, renomear, copiar caminho, `chmod` e excluir com confirmação.
- **Idiomas:** o painel, as mensagens e as notificações seguem o idioma da interface da Orca — English, Português (Brasil), Español e Deutsch; qualquer outro idioma usa inglês. Os nomes de comandos e configurações nas configurações da Orca ficam em inglês, pois a Orca não traduz manifestos de plugins.

## Controle por agentes (CLI local)

Agentes no computador onde o Orca Desktop está rodando podem apontar um ou ambos os painéis para uma pasta usando `scripts/sftp-commander-ctl.mjs` (Node.js puro, sem dependências; fica na pasta do plugin):

```bash
node scripts/sftp-commander-ctl.mjs hosts --json        # IDs exatos dos hosts
node scripts/sftp-commander-ctl.mjs get --json          # onde os painéis estão
node scripts/sftp-commander-ctl.mjs set --left-host local --left ./build \
  --right-host "$HOST_ID" --right /var/www/app --open --json
```

- `--*-host` é `local` ou um ID de host exato retornado por `hosts`; quando omitido, o painel mantém seu host atual. Nomes e IDs parciais são recusados.
- Cada pasta precisa existir e ser uma pasta; ela é resolvida para seu caminho real. Se o destino de um painel for recusado, nenhum dos dois muda e nenhum painel volta para a pasta inicial.
- `--open` também exibe o painel (`orca plugin open <publisher>.sftp-commander`; a chave é buscada em `orca plugin list`, ou passe `--plugin-key`).
- A CLI conversa com o plugin por um socket Unix privado (`$XDG_RUNTIME_DIR/sftp-commander/control.sock`, senão `~/.config/sftp-commander/control.sock`; pasta `0700`, socket `0600`; `SFTP_COMMANDER_SOCKET` substitui o caminho; a pasta dele deve ser sua e ter o modo `0700`). Não há nenhuma porta TCP.
- Agentes em outro host, como um servidor Orca pareado, não alcançam esse socket; lá a CLI falha com `no_control_socket`. Em vez disso, eles dão a você um link:

## Links do chat de um agente

Um agente em qualquer host onde o Orca possa conversar, inclusive um servidor Orca pareado, pode dar a você um link como «Abrir os logs no SFTP Commander». Clique nele e o SFTP Commander abre esse host e essa pasta com os arquivos já marcados. O link só navega e marca: nunca copia, move ou exclui nada. Se a pasta ou um arquivo não existir, nenhum painel muda e a aba informa o motivo.

Os agentes precisam conhecer o formato, então cada computador ou servidor onde eles rodam precisa do guia uma vez:

- **No SFTP Commander:** abra a central SFTP (⚡ no topo do painel), escolha «Links de agentes» e ative-os para este computador ou um host conectado; não é preciso terminal. Quando você entrega um arquivo a um agente, o diálogo os oferece para o host desse agente. O guia vai para `~/.agents/skills` e para as pastas de skills dos agentes que usam uma própria, como o Claude Code. Um arquivo que você alterou ali nunca é sobrescrito nem removido; os inalterados continuam atualizados depois de uma atualização do plugin.
- **Em um terminal** desse host:

```bash
npx skills add iret77/sftp-commander -g
```

O guia é um único arquivo, [`skills/sftp-commander-link/SKILL.md`](skills/sftp-commander-link/SKILL.md) (em inglês); você também pode colá-lo nas instruções que seus agentes já leem.

- O link aponta para um pequeno arquivo `.sftpcmd` no host do agente, que o Orca abre em uma aba com o SFTP Commander. O Orca não permite que um plugin feche abas, então os agentes reutilizam um arquivo por chat: há uma só aba, e links mais antigos desse chat mostram a pasta mais recente.
- Um link novo abre sua pasta uma vez, quando você clica nele ou sua aba vem para a frente. Depois disso, e quando você só volta ao workspace, os painéis ficam onde estão; «Mostrar no SFTP Commander» na aba abre a pasta.
- Depois que o Orca inicia, recarrega a janela ou o plugin é atualizado, o SFTP Commander não consegue distinguir um clique de uma aba que o Orca restaurou. Em um workspace que já tinha links, o primeiro link novo espera então por esse botão; depois disso, um clique volta a bastar. O mesmo pode acontecer se você clicar em um link novo até dez segundos depois de sair da aba dele.
- O Orca ignora links `sftpcommander://` no chat; por isso é preciso um arquivo.

## Desenvolvimento e Validação

```bash
npm install
npm run build
npm run typecheck
orca plugin test . --json
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
```

As traduções ficam em `src/shared/i18n/locales/<idioma>/`; o inglês (`en`) é o catálogo de origem, e cada outro idioma deve definir as mesmas chaves e placeholders (verificado pelo type checker e por `tests/i18n.test.ts`). Para adicionar um idioma, copie a pasta `en`, traduza-a e registre o idioma em `src/shared/i18n/index.ts`.

## Créditos

O SFTP Commander começou como um fork do [SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) de [Hygor Fragas](https://github.com/hygorfragas), publicado sob a licença MIT. O trabalho dele é a base deste plugin. Muito obrigado por criá-lo e compartilhá-lo como open source.

As primeiras mudanças feitas aqui foram:
- localização (English, Português (Brasil), Español, Deutsch);
- correções de segurança: verificação de host key e proteção contra nomes de arquivo do servidor que escrevem fora da pasta de download;
- correções contra perda de dados: renomear, novo arquivo, backups, salvamento no editor, fila de transferências;
- confirmação antes de descompactar ou compactar sobre arquivos existentes, e tarefas de arquivo canceláveis;
- respeito às configurações de host key e usuário do seu `~/.ssh/config`.

Essas mudanças foram contribuídas ao projeto original como pull requests ([#1–#11](https://github.com/hygorfragas/sftp-bridge/pulls?q=is%3Apr+is%3Amerged)) e fazem parte do [SFTP Bridge 0.4.0](https://github.com/hygorfragas/sftp-bridge/releases/tag/v0.4.0). Desde então, os dois projetos evoluem de forma independente. Os controles do Commander, o acompanhamento do workspace, os favoritos e a sincronização de pastas foram adicionados no SFTP Commander.

## Licença

MIT — consulte [LICENSE](./LICENSE). Trabalho original © Hygor Fragas e os colaboradores do SFTP Bridge.
