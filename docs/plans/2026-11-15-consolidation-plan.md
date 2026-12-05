# Gentlesmith: estado, brechas y plan de mejora

15 de noviembre de 2026, actualizado esa tarde con tus decisiones y sus resultados (sección 7). Preparado durante la noche a partir de tres investigaciones en solo lectura (cambios sin confirmar, preparación para una interfaz visual, estado del arte) más las mediciones y comprobaciones que indico.

Cada afirmación lleva una de estas marcas:

- **[visto]**: lo comprobé yo en esta sesión.
- **[agente]**: lo observó un agente de investigación; yo comprobé una muestra.
- **[fuente]**: lo dice documentación externa consultada hoy.
- **[hipótesis]**: inferencia sin comprobar.

## 1. Lo esencial

1. **Los 48 cambios sin confirmar no son lo último de Codex. Son trabajo vivo más antiguo (julio a 3 de noviembre) que no existe en ninguna rama.** Lo último de Codex no está en el repositorio: vivía solo en `/private/tmp`, que se borra al reiniciar. Ya hay copia segura (sección 2).
2. **Corrijo dos cosas de ayer.** Lo instalado difiere del último commit en seis archivos, no en cuatro, y parte de esa diferencia sí está en el repositorio, en la rama `fix/undo-canonical-workspace`. Además, la nota y los 519 tests de la auditoría describen el árbol de trabajo, no lo instalado. Que el árbol de trabajo y lo instalado han divergido sigue siendo cierto.
3. **El bloqueo del arranque en frío tiene dos partes, y la simulación solo probó una.** Tus archivos reales son salida antigua de Gentlesmith, así que el escaneo acertó al llamarlos "generados"; lo que falta es un camino para adoptarlos, y eso no es pequeño. Aparte hay un defecto pequeño y localizado que puede vetar por error archivos escritos a mano. El caso de un usuario nuevo con archivos propios se simuló después y también se bloquea antes de la vista previa (sección 7).
4. **Para una interfaz tipo lego no estamos preparados, y la razón es la misma que la del punto 3:** falta un modelo de lectura único que una regla, pieza, perfil, destino y región del archivo. Ver e interpretar el harness está a una capa de distancia; enchufar y desenchufar piezas está lejos.
5. **Donde más cojeamos frente al estado del arte es en que Gentlesmith solo sabe emitir prosa siempre cargada.** La práctica actual reparte: hechos permanentes al archivo de instrucciones, procedimientos a skills, reglas por ruta a reglas acotadas, y prohibiciones a hooks y permisos.
6. **Tu propia configuración es el mejor caso de prueba.** `~/.claude/CLAUDE.md` tiene 931 líneas frente a las menos de 200 recomendadas, carga un duplicado de 19 KB, y cada agente lleva una capa personal distinta. La sospecha de que Codex recortaba su archivo global quedó descartada (sección 7).

## 2. Qué son los 48 cambios y dónde está lo último

Respondí a tu pregunta con Engram y el código, sin llamar a Codex: git es la evidencia primaria y sale más barato.

### Mapa de versiones

| Qué | Dónde | Fecha | Relación |
|---|---|---|---|
| `origin/main` `5308a72` | remoto | 12 jun | la rama actual le saca 54 commits |
| `main` `8593f99` | local | 21 jun | la rama actual le saca 20 |
| `HEAD` `d546631`, rama `chore/beta-history-consolidation` | repositorio | 3 nov | base confirmada |
| `fix/undo-canonical-workspace` `70542eb` | repositorio | 5 nov | un commit por delante de `HEAD` |
| `ea60aed`, rama `feat/undo-receipt-handoff` | `/private/tmp/gs-undo-receipt.XprXqvGN/candidate` | 13 nov | **lo aprobado e instalado**; repositorio aparte de 2 commits, sin historia compartida. **[visto]** Equivale a `70542eb` + guía revisada (7 archivos) + el cambio del recibo (5 archivos): los tres árboles tienen los mismos 212 archivos |
| Árbol de trabajo (31 modificados, 17 sin seguimiento) | repositorio | jul a 3 nov | hermano de todo lo anterior |

