# Traceability

## 2026-10-31 — Init + borrador funcional
- Decisiones: Next.js 16 en Vercel; solo email, sin OTP; el plano muestra la mesa, no el asiento.
- Privacidad: almacén `{HMAC(email) → mesa}` con pepper en el servidor; lookup solo en servidor; una única respuesta `not_found` + latencia mínima de 250 ms + límite de peticiones por IP; logs JSON sin datos personales; caducidad automática con `EXPIREAT` en Redis.
- CSP con nonce mediante `proxy.ts` → `cacheComponents`/PPR desactivado (incompatible según la documentación oficial).
- El build avisaba de que el tracing de Turbopack metía todo el proyecto en el bundle (lo que habría incluido `data/private`). Corregido con `turbopackIgnore`, `outputFileTracingExcludes` y `.vercelignore`.
- Plano supuesto: 10 filas × 5 mesas en vertical (legible en móvil) con ruta desde la entrada.
- Generador sintético determinista: 500 asistentes, 5 empresas, dominios `.example`, sorteo simulado.
- Verificado: typecheck, lint y build limpios; E2E con curl (encontrado, desconocido, dominio ajeno, malformado, payload enorme, 429 a la 11.ª petición) y capturas en móvil (390 px).

## 2026-11-01 — Suite de tests
- Vitest 5: 37 tests en 4 ficheros (lib, import, servicio de lookup, integración con el handler `/api/lookup`).
- Refactor para poder testear: inyección de dependencias en `lookupTable`; parseo/validación del CSV extraído a `src/server/seating-import.ts`.
- `@types/node` alineado a ^24 (el scaffold traía ^20 y chocaba con el peer de Vitest; el runtime es Node 24).
- Validado con mutation testing manual: saltarse la lectura del almacén y registrar el email en logs hacen fallar el test correspondiente.

## 2026-11-01 — Producción + QR
- Desplegado en https://mesas-cena-espublico.vercel.app. Verificado en producción: cabeceras de seguridad, CSP con nonce sin violaciones en navegador, rutas privadas 404. `/api/lookup` devuelve 500 genérico: faltan variables de producción/Redis o redeploy (pendiente de Ricardo).
- `scripts/generate-qr.ts` (solo URLs https, corrección de errores H). QR en `print/`, decodificado con jsQR → URL correcta (versión 5).

## 2026-11-01 — Import verificado con rollback
- Riesgo: un import a Redis con el pepper de `.env.local` (desarrollo) "funciona", pero deja producción respondiendo `not_found` a todo sin ningún aviso.
- Solución: `publishSeating` (store inyectado) hace swap atómico conservando `seating:previous`, verifica E2E contra el despliegue real (`createHttpVerifier`, 3 probes del CSV, mensajes sin emails) y hace rollback automático si falla. `APP_URL`/`--verify-url` es obligatorio para redis (solo https, o http en localhost).
- Bug encontrado con los tests: en Zod 4 los `refine` se ejecutan aunque `z.url()` haya fallado → `new URL()` lanzaba. Corregido con `URL.canParse`.
- 59 tests. Mutation testing: quitar la restauración hace fallar 2 tests. Pendiente: probar contra el Redis real cuando estén las credenciales en `.env.local`.

## 2026-11-01 — Credenciales Redis con prefijo
- Producción respondía 500: la base estaba conectada con el *Custom Prefix* `KV_REST_API_TOKEN` (Vercel no deja dejarlo vacío) → las variables se llamaban `KV_REST_API_TOKEN_KV_REST_API_URL`… y `Redis.fromEnv()` no las encontraba.
- Solución: `resolveRedisCredentials` (estándar → Upstash → una única pareja con prefijo; si hay ambigüedad, error) + cliente explícito `new Redis({url, token})` en runtime y en el script. Logs con nombres de variables, nunca valores.
- `lookup.failed` ahora incluye `invalidEnv`, y `serverEnv()` informa de todas las variables inválidas en una sola pasada.
- Verificado contra el Upstash real (PING) con nombres estándar y con prefijo. 69 tests.

