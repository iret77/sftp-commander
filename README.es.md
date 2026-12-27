# SFTP Commander para Orca

[English](./README.md) · [Deutsch](./README.de.md) · **Español** · [Português (Brasil)](./README.pt-BR.md)

**Archivos locales y remotos, lado a lado en Orca.** SFTP Commander es un gestor de archivos de dos paneles para tus hosts SSH y servidores Orca remotos: explora, copia, sincroniza, edita y sigue registros sin salir del IDE.

**[Instalar desde el directorio de plugins de Orca](https://orca.dev/plugins/iret77/sftp-commander)** · [Changelog](./CHANGELOG.md)

![SFTP Commander](./assets/cover.png)

Basado en **[SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) de [Hygor Fragas](https://github.com/hygorfragas)**: gracias, Hygor, por el trabajo de base. Más en [Créditos](#créditos).

## De un vistazo

| **Vista previa de la sincronización** antes de mover nada | **Compara los conflictos** antes de sobrescribir |
| --- | --- |
| ![Vista previa de la sincronización antes de mover nada](./assets/screenshot-sync.png) | ![Compara los conflictos antes de sobrescribir](./assets/screenshot-conflict.png) |
| **Entrega un archivo remoto a un agente** | **Sigue los registros en vivo** con un filtro |
| ![Entrega un archivo remoto a un agente](./assets/screenshot-agent.png) | ![Sigue los registros en vivo con un filtro](./assets/screenshot-log.png) |
| **Copia de servidor a servidor** | **Cola de transferencias:** pausar, reanudar, reordenar |
| ![Copia de servidor a servidor](./assets/screenshot-servers.png) | ![Cola de transferencias: pausar, reanudar, reordenar](./assets/screenshot.png) |

## Instalación

1. Abre [SFTP Commander en el directorio de plugins](https://orca.dev/plugins/iret77/sftp-commander) y elige **Open in Orca** y después **Install**.
2. Abre **SFTP Commander** en la barra lateral derecha de Orca. Tus hosts de Orca y los de `~/.ssh/config` ya aparecen en la lista.

Requiere Orca 1.4.248 o posterior. El plugin se ejecuta con acceso completo, porque abre conexiones SSH y lee y escribe tus archivos; Orca pregunta antes de instalarlo.

## Conexiones

Una sola lista para todos tus hosts:

- **Hosts SSH** configurados en Orca (`orca host list`) y en `~/.ssh/config` (hereda `ProxyJump`, `IdentityFile`, `ssh-agent` y rutas de VPN)
- **Servidores Orca remotos** (`ssh-tunnel` vinculado automáticamente, además de servidores emparejados por IP de VPN con detección automática y vinculación en un clic)
- **Conexiones SSH manuales** (clave privada o usuario/contraseña guardados en el llavero cifrado del sistema operativo mediante `secrets:own`)

## Por qué SFTP Commander

SFTP Commander nació de SFTP Bridge y hoy es un proyecto independiente con mantenimiento activo. Te ofrece:

- **Hosts verificados:** las claves de host SSH se comprueban contra tu `known_hosts`, respetando `StrictHostKeyChecking`, `HostKeyAlias`, `UserKnownHostsFile` y los alias de `~/.ssh/config`, antes de enviar ninguna contraseña.
- **Sin pérdida silenciosa de datos:** renombrar, crear archivos, copias de seguridad, extraer y comprimir no sustituyen archivos existentes sin preguntar, y las descargas no pueden escribir fuera de su carpeta de destino.
- **Una cola fiable:** pausar, reanudar y cancelar funcionan sin archivos dañados ni rellenos de ceros; cancelar un trabajo remoto detiene su comando en el servidor.
- **Tu idioma:** Español, English, Deutsch y Português (Brasil), según el idioma de la interfaz de Orca.

## Funciones

**Controles de Commander.** A partir de 520 px se muestran dos paneles salvo que elijas pestañas. En la lista, ↑/↓ mueve el cursor, Espacio marca elementos, Tab cambia de panel y Retroceso sube una carpeta. Escribe para filtrar y pulsa ↓ para volver a la lista. La ruta y el historial permiten cambiar de carpeta.

Pulsa `/` en la lista y luego **V** (ver), **E** (editar), **C** (copiar), **M** (mover), **N** (nueva carpeta) o **X** (eliminar). Escape cancela. La barra muestra los atajos de tu idioma.

También puedes pulsar los botones. Copiar, mover y eliminar se aplican a las marcas visibles o, si no hay ninguna, al cursor. El doble clic nunca transfiere archivos. Para mover se requiere un destino libre y se rechazan los enlaces simbólicos. Cada elemento se copia y se compara byte a byte antes de borrar los originales. Si se interrumpe la operación, comprueba ambas carpetas.

- **Sigue tu workspace de Orca:** al cambiar de workspace en Orca, el panel salta al host y la carpeta de ese workspace: uno local en el panel izquierdo, uno en un host SSH o servidor Orca remoto en el derecho. El botón del espacio de trabajo (icono de rama) junto a Inicio abre en ese panel, en cualquier momento, la carpeta del workspace enfocado y cambia a su host si hace falta; en el menú de su flecha, «Abrir automáticamente al cambiar de espacio de trabajo» activa o desactiva el salto en cada panel.
- **Favoritos por host:** la estrella de la cabecera de cada panel muestra la carpeta del workspace activo, tus favoritos de ese host y tus sincronizaciones guardadas; «Añadir carpeta a favoritos» también está en el menú contextual.
- **Sincronizar carpetas con vista previa:** «Sincronizar carpetas» compara las carpetas de ambos paneles por tamaño y fecha de modificación y muestra lo nuevo, lo cambiado y lo que solo está en el destino antes de transferir nada. Las copias conservan la fecha de modificación del origen, y lo que haya cambiado después de la vista previa no se sobrescribe ni se borra. Las transferencias usan la cola normal; borrar los archivos que solo están en el destino queda desactivado hasta que lo actives. Las sincronizaciones se pueden guardar y repetir desde los favoritos.
- **Abrir terminal aquí:** abre un terminal en el workspace activo de Orca, por SSH directamente en la carpeta que estás viendo.
- **Pasar a un agente:** inicia un agente de Orca en el workspace activo con una tarea sobre un archivo, con sus últimas líneas en la tarea, el archivo completo como copia local privada fuera del workspace o solo host y ruta. Para un agente en un Remote Orca Server, las últimas líneas se guardan allí en un archivo privado, no en la tarea.
- **Local ⇄ Remoto y Remoto A ⇄ Remoto B (varias sesiones):**
  - Se abre por defecto como **`Local × Remoto`**; desde la cabecera de cualquier panel (`LOCAL ⌄` o `REMOTO ⌄`) cambias su origen a otro servidor y transfieres archivos directamente **entre dos servidores remotos** (SSH, servidor Orca remoto por VPN/túnel o manual, en ambos sentidos).
  - Las transferencias **Remoto ⇄ Remoto** pasan directamente por memoria (bloques de 64 KB), sin archivos temporales en el disco local, y mantienen **pausa/reanudación exacta**, **diff visual** y **copia de seguridad `.bak`**.
- **Sincronización automática con Orca + gestor de conexiones:**
  - Los hosts y servidores Orca remotos ya conectados en Orca están listos al instante en SFTP Commander (🟢), con sincronización en segundo plano (detecta hosts nuevos, reconecta y desconecta automáticamente).
  - **Gestor propio de conexiones y hosts SFTP (`🖥️`)** y **acceso rápido (`⚡` / barra de estado)** con barra superior siempre fija, estado en vivo (🟢 conectado · 🟡 reconectando · 🔴 desconectado) e indicadores `Izq`/`Der` de los hosts en uso.
- **Diseño adaptable (Pestañas ↔ Menú ↔ Dividido):**
  - **Modo dividido (`>= 520px`, estilo Electerm):** paneles lado a lado con divisor ajustable, **navegación sincronizada (`🔗 Sync`)**, arrastrar y soltar entre paneles, **arrastrar directamente desde el Finder de macOS** para subir, y una barra de transferencias de una línea con el progreso total, que se despliega en la lista completa (se abre sola cuando falla una transferencia).
  - **Modo pestañas (`< 520px` o manual):** `Local` | `Remoto` | `Transferencias` con indicador de estado dinámico; por debajo de `370px` las pestañas se convierten en un menú desplegable compacto.
- **La sesión se conserva:** recuerda el host y la carpeta de cada panel (dos paneles en el mismo host conservan cada uno su propia carpeta), el diseño, el divisor y el estado de `Sync` al salir del panel y volver.
- **Máxima protección contra sobrescrituras:** detección automática de conflictos en subidas, descargas y transferencias entre remotos, con el **servidor de destino claramente resaltado** (incluso con rutas idénticas), **diff visual línea a línea** y las opciones **Crear una copia `.bak` antes de sustituir**, **Renombrar y conservar ambos** u **Omitir los conflictos**.
- **Cola de transferencias completa:** pausar, iniciar/reanudar desde el byte exacto (`.orca-sftp.part`), detener/cancelar, prioridad (alta, normal, baja), reordenar (al principio, subir, bajar), velocidad, tiempo restante y un elemento en la barra de estado de Orca. SFTP indica las horas de los archivos en segundos enteros: si otro programa sustituye un archivo del servidor durante una transferencia o una pausa por otro del mismo tamaño y hora, no se puede distinguir.
- **Búsqueda recursiva en subcarpetas:** encuentra archivos en directorios profundos, local y remotamente (`find`), y los abre directamente en el editor o en la vista previa.
- **Visor de logs en vivo (`tail -f`):** sigue logs remotos o locales mientras se escriben, con filtro en tiempo real, pausa de desplazamiento y ajuste de línea.
- **Editor rápido + vista previa de Markdown e imágenes:** edita `.md`, `.txt`, `.srt`, `.json`, `.yml`, `.env` y código directamente en el panel (`⌘S` / `⌘F`), alterna **Editar ↔ Vista previa** en Markdown y muestra imágenes (`.png`, `.jpg`, `.svg`, `.webp`, `.gif`) con zoom sin descargarlas.
- **Menú contextual (clic derecho):** subir/descargar (normal o con prioridad), editar, ver imagen, `tail -f`, comprimir (`.zip` / `.tar.gz` en el servidor o en local), extraer (`.zip`, `.tar.gz`, `.tgz`, `.tar`, `.tar.bz2`, `.tar.xz`, `.gz`, `.7z`, `.rar`; comprimir y extraer funcionan sin límite de tiempo y se pueden cancelar), nueva carpeta, nuevo archivo, renombrar, copiar ruta, `chmod` y eliminar con confirmación.
- **Idiomas:** el panel, los mensajes y las notificaciones siguen el idioma de la interfaz de Orca: Español, English, Deutsch y Português (Brasil); cualquier otro idioma usa el inglés. Los nombres de comandos y ajustes en la configuración de Orca quedan en inglés, porque Orca no traduce los manifiestos de los plugins.

## Control desde agentes (CLI local)

Los agentes en el equipo donde se ejecuta Orca Desktop pueden apuntar uno o ambos paneles a una carpeta con `scripts/sftp-commander-ctl.mjs` (Node.js puro, sin dependencias; está en la carpeta del plugin):

```bash
node scripts/sftp-commander-ctl.mjs hosts --json        # IDs exactos de host
node scripts/sftp-commander-ctl.mjs get --json          # dónde están los paneles
node scripts/sftp-commander-ctl.mjs set --left-host local --left ./build \
  --right-host "$HOST_ID" --right /var/www/app --open --json
```

- `--*-host` es `local` o un ID de host exacto devuelto por `hosts`; si se omite, el panel conserva su host actual. Los nombres y los IDs parciales se rechazan.
- Cada carpeta debe existir y ser una carpeta; se resuelve a su ruta real. Si se rechaza el destino de un panel, ninguno de los dos se mueve y ningún panel vuelve nunca a la carpeta personal.
- `--open` también muestra el panel (`orca plugin open <publisher>.sftp-commander`; la clave se busca en `orca plugin list`, o bien pásala con `--plugin-key`).
- La CLI se comunica con el plugin mediante un socket Unix privado (`$XDG_RUNTIME_DIR/sftp-commander/control.sock`, si no `~/.config/sftp-commander/control.sock`; carpeta `0700`, socket `0600`; `SFTP_COMMANDER_SOCKET` sobrescribe la ruta; su carpeta debe ser tuya y tener el modo `0700`). No hay ningún puerto TCP.
- Los agentes en otro host, por ejemplo un servidor Orca emparejado, no pueden alcanzar ese socket; allí la CLI falla con `no_control_socket`. En su lugar te dan un enlace:

## Enlaces desde el chat de un agente

Un agente en cualquier host donde Orca pueda chatear, incluido un servidor Orca emparejado, puede darte un enlace como «Abrir los logs en SFTP Commander». Al hacer clic, SFTP Commander abre ese host y esa carpeta con los archivos ya marcados. El enlace solo navega y marca: nunca copia, mueve ni elimina nada. Si falta la carpeta o un archivo, ningún panel se mueve y la pestaña indica el motivo.

Los agentes deben conocer el formato, así que cada equipo o servidor donde se ejecuten necesita la guía una vez:

- **En SFTP Commander:** abre el centro SFTP (⚡ en la parte superior del panel), elige «Enlaces de agentes» y actívalos para este equipo o un host conectado; no hace falta terminal. Cuando entregas un archivo a un agente, el diálogo los ofrece para el host de ese agente. La guía se guarda en `~/.agents/skills` y en las carpetas de skills de los agentes que usan una propia, como Claude Code. Un archivo que hayas modificado allí nunca se sobrescribe ni se quita; los que no has tocado se mantienen al día tras actualizar el plugin.
- **En un terminal** de ese host:

```bash
npx skills add iret77/sftp-commander -g
```

La guía es un solo archivo, [`skills/sftp-commander-link/SKILL.md`](skills/sftp-commander-link/SKILL.md) (en inglés); también puedes pegarla en las instrucciones que tus agentes ya leen.

- El enlace apunta a un pequeño archivo `.sftpcmd` en el host del agente, que Orca abre en una pestaña con SFTP Commander. Orca no permite que un plugin cierre pestañas, así que los agentes reutilizan un archivo por chat: hay una sola pestaña y los enlaces anteriores de ese chat muestran la carpeta más reciente.
- Un enlace nuevo abre su carpeta una vez, al hacer clic en él o cuando su pestaña pasa al frente. Después, y cuando solo vuelves al workspace, los paneles se quedan donde están; «Mostrar en SFTP Commander» en la pestaña abre la carpeta.
- Tras iniciar Orca, recargar su ventana o actualizar el plugin, SFTP Commander no puede distinguir un clic de una pestaña que Orca ha restaurado. En un workspace que ya tenía enlaces, el primer enlace nuevo espera entonces a ese botón; después vuelve a bastar un clic. Lo mismo puede ocurrir si haces clic en un enlace nuevo en los diez segundos siguientes a dejar su pestaña.
- Orca ignora los enlaces `sftpcommander://` en el chat; por eso hace falta un archivo.

## Desarrollo y validación

```bash
npm install
npm run build
npm run typecheck
orca plugin test . --json
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
```

Las traducciones están en `src/shared/i18n/locales/<locale>/`; el inglés (`en`) es el catálogo de origen, y cada idioma debe definir las mismas claves y marcadores (lo comprueban el verificador de tipos y `tests/i18n.test.ts`). Para añadir un idioma, copia la carpeta `en`, tradúcela y registra el idioma en `src/shared/i18n/index.ts`.

## Créditos

SFTP Commander nació como fork de [SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) de [Hygor Fragas](https://github.com/hygorfragas), publicado bajo la licencia MIT. Su trabajo es la base de este plugin. Muchas gracias por crearlo y compartirlo como código abierto.

Los primeros cambios hechos aquí fueron:
- traducciones (English, Español, Deutsch, Português (Brasil));
- correcciones de seguridad: verificación de claves de host y protección contra nombres de archivo enviados por el servidor que escriban fuera de la carpeta de descarga;
- correcciones contra pérdida de datos: renombrar, nuevo archivo, copias de seguridad, guardado en el editor, cola de transferencias;
- confirmación antes de que extraer o comprimir sobrescriba archivos existentes, y trabajos de archivo cancelables;
- respeto de tu configuración de claves de host y usuario en `~/.ssh/config`.

Estos cambios se aportaron al proyecto original como pull requests ([#1–#11](https://github.com/hygorfragas/sftp-bridge/pulls?q=is%3Apr+is%3Amerged)) y forman parte de [SFTP Bridge 0.4.0](https://github.com/hygorfragas/sftp-bridge/releases/tag/v0.4.0). Desde entonces, los dos proyectos se desarrollan de forma independiente. Los controles de Commander, el seguimiento del workspace, los favoritos y la sincronización de carpetas se añadieron en SFTP Commander.

## Licencia

MIT: consulta [LICENSE](./LICENSE). Obra original © Hygor Fragas y los colaboradores de SFTP Bridge.