- **[agente]** Ninguno de los 31 archivos modificados coincide con ninguna rama. Ese contenido solo existe en tu disco.
- **[agente]** No hubo reescritura de historia. La rama se creó para convertir el árbol acumulado en commits revisables, por selección parcial, "conservando todo el trabajo no relacionado" (`odd/tasks/beta-git-consolidation.md`, `odd/tasks/agent-first-mvp.md`).
- **[visto]** `ea60aed` existe en esa carpeta temporal, con el árbol limpio.
- **[agente]** Lo instalado es idéntico byte a byte a `ea60aed`, y difiere de `HEAD` en seis archivos empaquetados, no cuatro como dije: `PROFILE_V1.md`, `README.md`, `bin/distribute.ts`, `bin/guide.ts`, `skills/gentlesmith/references/cli-workflows.md` y `src/application/profile-v1-transaction.ts`.
- **[agente]** El documento de tareas más reciente (hasta la entrada L159, 14 nov) también estaba solo en `/private/tmp`; la copia del repositorio se queda en L111.

### Qué contienen los cambios

| Tema | Archivos principales | Clasificación |
|---|---|---|
| Autoridad de migración de `coach` y retirada de la persona manual de Claude | `src/application/profile-migration.ts` (+1.439 líneas), `bin/coach.ts`, dos tests sin seguimiento | vivo, sin rescatar |
| Síntesis de evaluación, comparación y borrador de perfiles | `harness-assessment.ts`, `profile-draft.ts`, `bin/profile-v1.ts`, tres módulos nuevos sin seguimiento | vivo, sin rescatar |
| Retirada de la migración del runtime antiguo y de escrituras de destinos retirados | `bin/runtime.ts`, `bin/opencode.ts`, dos tests sin seguimiento | vivo, sin rescatar |
| Reescritura de la documentación pública | `README`, `DEMO`, `SETUP`, `ROADMAP` y otros | vivo, de septiembre |
| Entrada del CLI y tests tocados después | `bin/distribute.ts`, `tests/profile-v1.test.ts`, `tests/sync-v1.test.ts`, `PROFILE_V1.md` | **mixto: confirmarlos tal cual haría retroceder a `HEAD`** |
| Benchmarks personales de Jarvis | `docs/benchmarks/**` | retenidos a propósito por privacidad |
| `odd/` | documentos de tareas | fuera de commits de producto a propósito |

### Qué fue lo último de Codex

**[visto en su registro, entradas L152 a L159, 13 y 14 de noviembre]** La segunda opinión de producto, el cambio que expone el recibo exacto de deshacer en JSON (`ea60aed`, 5 archivos, 62 líneas, revisado y aprobado), la comprobación de que Codex lee ese recibo sin adivinar rutas, y la instalación local en ocho rutas. Todo se hizo en carpetas aisladas y el propio registro anota que el repositorio y sus 48 cambios quedaron intactos. Por eso no lo encontrabas ahí.

### Consecuencias para la auditoría técnica de ayer

- **[visto]** La auditoría y `bun test` corrieron sobre el árbol de trabajo: hay 44 archivos de test confirmados y 48 en disco, y se contaron 48. Los cuatro tests sin seguimiento pasaron ayer.
- **[visto]** El hallazgo de los dos motores sigue en pie en los dos árboles. En `HEAD`, `profile-migration.ts` (521 líneas) no usa el motor v1 en absoluto. En el árbol de trabajo (1.926 líneas) la migración ya pasa por v1, pero la retirada de la persona manual sigue en el motor aparte. Rescatar ese trabajo acerca la solución; no la completa.
- Ni `HEAD` solo ni `ea60aed` se han probado ni auditado aquí. El registro de Codex anota 445 tests en verde para `ea60aed` **[registro]**.

### Lo que hice esta noche sin esperarte

Guardé una copia de lo que solo vivía en la carpeta temporal, sin tocar el repositorio:

- `~/.local/state/gentlesmith-backups/20261115-approved-source-preservation/ea60aed-candidate.bundle` (historia completa, verificada con `git bundle verify`)
- `~/.local/state/gentlesmith-backups/20261115-approved-source-preservation/agent-first-mvp.L159.md`

Un aviso: el agente forense ejecutó `git fsck --lost-found`, que creó `.git/lost-found/` dentro del repositorio. Es inofensivo y no toca ningún archivo de trabajo, pero se salió del "solo lectura" que le pedí. No lo he borrado.

### Sin determinar

- Las otras cuatro carpetas de `/private/tmp` **[visto]** no son repositorios git; contienen evidencias y copias (la mayor, 8 MB, es del experimento de OpenCode). No las he copiado.
- Si `HEAD` reimplementó parte del trabajo vivo con otros nombres.

## 3. Ver e interpretar el harness, y la interfaz tipo lego

### Veredicto