## 2026-11-01 — Producción operativa
- Causa final del 500: `SEATING_STORE=memory` en Vercel (el runtime lo rechaza en producción a propósito). También se recreó `EMAIL_HMAC_PEPPER` (salía como "Needs Attention"). Tras redeploy: `200 not_found` uniforme (Redis vacío).
- Lección: los cambios de variables necesitan redeploy, y el diagnóstico más rápido es `lookup.failed.invalidEnv` en los Runtime Logs.
- Región: el ajuste del panel no se aplicaba (seguía `iad1`) → `fra1` fijada en `vercel.ts` (`@vercel/config`).

## 2026-11-01 — Primera importación a producción
- 500 sintéticos importados a Upstash con `"verified":true` (caducan el 2026-11-15). En producción (`fra1`), las mesas coinciden con el CSV (27, 18, 2), funciona la normalización (mayúsculas/espacios), un email desconocido y un dominio ajeno dan `not_found` y la UI móvil muestra el plano sin errores de consola.

## 2026-11-01 — Compañeros de mesa
- Decisión de Ricardo: mostrar nombre, apellidos y empresa de los compañeros, sin verificar el email (riesgo de enumeración aceptado y documentado en CLAUDE.md).
- Formato: `HMAC(email) → {table, tablemates}`, precalculado y sin la propia persona → la consulta sigue siendo una sola lectura, sin oráculo de tiempo. Se aceptan los registros antiguos (número solo) durante la transición.
- El CSV exige first_name/last_name/company, con validación de caracteres de control/bidi y longitudes. El verificador comprueba también el número de compañeros.
- Verificado: 78 tests; mesa 27 de los sintéticos idéntica al CSV en local (API + UI móvil).
- Riesgo operativo detectado: `RATE_LIMIT_PER_MINUTE=10` por IP bloquearía a los asistentes tras el NAT del wifi del local → subir en Vercel (propuesto 120).

## 2026-11-01 — Rediseño de la UI (estética Apple, shadcn/ui)
- shadcn/ui inicializado (radix-nova): Button, Input, Label, Card, Avatar, Badge, Separator y Spinner. El CLI `shadcn` va en devDependencies (solo aporta `shadcn/tailwind.css` al compilar), así `npm audit --omit=dev` = 0. El `cn()` usa clsx + tailwind-merge (`@/lib/utils`) en lugar del paquete `cn` que mete el CLI.
- Formulario: campo único con etiqueta flotante y botón circular con flecha dentro del campo (al estilo del inicio de sesión de Apple ID). El error es discreto y se borra al volver a escribir.
- Resultado: número de mesa en grande, plano en una tarjeta con la ruta que se va dibujando (`pathLength=1`) y compañeros en lista agrupada de iOS con monogramas.
- Invariantes intactos: misma API/Zod; no se usa `style` en línea (comprobado en el DOM). Verificado: 78 tests, build, UI móvil clara/oscura, encontrado/no encontrado.

## 2026-11-01 — Límite de peticiones en producción
- `RATE_LIMIT_PER_MINUTE=120` en Vercel (Production), para que no se bloquee a los asistentes que comparten IP tras el NAT del wifi del local. Comprobado: 15 consultas seguidas desde una IP → 15 `not_found`, ninguna `rate_limited`.
- El proyecto de Vercel pertenece a una cuenta distinta de la que tiene conectado el MCP de Vercel (`gestionatools`): los cambios en Vercel se hacen desde el panel o con la CLI iniciada en la cuenta dueña.

## 2026-11-01 — Prueba de carga (500 consultas simultáneas, una sola IP)
- Simula el peor caso: todo el público en el wifi del local (una IP por el NAT) en el mismo minuto.
- Con 120/min: 120 `200` y 380 `429`. Con `RATE_LIMIT_PER_MINUTE=600` (tras redeploy): 500/500 `200`, total 2,3 s, p50 1,6 s, p99 2,2 s, sin errores.
- Pendiente: volver a 120/min (y redeploy) después de la cena; 600/min solo se justifica durante el evento.