| Objetivo | Estado | Por qué |
|---|---|---|
| Ver qué tienes y de dónde sale | A una capa de distancia | Los datos existen repartidos en cinco vistas inconexas; falta unirlas y versionarlas. |
| Enchufar y desenchufar piezas con una interfaz | Lejos | Añadir o quitar una pieza hoy es reescribir un YAML del formato antiguo, sin vista previa, recibo ni deshacer, y el motor v1 rechaza ese formato. |

### Lo que existe y lo que falta [agente, citas sobre `HEAD`]

| Capacidad | ¿Existe? | Brecha |
|---|---|---|
| Inventario (`scan --json`) | Sí | Sin versión de esquema; solo mira siete rutas fijas más dos del directorio actual. |
| Grafo del perfil (`v1 inspect --json`) | Sí, lo más cercano a un modelo de lectura | Se detiene en el perfil: no enlaza con destino ni región. |
| Vista previa (`v1 preview --json`) | Sí | Campos sin versionar; el antes y después no sale como JSON. |
| "¿De dónde sale esta línea?" | No | El renderizador v1 no escribe marcas por pieza (`src/adapters/markdown-managed-block.ts:29-35`). |
| Tamaño, tokens, duplicación | Casi nada | Ni por pieza ni por destino; nada distingue lo siempre cargado de lo que se carga a demanda. |
| Catálogo de piezas | Solo un `CATALOG.md` a mano | No es legible por máquina ni va en el paquete. |
| Motor usable sin el CLI | Parcial | Sin `exports` en `package.json`; la vista previa y la aplicación viven en `bin/distribute.ts`. |
| Servidor, MCP o salida HTML | No | Solo menús de terminal. |

Superficies de un harness que hoy son invisibles para Gentlesmith: `.mcp.json`, `.claude.json`, `settings.local`, `.claude/agents`, `.claude/commands`, `AGENTS.override.md`, las carpetas de agentes de OpenCode y los `AGENTS.md` anidados o de directorios superiores.

### La causa del bloqueo del arranque en frío

- **[visto]** `src/domain/generated-output.ts` marca como generado cualquier archivo que contenga `gentle-ai-overlay:gentlesmith`, `<!-- fragment:` o `agent.gentlesmith-`, esté donde esté.
- **[agente]** Reproducido: el `AGENTS.md` del repositorio, escrito a mano, sale como "generado" porque su línea 58 menciona `agent.gentlesmith-*` en prosa. Después `import` lo rechaza.
- **[agente]** El segundo error ("No AGENTS.md sections found to assimilate") es otro mecanismo: se eliminan todas las regiones gestionadas y luego solo se parte por encabezados `##`. Un archivo cuyo contenido útil esté dentro de un bloque gestionado se queda en cero secciones.
- **[visto]** Tus archivos reales no son un falso positivo: `~/.claude/CLAUDE.md` y `~/AGENTS.md` contienen 13 marcas `<!-- fragment:` y 2 de `gentle-ai-overlay:gentlesmith` cada uno. Son salida del formato antiguo de Gentlesmith.
- Por tanto, la simulación de ayer probó "usuario con salida antigua copiada sin su runtime", y ahí lo que falta es el camino de adopción: sin perfil, sin destino registrado y sin forma de convertir ese archivo en origen editable.
- **Simulado después (sección 7):** el usuario nuevo con archivos escritos a mano llega más lejos, pero la vista previa se bloquea por propiedad del archivo.

Las tres cosas nacen del mismo defecto: la propiedad de un archivo se deduce del texto, porque no hay ningún registro que una un archivo desplegado con el perfil del que salió.

### Sobre "pedírselo a tu propio agente"

Es cierto en parte. Claude Code ya ofrece `/context` y `/usage`, y Codex `/hooks` **[fuente]**. Lo que ningún agente puede darte por sí solo es la vista cruzada: qué ve cada agente a partir del mismo origen. Ese es el hueco de Gentlesmith. El mismo modelo de lectura en JSON sirve al agente (que lo explica en lenguaje natural) y a una interfaz (que lo dibuja); no hay que elegir.

### Qué necesita una interfaz, en orden de dependencia

1. Sacar la orquestación v1 de `bin/distribute.ts` a una API tipada e importable.
2. Un modelo de lectura versionado que una inventario, capacidades, skills, estado y grafo del perfil, con bytes y tokens por elemento.
3. Procedencia en la salida: un mapa de pieza a rango de bytes en el destino. Esto además permite dejar de deducir la propiedad por texto.
4. Un catálogo de piezas y un solo formato de perfil: retirar el formato antiguo, dar a cada pieza hash de contenido, alcance y conflictos.
5. Operaciones por pieza (añadir, quitar, cambiar exposición) que pasen por vista previa, aplicación y deshacer con recibo.

Los pasos 1 a 3 bastan para un visor de solo lectura, que es donde está el valor inmediato. La interfaz lego necesita los cinco.

## 4. Repaso del estado del arte

Consultado hoy. Las páginas de documentación no llevan fecha; uso las versiones que citan como indicio de vigencia. Comprobé yo mismo dos de las fuentes (tamaño de `CLAUDE.md` y límite de Codex).

### Lo que ha cambiado respecto a la foto de 2025

| Práctica | Qué dice la fuente | Fuente |
|---|---|---|
| Tamaño | "Target under 200 lines per CLAUDE.md file. Longer files consume more context and reduce adherence." Los `@import` organizan, no reducen coste. | code.claude.com/docs/en/memory |
| Contenido | Solo lo que el modelo no puede deducir del repositorio. Describir la arquitectura figura como consejo obsoleto. | code.claude.com/docs/en/best-practices |
| Énfasis | El énfasis extra hace que el modelo sobreaplique la regla; conviene dar el motivo. | best-practices; guía de prompting de la plataforma |
| Reglas duras | "If something has to happen every time, make it a hook, a deny rule, or a managed setting." | best-practices |
| Subagentes | Usarlos para proteger contexto figura como obsoleto; su valor es paralelismo, aislar ruido y revisión independiente. | best-practices (con tensión interna con la página de ventana de contexto) |
| Efecto medido | Los archivos de contexto no mejoran en general la tasa de éxito y encarecen la inferencia más de un 20 %. | arxiv.org/abs/2602.11988 (v3, 29 sep 2026; solo el resumen) |
| Skills | Unos 100 tokens de metadatos siempre cargados, cuerpo a demanda; formato común que leen los tres agentes. | agentskills.io/specification |
| Evaluación | `claude plugin eval`: comparación con y sin plugin, tres ejecuciones por caso, umbral para CI; pruebas de activación de skills. | code.claude.com/docs/en/plugin-evals |
| Caché | Editar `CLAUDE.md` a mitad de sesión no aplica hasta `/clear`, `/compact` o reinicio. | code.claude.com/docs/en/prompt-caching |

### Los tres agentes cargan distinto

| Agente | Cómo combina los archivos | Límite |
|---|---|---|
| Claude Code | Concatena todas las capas, de la raíz al directorio actual. Lee `AGENTS.md` de forma nativa, por defecto solo si no hay `CLAUDE.md` en el directorio o por encima; se configura con `instructionFiles`. | Sin tope duro; recomendación de 200 líneas por archivo. |
| Codex | Archivo global y luego uno por directorio, de la raíz del proyecto al actual. | `project_doc_max_bytes`, 32 KiB por defecto, **solo para los archivos de proyecto**, que se recortan al agotarlo. El archivo global no se recorta. |
| OpenCode | Primera coincidencia por categoría, con caída silenciosa a `~/.claude/CLAUDE.md` si no hay `AGENTS.md` global. | No documentado en lo consultado (la página de reglas es de la versión 1). |

El mismo texto de origen produce un contexto efectivo distinto en cada uno. Gentlesmith no modela esto.

### Tu configuración medida contra esas referencias [visto]

| Archivo | Tamaño | Referencia | Observación |
|---|---|---|---|
| `~/.claude/CLAUDE.md` | 931 líneas, 85.688 bytes (~21.000 tokens) | menos de 200 líneas | El 75 % (64.410 bytes) es el orquestador de gentle-ai; tu parte personal son 21.278 bytes. |
| `~/AGENTS.md` | 448 líneas, 19.476 bytes (~4.800 tokens) | — | Contenido íntegro en `CLAUDE.md`. En esta sesión Claude Code cargó los dos, así que esos tokens van duplicados. |
| `~/.codex/AGENTS.md` | 832 líneas, 105.563 bytes | — | El límite de 32 KiB no le aplica (sección 7). Su capa personal son solo 88 líneas, distintas de las de Claude Code. |

**Descartado:** planteé como hipótesis que Codex no leía su archivo global a partir de la línea 336. El código de Codex dice que el límite solo aplica a los archivos de proyecto. No lo uses como argumento.

### Dónde cojeamos más, por orden