## 2026-11-16 — CSV de RR. HH. para cambios de última hora
- Decisión de Ricardo: RR. HH. prepara el listado y Ricardo lo publica con `seating:import`. Descartados el panel `/admin` en la web pública (metería un token de escritura en el runtime y rompería el mínimo privilegio) y un segundo proyecto de Vercel de administración (coste y plazo).
- El parser acepta el CSV de Excel en español: `;` o `,` detectado por la cabecera, comillas RFC 4180 y filas vacías `;;;;`. Rechaza ficheros que no son UTF-8 (`U+FFFD`), que antes habrían publicado nombres corruptos sin dar error.
- `--dry-run` (`validateSeating`) lista todos los errores (línea + regla, sin valores) sin escribir en ningún almacén. Verificado con los 500 sintéticos: 500/50 sin errores; con `;`, comillas y un email roto → 1 error y exit 1.
- Diseño y plan en `docs/superpowers/`.

## 2026-12-13 — Endurecimiento de seguridad (informe AURA)
- SEC-003: el limitador falla cerrado si `@upstash/ratelimit` agota el `timeout` (la librería devuelve `success: true` sin contar).
- CHG-001/CHG-002 (revisión AURA del cambio): «no disponible» se distingue de «limitado». `allow()` lanza `RateLimiterUnavailableError` (`timeout` o `error`, p. ej. `NOPERM`) y la ruta responde 503 `{status:"error"}`, con el relleno de `MIN_RESPONSE_MS`, en vez del 429 que invitaba a reintentar. Nunca deja pasar la petición. Timeout de 2 s (Redis en fra1). Logs `rate_limit.unavailable` y `lookup.unavailable`, solo con el nombre del error. Tests de rechazo de Redis y de la ruta con timeout o error.
- SEC-004: el cuerpo de `/api/lookup` se lee por streaming con tope `MAX_BODY_BYTES` antes de acumularlo; un `Content-Length` excesivo se rechaza sin leer y el stream se cancela al superar el tope. Respuesta: el `not_found` uniforme.
- SEC-002: sin cambio de código; Vercel sobrescribe `X-Forwarded-For`, así que la clave por IP no es falsificable. Comentario actualizado.
- Verificado: 106 tests, lint y typecheck en verde.

## 2026-12-14 — Seguimiento de la revisión AURA y dependencias
- CHG-003: `MAX_BODY_BYTES` y `MIN_RESPONSE_MS` pasan a `src/lib/lookup-request.ts`; la ruta y los tests los importan (la ruta solo exporta el handler).
- CHG-004/CHG-005: tests del tope en bytes UTF-8 (no caracteres UTF-16), de un carácter de 2 bytes partido entre dos chunks y de `Content-Length` malformado o infradeclarado (`abc`, `-1`, `10`) sobre un stream infinito. Verificado por mutación: volver a contar caracteres o quitar `{ stream: true }` rompe los tests.
- CHG-006: el doble de Redis registra `(script, keys, args)`; se comprueba el prefijo `rl:lookup:` (ACL), que `args[0]` = `perMinute` (orden real de `@upstash/ratelimit`) y el fallback `NOSCRIPT` → `EVAL`.
- CHG-007: ya cubierto en 34a54b8 (ruta con `UpstashRateLimiter` real sobre un Redis colgado y timeout corto → 503 `{status:"error"}`).
- CHG-008: evento `lookup.body_too_large` (warn, solo `requestId` y `limitBytes`); la respuesta sigue siendo el `not_found` uniforme con el relleno de `MIN_RESPONSE_MS`.
- Verificado: 114 tests, lint y typecheck en verde.
- Dependabot: `next`/`eslint-config-next` 16.4.5 (exactos) y lockfile con `cross-spawn` 7.1.2 y `minimatch` 11.0.13/3.1.5; `npm audit --omit=dev` sin vulnerabilidades. Quedan 4 *high* solo en dev vía `@vercel/config` (`zod` anidado y `path-to-regexp`), pendientes porque exigen subir esa dependencia.