1. **Solo emitimos prosa siempre cargada.** No hay forma de enviar una regla a un hook, a un permiso, a una regla por ruta o a una skill.
2. **No hay presupuestos ni avisos.** Nada mide líneas, bytes, duplicación entre destinos o énfasis.
3. **No modelamos la semántica de carga de cada agente.** De ahí sale también el hueco de OpenCode.
4. **No se evalúa si un cambio mejora algo.** El recibo demuestra que el archivo cambió, no que el agente se comporte mejor.
5. **No seguimos los cambios de formato de cada destino.** OpenCode pasó a claves en plural en su versión 2 y Codex movió los perfiles a archivos separados desde la 0.134.0.

Competencia directa en sincronizar reglas entre agentes: rulesync y Ruler **[fuente, confianza media]**. **[hipótesis]** Ninguna ofrece vista previa ligada a hash con recibo y deshacer; no lo investigué. Si se confirma, ahí está la diferencia de Gentlesmith, y conviene no diluirla.

### No verificado

- El artículo de OpenAI sobre "harness engineering" (devolvió 403) y el informe de Chroma sobre degradación de contexto: no cito cifras de ninguno.
- La carga de reglas de OpenCode en su versión 2.
- La lista de herramientas de agents.md no incluye Claude Code, lo que contradice la documentación de Claude Code; probablemente es retraso de la lista.

## 5. Plan propuesto

| Fase | Resultado | Por qué en este orden |
|---|---|---|
| **0. Una sola fuente** | Una rama con `ea60aed` importado y el trabajo vivo rescatado por temas encima. | Cualquier otro cambio hecho antes se hace sobre una base equivocada. |
| **1. Arranque en frío** | Un usuario llega a su primera vista previa, tanto con archivos escritos a mano como con salida antigua. Empieza por simular el caso de archivos a mano, sigue con el camino de "adoptar este archivo" y con sustituir la detección por texto. | Es lo que bloquea la prueba con tu contacto y el piloto. |
| **2. Mapa del harness** | Un comando que devuelve el modelo de lectura versionado, con procedencia, tamaños y avisos de presupuesto (200 líneas, 32 KiB, duplicación, énfasis). | Es la mejora de visibilidad que pides, sirve al agente y a una interfaz, y da valor aunque el usuario nunca aplique nada. |
| **3. Un solo motor y API** | `coach` sobre el motor v1, orquestación fuera de `bin/`, operaciones por pieza. | Requisito de la interfaz lego y de OpenCode. |
| **4. Reparto por tipo y OpenCode** | Emitir skills, reglas acotadas y hooks, además de prosa; adaptador de OpenCode. | Cierra la brecha mayor con el estado del arte. |
| **5. Interfaz** | Primero un visor de solo lectura sobre la fase 2; después el lego sobre la fase 3. | No antes: sin modelo de lectura sería una interfaz sobre texto. |

Criterio de salida de la fase 1: que las dos simulaciones (archivos a mano y copia de tu configuración) terminen con un recibo de deshacer y el archivo idéntico al original. Después, la prueba con tu contacto.

Las fases 1 y 2 comparten raíz (el registro que une archivo desplegado y perfil de origen), así que conviene diseñarlas juntas aunque se entreguen por separado.

## 6. Decisiones tomadas

| Decisión | Tu respuesta | Estado |
|---|---|---|
| Reconciliar la fuente | Sí | Hecho en la rama `consolidation/final`: base importada y verificada, y trabajo sin confirmar rescatado en cinco commits por temas. |
| Comprobar el límite de Codex | Sí | Resuelto por el código de Codex: no recorta el archivo global. |
| `.git/lost-found/` | A mi criterio | Borrado, una vez que el trabajo sin confirmar quedó a salvo bajo `refs/wip/2026-11-15`. |
| Simulación con archivo escrito a mano | Sí | Hecha; se bloquea en la vista previa. |
| Referencia consolidada de tu arnés | Sí | Hecha, fuera del repositorio por contener configuración personal. |
| Este documento en el repositorio | Sí | En `docs/plans/` de la rama de consolidación. |

## 7. Resultados del 15 de noviembre por la tarde

### Fuente única

- **[visto]** Rama `consolidation/final` en un árbol aparte (`../gentlesmith-consolidation`): `d546631` → `70542eb` → guía revisada → recibo de deshacer. El árbol final es `264ae63`, idéntico a `ea60aed` y a lo instalado.
- **[visto]** Sobre esa base: comprobación de tipos limpia y 445 tests en verde, 0 fallos, 44 archivos. Es la primera vez que se prueba aquí lo instalado.
- **[visto]** El trabajo sin confirmar está en un archivo comprimido y en `refs/wip/2026-11-15`. El repositorio original no se ha tocado: sigue con sus 48 cambios.

### Límite de Codex

- **[fuente: código de Codex, rama principal]** `codex-rs/core/src/agents_md_manager.rs` avisa cuando el total supera el límite y añade: "The limit applies only to project files". `agents_md.rs` recorta los archivos de proyecto al agotar el presupuesto.
- La comprobación por comportamiento no pudo hacerse: tu cuenta rechaza el modelo configurado por defecto en Codex, así que hoy ninguna ejecución no interactiva de Codex funciona. La versión instalada es la 0.149.0 y el código consultado es el actual; puede haber diferencias.
- Consecuencia para el modelado: el destino Codex necesita dos presupuestos distintos, global sin tope y proyecto con tope de 32 KiB compartido.

### Simulación con un archivo escrito a mano

Fixture: un archivo real tuyo de abril, anterior a estas herramientas, sin marcas. Evidencia en `~/.local/state/gentlesmith-backups/20261115-pilot-sim/hand-claude-130256`.

- La skill se activó sola y el agente localizó la regla.
- `import` creó un borrador de perfil y `target add claude` registró el destino. Es más lejos de lo que llegó la copia de tu configuración.
- `v1 preview` devolvió `changes: []` y el conflicto `ownership preflight blocked: whole-file-intersection`. No hubo aplicación ni recibo.
- Un artefacto del arnés de prueba: se le denegó editar el borrador, así que la vista previa fue del borrador sin cambios. El bloqueo por propiedad es independiente de eso.

Conclusión: los dos tipos de usuario se paran antes de la primera vista previa útil, por la misma razón. Gentlesmith no sabe tomar posesión de un archivo que ya existe. Esa es la fase 1.

Tu matiz es correcto: tú fuiste ese usuario antes de instalar nada, y ese archivo de abril lo demuestra. Queda como fixture permanente.

### Referencia de tu arnés

Está en `gentlesmith-pilot-sim/golden-harness/`, fuera del repositorio. La capa personal pasa de 448 líneas a 71, con una tabla que justifica el destino de cada una de las 57 secciones, y 17 hallazgos en JSON. No se ha desplegado nada.

Lo que cambia respecto a lo que esperabas: en Claude Code el ahorro es del 31 %, unos 8.000 tokens por sesión, no la mitad. Tres cuartas partes de lo que carga son bloques de gentle-ai.

### Posicionamiento que sale de aquí

El análisis de tu arnés es en sí una función del producto: un diagnóstico que da valor aunque nunca apliques nada.

| Argumento | Evidencia en tu propio arnés |
|---|---|
| "Tu arnés lleva meses creciendo y no sabes qué carga" | 19 KB duplicados en cada sesión de Claude Code. |
| "Tus agentes no se comportan igual y no sabes por qué" | Tres capas personales distintas; a Codex le faltan cinco reglas. |
| "Hay cosas rotas que nadie te avisa" | Una skill sin cabecera en tres carpetas; un modelo que tu cuenta rechaza; dos personas en OpenCode. |
| "Ponlo al día" | 931 líneas frente a menos de 200; reglas duras solo en prosa. |

Los 17 hallazgos de `findings.json` son el criterio de aceptación de la fase 2: Gentlesmith tiene que producirlos por sí solo desde el estado actual.

Sobre los modos de uso que describes: la skill y el MCP para quien edita en lenguaje natural, y la interfaz (empezando por conmutadores en terminal) para ver fotos estáticas y cambiar a mano de forma determinista. Los dos se apoyan en el mismo modelo de lectura, así que la fase 2 sirve a ambos.

### Pendiente

- Revisar los cinco commits del rescate. Sobre la punta: tipos limpios y 515 tests en verde de 527; los 12 que fallan leen `docs/benchmarks`, que sigue fuera del repositorio por privacidad. Con esa carpeta presente pasan los 527.
- Decidir qué hacer con esos 12 tests: fixtures anónimas o dejarlos fuera de la suite por defecto.
- Diseñar la fase 1 (adopción de archivos existentes).
- Arreglar el modelo por defecto de Codex para poder incluirlo en las simulaciones.
- En reserva: repasar la documentación de cada agente destino, incluido Pi, antes de modelar su semántica de carga.