## 2026-12-14 — Actualización de dependencias (sustituye a Dependabot #14 y #4)
- Minor/patch (#14): `next`/`eslint-config-next` 16.4.6 y `react`/`react-dom` 19.3.1 (exactos); `@upstash/ratelimit` 2.2.4, `@upstash/redis` 1.41.1, vitest 5.1.2, Tailwind 4.3.5, shadcn 4.24.1 y tipos. `@upstash/ratelimit` 2.2.4 solo usa `EVALSHA` (con fallback `NOSCRIPT` → `EVAL`) si `redis.client.baseUrl` es un host de Upstash; en otro caso llama a `EVAL` directamente. El doble del test expone una URL de Upstash (la ruta de producción) y un test nuevo cubre la ruta `EVAL` directa con el mismo prefijo y límite.
- ESLint 10 (#4) no adoptado: `eslint-plugin-import`, `-jsx-a11y` y `-react` (vía `eslint-config-next` 16.4.6) declaran `eslint` hasta ^9 (`npm ls` → `ELSPROBLEMS invalid: eslint@10.17.0`). No se fuerzan los peers.
- `@vercel/config` 0.16 + `overrides` `@vercel/routing-utils` → `path-to-regexp` 6.3.0: resuelve GHSA-mrhx-c7xc-m3w5 (`zod` anidado) y GHSA-9wv6-86v2-598j. `npm audit` completo: 0 vulnerabilidades.
- TypeScript 7 (Dependabot #3) no adoptado: typescript-eslint 8.75.0 admite `typescript` <6.1.0.
- Producción (2026-12-14): 700 `POST /api/lookup` desde un cliente, cada una con `X-Forwarded-For`/`X-Real-IP`/`X-Vercel-Forwarded-For` falsificados distintos → 91 × 200 y 609 × 429. Vercel ignora esas cabeceras del cliente y el limitador usa la IP real (SEC-002 confirmado no explotable). Límite en producción: 120/min.
- Verificado: 115 tests, lint, typecheck y build en verde.
- Retirar `overrides["@vercel/routing-utils"]["path-to-regexp"]` cuando `@vercel/config` publique un `@vercel/routing-utils` cuyo `path-to-regexp` sea >= 6.2.2 (comprobar con `npm ls path-to-regexp`).
- Revisión de cambios AURA 2026-12-14 (`c7b2f3a..2bc6913`) → *Approve with comments*; CHG-001..004 cerrados en `chore/close-aura-review`:
  - CHG-001: los tests de 503 de la ruta comprueban el `reason` registrado (`timeout`/`error`) y que no hay `lookup.failed`; el doble sin `client.baseUrl` ejercita la ruta `EVAL` directa (comentario corregido).
  - CHG-003: `RATE_LIMIT_TIMEOUT_MS` (2 s) exportado y probado por comportamiento con temporizadores falsos; `rateLimiter()` devuelve `UpstashRateLimiter` con `SEATING_STORE=redis` y el limitador en memoria en otro caso.
  - CHG-004: `@upstash/ratelimit` fijado a `~2.2.4`, porque el cierre ante fallos depende de `reason === "timeout"`.
  - CHG-002: condición de retirada del `override` (punto anterior).
- Riesgo aceptado: el cierre ante fallos del limitador es deliberado. Una caída de Upstash bloquea las consultas (503) en lugar de dejarlas sin límite.
- Dependabot: se ignoran `eslint` >= 10 y `typescript` >= 7 hasta que sus plugins los admitan (ver `.github/dependabot.yml`).
- Verificado: 119 tests, lint, typecheck y build en verde; `npm audit`: 0 vulnerabilidades.
