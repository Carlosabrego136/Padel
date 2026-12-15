/**
 * Capa de escritura / lógica de negocio del ranking de Pádel Life.
 *
 * Cada función que modifica datos opera dentro de una transacción con actor
 * obligatorio (withTx / withAdminTx) y registra la auditoría correspondiente.
 *
 * Reglas del código:
 *  1. Todo bucle tiene límite de iteraciones.
 *  2. Try/catch explícito, errores registrados, nunca se cuelga.
 *  3. Código completo de producción, sin placeholders.
 *  4. Toda entrada se valida antes de operar.
 *  5. Toda escritura administrativa registra quién, cuándo y qué en audit_log.
 */

import { randomInt } from 'node:crypto';
import { withTx, withAdminTx, query, type Actor, type Tx } from '../db';
import { badRequest, conflict, notFound, forbidden } from '../errors';
import { log, serializeError } from '../log';
import { limpiarTexto, claveJugador, type InscripcionInput, CONFIG_DEFS } from '../validation';
import { limitar } from '../auth';
import { aplicarSemana, aplicarAscenso, type RetoResuelto, type AscensoResuelto } from './engine';
import { evaluarMarcador } from './score';
import { procesarFoto } from '../photo';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_LOOP = 200;

/** Lee una clave de configuración dentro de una transacción. */
async function configVal(tx: Tx, clave: string): Promise<string> {
  const r = await tx.query<{ valor: string }>('SELECT valor FROM configuracion WHERE clave = $1', [clave]);
  if (!r.rows[0]) throw new Error(`Configuración faltante: ${clave}`);
  return r.rows[0].valor;
}

/** Lee varias claves de configuración de un solo golpe. */
async function configVals(tx: Tx, claves: string[]): Promise<Map<string, string>> {
  const r = await tx.query<{ clave: string; valor: string }>(
    'SELECT clave, valor FROM configuracion WHERE clave = ANY($1)',
    [claves],
  );
  return new Map(r.rows.map((row) => [row.clave, row.valor]));
}

function validarUuid(id: string, nombre: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw badRequest(`${nombre} no es un identificador válido`);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Inscripción pública
// ---------------------------------------------------------------------------

export interface ParejaCreada {
  parejaId: string;
  jugador1Id: string;
  jugador2Id: string;
}

export async function registrarPareja(
  data: InscripcionInput,
  foto1: File | null | undefined,
  foto2: File | null | undefined,
  ip: string | null,
): Promise<ParejaCreada> {
  // Rate limit por IP
  if (ip) {
    await limitar(`inscripcion:ip:${ip}`, 10, 3600);
  }

  // Procesar fotos fuera de la transacción (CPU-intensivo)
  const [fotoProc1, fotoProc2] = await Promise.all([
    procesarFoto(foto1, 'jugador 1'),
    procesarFoto(foto2, 'jugador 2'),
  ]);

  const actor: Actor = { id: null, label: 'publico', ip };

  // Claves canónicas de los dos jugadores, calculadas ANTES de crear la pareja: se necesitan
  // para revisar si son los campeones de la temporada anterior (premio: inscripción gratis).
  const clave1 = claveJugador(data.jugador1.nombre);
  const clave2 = claveJugador(data.jugador2.nombre);
  if (clave1.length < 3) throw badRequest('El nombre de jugador 1 es demasiado corto');
  if (clave2.length < 3) throw badRequest('El nombre de jugador 2 es demasiado corto');
  const [claveMenor, claveMayor] = clave1 < clave2 ? [clave1, clave2] : [clave2, clave1];

  return withTx(actor, async (tx) => {
    // Categoría existe
    const catR = await tx.query<{ id: number }>(
      "SELECT id FROM categorias WHERE slug = $1",
      [data.categoria],
    );
    if (!catR.rows[0]) throw badRequest('Categoría no válida');
    const categoriaId = catR.rows[0].id;

    // Premio al campeón: si estos mismos dos jugadores están registrados como campeones de la
    // temporada anterior y aún no han usado el premio, esta inscripción es gratis.
    const campeonR = await tx.query<{ id: string }>(
      `SELECT id FROM campeones_temporada
       WHERE jugador1_clave = $1 AND jugador2_clave = $2 AND NOT usado
       ORDER BY creado_en LIMIT 1 FOR UPDATE`,
      [claveMenor, claveMayor],
    );
    const campeonId = campeonR.rows[0]?.id ?? null;

    // Calcular cuota (0 si aplica el premio al campeón)
    let cuota: number;
    if (campeonId) {
      cuota = 0;
    } else {
      const cfg = await configVals(tx, ['fecha_limite_inscripcion', 'cuota_inicial', 'cuota_tardia']);
      const limite = cfg.get('fecha_limite_inscripcion') ?? '2099-12-31';
      const hoy = new Date().toISOString().slice(0, 10);
      cuota = hoy <= limite
        ? parseInt(cfg.get('cuota_inicial') ?? '200', 10)
        : parseInt(cfg.get('cuota_tardia') ?? '300', 10);
    }

    // Crear pareja
    const parejaR = await tx.query<{ id: string }>(
      `INSERT INTO parejas (categoria_id, telefono_contacto, acepta_publicar, mixta, cuota_por_jugador, premio_campeon)
       VALUES ($1, $2, true, $3, $4, $5)
       RETURNING id`,
      [
        categoriaId,
        data.telefonoContacto,
        data.jugador1.genero !== data.jugador2.genero,
        cuota,
        campeonId !== null,
      ],
    );
    const parejaId = parejaR.rows[0].id;

    // Insertar jugadores
    const insertJugador = async (
      j: { nombre: string; genero: string; telefono?: string },
      foto: Awaited<ReturnType<typeof procesarFoto>>,
      clave: string,
    ): Promise<string> => {
      try {
        const r = await tx.query<{ id: string }>(
          `INSERT INTO jugadores (pareja_id, nombre, clave, genero, telefono, foto, foto_mime)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id`,
          [
            parejaId,
            limpiarTexto(j.nombre),
            clave,
            j.genero,
            j.telefono || null,
            foto?.data ?? null,
            foto?.mime ?? null,
          ],
        );
        return r.rows[0].id;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === '23505') {
          throw conflict(`${limpiarTexto(j.nombre)} ya está inscrito/a en otra pareja activa`);
        }
        throw err;
      }
    };

    const jugador1Id = await insertJugador(data.jugador1, fotoProc1, clave1);
    const jugador2Id = await insertJugador(data.jugador2, fotoProc2, clave2);

    if (campeonId) {
      await tx.query(
        `UPDATE campeones_temporada SET usado = true, usado_en = now(), pareja_nueva_id = $2 WHERE id = $1`,
        [campeonId, parejaId],
      );
    }

    await tx.audit({
      accion: 'inscripcion',
      entidad: 'pareja',
      entidadId: parejaId,
      despues: {
        categoriaId,
        categoria: data.categoria,
        jugador1: data.jugador1.nombre,
        jugador2: data.jugador2.nombre,
        cuota,
        premio_campeon: campeonId !== null,
      },
    });

    return { parejaId, jugador1Id, jugador2Id };
  });
}

// ---------------------------------------------------------------------------
// Admin: Parejas
// ---------------------------------------------------------------------------

export async function aprobarPareja(parejaId: string, pagoConfirmado: boolean, actor: Actor): Promise<void> {
  validarUuid(parejaId, 'pareja');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: string; estado: string; categoria_id: number }>(
      "SELECT id, estado, categoria_id FROM parejas WHERE id = $1 FOR UPDATE",
      [parejaId],
    );
    const pareja = r.rows[0];
    if (!pareja) throw notFound('Pareja no encontrada');
    if (pareja.estado !== 'pendiente') throw conflict(`La pareja ya tiene estado "${pareja.estado}"`);

    // Si el sorteo inicial de la categoría ya se hizo, esta es una inscripción tardía:
    // entra directo al último lugar disponible, tal como lo indica la convocatoria del club.
    // Se bloquea la fila de la categoría para que dos aprobaciones simultáneas no calculen
    // el mismo "último lugar" y choquen entre sí.
    const catR = await tx.query<{ sorteo_realizado: boolean }>(
      "SELECT sorteo_realizado FROM categorias WHERE id = $1 FOR UPDATE",
      [pareja.categoria_id],
    );
    const sorteoHecho = catR.rows[0]?.sorteo_realizado ?? false;

    let posicionNueva: number | null = null;
    if (sorteoHecho) {
      await tx.query('SET CONSTRAINTS parejas_posicion_unica DEFERRED');
      const maxR = await tx.query<{ maxp: number | null }>(
        `SELECT MAX(posicion) AS maxp FROM parejas WHERE categoria_id = $1 AND estado = 'aprobada'`,
        [pareja.categoria_id],
      );
      posicionNueva = (maxR.rows[0]?.maxp ?? 0) + 1;
    }

    await tx.query(
      `UPDATE parejas SET estado = 'aprobada', pago_confirmado = $2, aprobada_en = now(), posicion = $3 WHERE id = $1`,
      [parejaId, pagoConfirmado, posicionNueva],
    );

    await tx.audit({
      accion: 'aprobar_pareja',
      entidad: 'pareja',
      entidadId: parejaId,
      antes: { estado: 'pendiente' },
      despues: {
        estado: 'aprobada',
        pago_confirmado: pagoConfirmado,
        posicion: posicionNueva,
        inscripcion_tardia: sorteoHecho,
      },
    });
  });
}

/**
 * Marca o desmarca manualmente el pago de una pareja. Es independiente de aprobar/
 * rechazar: no cambia el estado, la posición ni nada más del ranking, solo ese campo.
 */
export async function actualizarPagoPareja(
  parejaId: string,
  pagoConfirmado: boolean,
  actor: Actor,
): Promise<void> {
  validarUuid(parejaId, 'pareja');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: string; pago_confirmado: boolean }>(
      "SELECT id, pago_confirmado FROM parejas WHERE id = $1 FOR UPDATE",
      [parejaId],
    );
    const pareja = r.rows[0];
    if (!pareja) throw notFound('Pareja no encontrada');

    await tx.query(`UPDATE parejas SET pago_confirmado = $2 WHERE id = $1`, [parejaId, pagoConfirmado]);

    await tx.audit({
      accion: 'actualizar_pago_pareja',
      entidad: 'pareja',
      entidadId: parejaId,
      antes: { pago_confirmado: pareja.pago_confirmado },
      despues: { pago_confirmado: pagoConfirmado },
    });
  });
}

/**
 * Pausa o reactiva a una pareja para la generación de retos. Una pareja pausada sigue
 * apareciendo normalmente en el ranking público (no cambia su estado ni su posición):
 * solo se le excluye cuando se corre "Generar retos de la semana", para esa jornada.
 */
export async function actualizarPausaPareja(
  parejaId: string,
  pausadaRetos: boolean,
  actor: Actor,
): Promise<void> {
  validarUuid(parejaId, 'pareja');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: string; pausada_retos: boolean }>(
      "SELECT id, pausada_retos FROM parejas WHERE id = $1 FOR UPDATE",
      [parejaId],
    );
    const pareja = r.rows[0];
    if (!pareja) throw notFound('Pareja no encontrada');

    await tx.query(`UPDATE parejas SET pausada_retos = $2 WHERE id = $1`, [parejaId, pausadaRetos]);

    await tx.audit({
      accion: 'actualizar_pausa_pareja',
      entidad: 'pareja',
      entidadId: parejaId,
      antes: { pausada_retos: pareja.pausada_retos },
      despues: { pausada_retos: pausadaRetos },
    });
  });
}

/**
 * Muestra u oculta una categoría en el ranking público. No la elimina ni afecta inscripciones,
 * sorteo, partidos ni nada más: solo controla si aparece en la página pública de Ranking.
 */
export async function setCategoriaOculta(categoriaId: number, oculta: boolean, actor: Actor): Promise<void> {
  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: number; nombre: string; oculta: boolean }>(
      "SELECT id, nombre, oculta FROM categorias WHERE id = $1 FOR UPDATE",
      [categoriaId],
    );
    const categoria = r.rows[0];
    if (!categoria) throw notFound('Categoría no encontrada');

    await tx.query(`UPDATE categorias SET oculta = $2 WHERE id = $1`, [categoriaId, oculta]);

    await tx.audit({
      accion: 'actualizar_oculta_categoria',
      entidad: 'categoria',
      entidadId: String(categoriaId),
      antes: { oculta: categoria.oculta },
      despues: { oculta },
    });
  });
}

/**
 * Sube o reemplaza la foto de un jugador desde el panel admin — por ejemplo cuando
 * el jugador no subió la suya al inscribirse y el club se la agrega manualmente.
 */
export async function actualizarFotoJugador(jugadorId: string, file: File, actor: Actor): Promise<void> {
  validarUuid(jugadorId, 'jugador');
  const foto = await procesarFoto(file, 'jugador');
  if (!foto) throw badRequest('La foto está vacía o no se pudo leer');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: string; nombre: string; tiene_foto: boolean }>(
      "SELECT id, nombre, (foto IS NOT NULL) AS tiene_foto FROM jugadores WHERE id = $1 FOR UPDATE",
      [jugadorId],
    );
    const jugador = r.rows[0];
    if (!jugador) throw notFound('Jugador no encontrado');

    await tx.query(`UPDATE jugadores SET foto = $2, foto_mime = $3 WHERE id = $1`, [
      jugadorId,
      foto.data,
      foto.mime,
    ]);

    await tx.audit({
      accion: 'actualizar_foto_jugador',
      entidad: 'jugador',
      entidadId: jugadorId,
      antes: { tenia_foto: jugador.tiene_foto },
      despues: { tenia_foto: true },
      detalle: jugador.nombre,
    });
  });
}

export async function rechazarPareja(parejaId: string, motivo: string, actor: Actor): Promise<void> {
  validarUuid(parejaId, 'pareja');
  motivo = limpiarTexto(motivo);
  if (motivo.length < 5) throw badRequest('El motivo debe tener al menos 5 caracteres');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: string; estado: string }>(
      "SELECT id, estado FROM parejas WHERE id = $1 FOR UPDATE",
      [parejaId],
    );
    const pareja = r.rows[0];
    if (!pareja) throw notFound('Pareja no encontrada');
    if (pareja.estado !== 'pendiente') throw conflict(`Solo se puede rechazar una pareja pendiente (actual: "${pareja.estado}")`);

    await tx.query(
      `UPDATE parejas SET estado = 'rechazada', motivo_cierre = $2 WHERE id = $1`,
      [parejaId, motivo],
    );
    await tx.query(`UPDATE jugadores SET activo = false WHERE pareja_id = $1`, [parejaId]);

    await tx.audit({
      accion: 'rechazar_pareja',
      entidad: 'pareja',
      entidadId: parejaId,
      antes: { estado: 'pendiente' },
      despues: { estado: 'rechazada', motivo },
    });
  });
}

export async function retirarPareja(parejaId: string, motivo: string, actor: Actor): Promise<void> {
  validarUuid(parejaId, 'pareja');
  motivo = limpiarTexto(motivo);
  if (motivo.length < 5) throw badRequest('El motivo debe tener al menos 5 caracteres');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: string; estado: string; categoria_id: number; posicion: number | null }>(
      "SELECT id, estado, categoria_id, posicion FROM parejas WHERE id = $1 FOR UPDATE",
      [parejaId],
    );
    const pareja = r.rows[0];
    if (!pareja) throw notFound('Pareja no encontrada');
    if (pareja.estado !== 'aprobada') throw conflict(`Solo se puede retirar una pareja aprobada (actual: "${pareja.estado}")`);

    await tx.query("SET CONSTRAINTS parejas_posicion_unica DEFERRED");

    // Quitar posición
    await tx.query(
      `UPDATE parejas SET estado = 'retirada', posicion = NULL, motivo_cierre = $2, retirada_en = now() WHERE id = $1`,
      [parejaId, motivo],
    );
    await tx.query(`UPDATE jugadores SET activo = false WHERE pareja_id = $1`, [parejaId]);

    // Renumerar posiciones (cerrar huecos)
    if (pareja.posicion != null) {
      await renumerarPosiciones(tx, pareja.categoria_id);
    }

    await tx.audit({
      accion: 'retirar_pareja',
      entidad: 'pareja',
      entidadId: parejaId,
      antes: { estado: 'aprobada', posicion: pareja.posicion },
      despues: { estado: 'retirada', motivo },
    });
  });
}

/** Renumera las posiciones de una categoría para que sean 1, 2, 3, … sin huecos. */
async function renumerarPosiciones(tx: Tx, categoriaId: number): Promise<void> {
  await tx.query("SET CONSTRAINTS parejas_posicion_unica DEFERRED");
  const r = await tx.query<{ id: string }>(
    `SELECT id FROM parejas WHERE categoria_id = $1 AND estado = 'aprobada' AND posicion IS NOT NULL ORDER BY posicion`,
    [categoriaId],
  );
  let pos = 0;
  for (const row of r.rows) {
    pos++;
    if (pos > MAX_LOOP) throw new Error('Demasiadas parejas al renumerar posiciones');
    await tx.query(`UPDATE parejas SET posicion = $2 WHERE id = $1`, [row.id, pos]);
  }
}

export async function editarPareja(
  parejaId: string,
  data: {
    telefonoContacto: string;
    jugador1: { nombre: string; genero: string; telefono?: string };
    jugador2: { nombre: string; genero: string; telefono?: string };
  },
  actor: Actor,
): Promise<void> {
  validarUuid(parejaId, 'pareja');

  await withAdminTx(actor, async (tx) => {
    const parejaR = await tx.query<{ id: string; telefono_contacto: string; categoria_id: number }>(
      "SELECT id, telefono_contacto, categoria_id FROM parejas WHERE id = $1 FOR UPDATE",
      [parejaId],
    );
    if (!parejaR.rows[0]) throw notFound('Pareja no encontrada');
    const antes = parejaR.rows[0];

    const jugR = await tx.query<{ id: string; nombre: string; genero: string; telefono: string | null }>(
      `SELECT id, nombre, genero, telefono FROM jugadores WHERE pareja_id = $1 ORDER BY creado_en`,
      [parejaId],
    );
    if (jugR.rows.length !== 2) throw notFound('No se encontraron los 2 jugadores de la pareja');

    const mixta = data.jugador1.genero !== data.jugador2.genero;

    await tx.query(
      `UPDATE parejas SET telefono_contacto = $2, mixta = $3 WHERE id = $1`,
      [parejaId, data.telefonoContacto, mixta],
    );

    const updateJugador = async (
      jugadorId: string,
      j: { nombre: string; genero: string; telefono?: string },
    ) => {
      const clave = claveJugador(j.nombre);
      if (clave.length < 3) throw badRequest('El nombre es demasiado corto');
      try {
        await tx.query(
          `UPDATE jugadores SET nombre = $2, clave = $3, genero = $4, telefono = $5 WHERE id = $1`,
          [jugadorId, limpiarTexto(j.nombre), clave, j.genero, j.telefono || null],
        );
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === '23505') {
          throw conflict(`${limpiarTexto(j.nombre)} ya está inscrito/a en otra pareja activa`);
        }
        throw err;
      }
    };

    await updateJugador(jugR.rows[0].id, data.jugador1);
    await updateJugador(jugR.rows[1].id, data.jugador2);

    await tx.audit({
      accion: 'editar_pareja',
      entidad: 'pareja',
      entidadId: parejaId,
      antes: { telefono: antes.telefono_contacto, j1: jugR.rows[0].nombre, j2: jugR.rows[1].nombre },
      despues: { telefono: data.telefonoContacto, j1: data.jugador1.nombre, j2: data.jugador2.nombre },
    });
  });
}

export async function eliminarPareja(parejaId: string, motivo: string, actor: Actor): Promise<void> {
  validarUuid(parejaId, 'pareja');
  motivo = limpiarTexto(motivo);
  if (motivo.length < 5) throw badRequest('El motivo debe tener al menos 5 caracteres');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{
      id: string; estado: string; es_demo: boolean; categoria_id: number;
      posicion: number | null; telefono_contacto: string;
    }>(
      "SELECT id, estado, es_demo, categoria_id, posicion, telefono_contacto FROM parejas WHERE id = $1 FOR UPDATE",
      [parejaId],
    );
    const pareja = r.rows[0];
    if (!pareja) throw notFound('Pareja no encontrada');
    if (pareja.estado !== 'pendiente' && pareja.estado !== 'retirada' && !pareja.es_demo) {
      throw forbidden('Solo se pueden eliminar parejas pendientes, retiradas o de demostración. Usa retirar para parejas aprobadas.');
    }

    // Capturar datos de jugadores antes de borrar
    const jugR = await tx.query<{ nombre: string; clave: string }>(
      `SELECT nombre, clave FROM jugadores WHERE pareja_id = $1`,
      [parejaId],
    );

    await tx.query("SET CONSTRAINTS parejas_posicion_unica DEFERRED");

    // DELETE CASCADE borra jugadores también
    await tx.query(`DELETE FROM parejas WHERE id = $1`, [parejaId]);

    // Renumerar si tenía posición
    if (pareja.posicion != null) {
      await renumerarPosiciones(tx, pareja.categoria_id);
    }

    await tx.audit({
      accion: 'eliminar_pareja',
      entidad: 'pareja',
      entidadId: parejaId,
      antes: {
        estado: pareja.estado,
        es_demo: pareja.es_demo,
        jugadores: jugR.rows.map((j) => j.nombre),
      },
      detalle: motivo,
    });
  });
}

// ---------------------------------------------------------------------------
// Reinicio de temporada
// ---------------------------------------------------------------------------

export interface ResultadoReinicioTemporada {
  parejasRetiradas: number;
  categoriasLiberadas: number;
}

/**
 * Cierra la temporada actual para dejar el ranking listo para una nueva, SIN borrar nada:
 *  1. Retira (archiva) todas las parejas pendientes o aprobadas: dejan de aparecer en el
 *     ranking público, pero su historial, partidos y auditoría quedan intactos para consulta.
 *  2. Libera el sorteo de todas las categorías, para que se pueda volver a sortear cuando
 *     arranque la nueva temporada.
 * Las fechas (inicio, fin, pausa, fecha límite de inscripción) NO se tocan aquí: se actualizan
 * por separado desde Configuración, lo cual ya regenera las jornadas automáticamente.
 * No borra nada: todo queda archivado y disponible en el historial.
 */
export async function reiniciarTemporada(actor: Actor): Promise<ResultadoReinicioTemporada> {
  return withAdminTx(actor, async (tx) => {
    const parejasR = await tx.query<{ id: string }>(
      `SELECT id FROM parejas WHERE estado IN ('pendiente', 'aprobada')`,
    );
    const ids = parejasR.rows.map((r) => r.id);

    if (ids.length > MAX_LOOP * 5) {
      throw new Error('Demasiadas parejas para reiniciar la temporada de una sola vez');
    }

    if (ids.length > 0) {
      await tx.query(
        `UPDATE parejas
         SET estado = 'retirada', posicion = NULL, retirada_en = now(),
             motivo_cierre = 'Fin de temporada (reinicio para la siguiente)'
         WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      await tx.query(
        `UPDATE jugadores SET activo = false WHERE pareja_id = ANY($1::uuid[])`,
        [ids],
      );
    }

    const catR = await tx.query<{ id: number }>(
      `UPDATE categorias SET sorteo_realizado = false, sorteo_en = NULL
       WHERE sorteo_realizado = true
       RETURNING id`,
    );

    await tx.audit({
      accion: 'reiniciar_temporada',
      entidad: 'temporada',
      entidadId: null,
      despues: { parejasRetiradas: ids.length, categoriasLiberadas: catR.rows.length },
    });

    return { parejasRetiradas: ids.length, categoriasLiberadas: catR.rows.length };
  });
}

// ---------------------------------------------------------------------------
// Sorteo
// ---------------------------------------------------------------------------

export async function realizarSorteo(categoriaId: number, actor: Actor): Promise<string[]> {
  if (!Number.isInteger(categoriaId) || categoriaId < 1 || categoriaId > 6) {
    throw badRequest('Categoría no válida');
  }

  return withAdminTx(actor, async (tx) => {
    // Verificar categoría
    const catR = await tx.query<{ id: number; sorteo_realizado: boolean; nombre: string }>(
      "SELECT id, sorteo_realizado, nombre FROM categorias WHERE id = $1 FOR UPDATE",
      [categoriaId],
    );
    const cat = catR.rows[0];
    if (!cat) throw notFound('Categoría no encontrada');
    if (cat.sorteo_realizado) throw conflict('El sorteo ya fue realizado para esta categoría');

    // Obtener parejas aprobadas sin posición
    const parejasR = await tx.query<{ id: string }>(
      `SELECT id FROM parejas WHERE categoria_id = $1 AND estado = 'aprobada' AND posicion IS NULL ORDER BY creada_en`,
      [categoriaId],
    );
    if (parejasR.rows.length === 0) throw badRequest('No hay parejas aprobadas para sortear');

    // Fisher-Yates con crypto.randomInt
    const ids = parejasR.rows.map((r) => r.id);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = randomInt(0, i + 1);
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }

    await tx.query("SET CONSTRAINTS parejas_posicion_unica DEFERRED");

    // Obtener posición máxima existente (para agregar después de las ya posicionadas)
    const maxR = await tx.query<{ maxp: number | null }>(
      `SELECT MAX(posicion) AS maxp FROM parejas WHERE categoria_id = $1 AND estado = 'aprobada'`,
      [categoriaId],
    );
    let pos = maxR.rows[0]?.maxp ?? 0;

    for (let i = 0; i < ids.length; i++) {
      if (i >= MAX_LOOP) throw new Error('Demasiadas parejas en el sorteo');
      pos++;
      await tx.query(`UPDATE parejas SET posicion = $2 WHERE id = $1`, [ids[i], pos]);
    }

    await tx.query(
      `UPDATE categorias SET sorteo_realizado = true, sorteo_en = now() WHERE id = $1`,
      [categoriaId],
    );

    await tx.audit({
      accion: 'sorteo',
      entidad: 'categoria',
      entidadId: String(categoriaId),
      despues: { categoria: cat.nombre, orden: ids },
    });

    return ids;
  });
}

// ---------------------------------------------------------------------------
// Partidos
// ---------------------------------------------------------------------------

export interface PartidoCreado {
  partidoId: string;
  retadaId: string;
}

export async function crearPartido(
  data: {
    tipo: 'reto' | 'ascenso';
    retadoraId: string;
    jornadaId: number;
    fechaJuego?: string;
    cancha?: number;
  },
  actor: Actor,
): Promise<PartidoCreado> {
  validarUuid(data.retadoraId, 'retadora');
  if (!Number.isInteger(data.jornadaId) || data.jornadaId < 1) throw badRequest('Jornada no válida');
  if (data.cancha != null && (!Number.isInteger(data.cancha) || data.cancha < 1 || data.cancha > 12)) {
    throw badRequest('Cancha no válida (1-12)');
  }

  return withAdminTx(actor, async (tx) => {
    // Verificar jornada
    const jornadaR = await tx.query<{ id: number; estado: string }>(
      "SELECT id, estado FROM jornadas WHERE id = $1",
      [data.jornadaId],
    );
    if (!jornadaR.rows[0]) throw notFound('Jornada no encontrada');
    if (jornadaR.rows[0].estado !== 'programada') throw conflict('La jornada ya está cerrada');

    // Obtener retadora
    const retadoraR = await tx.query<{
      id: string; categoria_id: number; posicion: number | null; estado: string; pausada_retos: boolean;
    }>(
      "SELECT id, categoria_id, posicion, estado, pausada_retos FROM parejas WHERE id = $1",
      [data.retadoraId],
    );
    const retadora = retadoraR.rows[0];
    if (!retadora) throw notFound('Pareja retadora no encontrada');
    if (retadora.estado !== 'aprobada') throw badRequest('La pareja retadora debe estar aprobada');
    if (retadora.posicion == null) throw badRequest('La pareja retadora no tiene posición asignada');
    if (retadora.pausada_retos) throw badRequest('La pareja retadora está pausada para esta jornada');

    let retadaId: string;
    let categoriaRetadaId: number;
    let posRetada: number;

    if (data.tipo === 'reto') {
      // Buscar la pareja inmediatamente arriba en la misma categoría
      const retadaR = await tx.query<{ id: string; categoria_id: number; posicion: number }>(
        `SELECT id, categoria_id, posicion FROM parejas
         WHERE categoria_id = $1 AND estado = 'aprobada' AND posicion = $2 AND pausada_retos = false`,
        [retadora.categoria_id, retadora.posicion - 1],
      );
      if (!retadaR.rows[0]) throw badRequest('No hay pareja a quién retar (la retadora ya es 1er lugar, no hay posición arriba, o esa pareja está pausada)');
      retadaId = retadaR.rows[0].id;
      categoriaRetadaId = retadaR.rows[0].categoria_id;
      posRetada = retadaR.rows[0].posicion;
    } else {
      // Ascenso: retadora debe ser pos 1 en su categoría
      if (retadora.posicion !== 1) throw badRequest('Solo el 1er lugar puede solicitar un partido de ascenso');

      // Buscar categoría superior
      const supR = await tx.query<{ superior_id: number | null }>(
        `SELECT superior_id FROM categorias WHERE id = $1`,
        [retadora.categoria_id],
      );
      const superiorId = supR.rows[0]?.superior_id;
      if (superiorId == null) throw badRequest('Esta categoría no tiene categoría superior para ascenso');

      // Último lugar de la categoría superior (que no esté pausado)
      const retadaR = await tx.query<{ id: string; posicion: number }>(
        `SELECT id, posicion FROM parejas
         WHERE categoria_id = $1 AND estado = 'aprobada' AND posicion IS NOT NULL AND pausada_retos = false
         ORDER BY posicion DESC LIMIT 1`,
        [superiorId],
      );
      if (!retadaR.rows[0]) throw badRequest('No hay parejas en la categoría superior');
      retadaId = retadaR.rows[0].id;
      categoriaRetadaId = superiorId;
      posRetada = retadaR.rows[0].posicion;
    }

    // Un solo partido por semana por pareja: ninguna de las dos (retadora ni retada) puede
    // ya estar comprometida en otro partido (como retadora o como retada) de esta jornada.
    const conflictoR = await tx.query<{ id: string }>(
      `SELECT id FROM partidos
       WHERE jornada_id = $1 AND estado <> 'cancelado'
         AND (retadora_id = $2 OR retada_id = $2 OR retadora_id = $3 OR retada_id = $3)`,
      [data.jornadaId, data.retadoraId, retadaId],
    );
    if (conflictoR.rows.length > 0) {
      throw conflict('Una de las dos parejas ya tiene un partido programado esta semana (solo se permite un partido por semana por pareja)');
    }

    // Fecha de juego
    let fechaJuego: Date | null = null;
    if (data.fechaJuego) {
      fechaJuego = new Date(data.fechaJuego + ':00Z');
      if (isNaN(fechaJuego.getTime())) throw badRequest('Fecha y hora no válidas');
    }

    try {
      const partidoR = await tx.query<{ id: string }>(
        `INSERT INTO partidos (jornada_id, tipo, retadora_id, retada_id, categoria_retadora_id, categoria_retada_id, pos_retadora, pos_retada, fecha_juego, cancha)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          data.jornadaId,
          data.tipo,
          data.retadoraId,
          retadaId,
          retadora.categoria_id,
          categoriaRetadaId,
          retadora.posicion,
          posRetada,
          fechaJuego,
          data.cancha ?? null,
        ],
      );

      await tx.audit({
        accion: 'crear_partido',
        entidad: 'partido',
        entidadId: partidoR.rows[0].id,
        despues: {
          tipo: data.tipo,
          retadoraId: data.retadoraId,
          retadaId,
          jornadaId: data.jornadaId,
        },
      });

      return { partidoId: partidoR.rows[0].id, retadaId };
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === '23505') throw conflict('Ya existe un partido de esta pareja en esta jornada');
      throw err;
    }
  });
}

export interface RetoGenerado {
  categoriaId: number;
  retadoraId: string;
  retadaId: string;
  posRetadora: number;
  posRetada: number;
  partidoId: string;
  /** 'ascenso' cuando el 1er lugar de una categoría retó al último de la categoría superior
   * porque se quedaba sin cruce esta semana (ver generarRetosSemana). 'reto' en el caso normal. */
  tipo?: 'reto' | 'ascenso';
  /** Solo presente en 'ascenso': la categoría de la pareja retada (la superior). */
  categoriaRetadaId?: number;
}

export interface RetoOmitido {
  categoriaId: number;
  parejaId: string;
  posicion: number;
  motivo: string;
}

export interface GenerarRetosResultado {
  creados: RetoGenerado[];
  omitidos: RetoOmitido[];
}

/**
 * Genera en bloque los retos de la semana para TODAS las categorías: cada pareja (salvo el 1er
 * lugar de cada categoría, que no tiene a quién retar arriba dentro de su propia categoría)
 * intenta retar a la que está exactamente una posición arriba, en el orden del reglamento.
 * Reutiliza crearPartido() pareja por pareja (misma validación, mismo registro de auditoría por
 * partido creado), así que es seguro ejecutarlo más de una vez: una pareja que ya tiene partido
 * esta semana simplemente se omite, sin duplicar nada.
 *
 * Cada semana se alterna el sentido en que se arman los cruces dentro de cada categoría (de arriba
 * hacia abajo una semana, al revés la siguiente), para que con el tiempo a todas las parejas les
 * toque tanto defender su lugar como retar hacia arriba, y para que no sea siempre la misma
 * posición la que se queda sin cruce cuando la categoría tiene número impar de parejas.
 *
 * Cuando, por ese sentido alternado, el 1er lugar de una categoría se queda sin cruce esa semana,
 * en vez de dejarlo descansar se le genera automáticamente un partido de ASCENSO contra el último
 * lugar de la categoría superior (mismo mecanismo de ascenso ya existente, solo que automático).
 * Si eso deja sin cruce al último lugar de esa categoría superior, el efecto se encadena hacia
 * arriba de la misma manera, categoría por categoría, hasta la más alta de la cadena (o hasta que
 * la categoría superior no tenga parejas, en cuyo caso el 1er lugar de ahí sí descansa, sin bajar
 * de posición por eso). Femenil no participa de esta cadena (no tiene categoría superior).
 */
export async function generarRetosSemana(jornadaId: number, actor: Actor): Promise<GenerarRetosResultado> {
  if (!Number.isInteger(jornadaId) || jornadaId < 1) throw badRequest('Jornada no válida');

  const jornadaR = await query<{ id: number; estado: string; numero: number | null }>(
    'SELECT id, estado, numero FROM jornadas WHERE id = $1',
    [jornadaId],
  );
  if (!jornadaR.rows[0]) throw notFound('Jornada no encontrada');
  if (jornadaR.rows[0].estado !== 'programada') throw conflict('La jornada ya está cerrada');

  // Cada semana se alterna el sentido en que se arman los cruces. Se usa el número de jornada (y
  // si no hay, el id) para que el sentido sea predecible y no dependa de quién lo corra.
  const numeroJornada = jornadaR.rows[0].numero ?? jornadaId;
  const sentidoInvertido = numeroJornada % 2 === 0;

  // Las parejas pausadas (pausada_retos) quedan fuera de esta jornada: no se les genera cruce y
  // no cuentan para los cruces de las demás, pero siguen apareciendo en el ranking público y
  // conservan su posición para cuando se les reactive.
  const parejasR = await query<{ id: string; categoria_id: number; posicion: number }>(
    `SELECT id, categoria_id, posicion FROM parejas
     WHERE estado = 'aprobada' AND posicion IS NOT NULL AND pausada_retos = false
     ORDER BY categoria_id, posicion`,
    [],
  );

  const porCategoria = new Map<number, { id: string; posicion: number }[]>();
  for (const p of parejasR.rows) {
    const arr = porCategoria.get(p.categoria_id) ?? [];
    arr.push({ id: p.id, posicion: p.posicion });
    porCategoria.set(p.categoria_id, arr);
  }

  // Metadatos de categorías (orden y a cuál categoría superior conecta cada una), para procesar
  // de la categoría más baja hacia la más alta: así, cuando el 1er lugar de una sube en cadena
  // (ascenso automático), la categoría superior ya "sabe" que su último lugar está ocupado antes
  // de armar sus propios cruces normales.
  const categoriasMetaR = await query<{ id: number; orden: number; superior_id: number | null }>(
    `SELECT id, orden, superior_id FROM categorias ORDER BY orden DESC`,
    [],
  );
  const superiorIdPorCategoria = new Map(categoriasMetaR.rows.map((c) => [c.id, c.superior_id]));
  const ordenProcesamiento = categoriasMetaR.rows.map((c) => c.id).filter((id) => porCategoria.has(id));

  // Partidos ya existentes esta jornada (de una corrida anterior del mismo botón), para que la
  // detección de "quién ya tiene partido" sea correcta también en una segunda corrida.
  const existentesR = await query<{ retadora_id: string; retada_id: string }>(
    `SELECT retadora_id, retada_id FROM partidos WHERE jornada_id = $1 AND estado <> 'cancelado'`,
    [jornadaId],
  );
  const ocupados = new Set<string>();
  for (const p of existentesR.rows) {
    ocupados.add(p.retadora_id);
    ocupados.add(p.retada_id);
  }

  const creados: RetoGenerado[] = [];
  const omitidos: RetoOmitido[] = [];
  let iteraciones = 0;

  for (const categoriaId of ordenProcesamiento) {
    const parejas = porCategoria.get(categoriaId)!;

    // La posición 1 no tiene a quién retar arriba dentro de su propia categoría; los índices
    // posibles de retadora van de 1 en adelante (posición 2 en adelante). El sentido en que se
    // recorren decide quién se queda sin cruce normal cuando la categoría tiene número impar de
    // parejas (o cuando su último lugar ya está ocupado por un ascenso entrante): de arriba hacia
    // abajo (índices crecientes) deja sin cruce a la última; invertido (índices decrecientes) deja
    // sin cruce a la primera. El resultado final (quién reta a quién) es el mismo de siempre; solo
    // cambia el orden en que se van tomando los cruces disponibles.
    const indices: number[] = [];
    for (let i = 1; i < parejas.length; i++) indices.push(i);
    if (sentidoInvertido) indices.reverse();

    for (const i of indices) {
      iteraciones++;
      if (iteraciones > MAX_LOOP) throw new Error('Límite de generación de retos excedido');

      const retadora = parejas[i];
      try {
        const r = await crearPartido({ tipo: 'reto', retadoraId: retadora.id, jornadaId }, actor);
        ocupados.add(retadora.id);
        ocupados.add(r.retadaId);
        creados.push({
          categoriaId,
          retadoraId: retadora.id,
          retadaId: r.retadaId,
          posRetadora: retadora.posicion,
          posRetada: parejas[i - 1].posicion,
          partidoId: r.partidoId,
          tipo: 'reto',
        });
      } catch (err) {
        const motivo = err instanceof Error ? err.message : 'Error desconocido';
        omitidos.push({ categoriaId, parejaId: retadora.id, posicion: retadora.posicion, motivo });
      }
    }

    // Si el sentido de esta semana deja al 1er lugar sin cruce, en vez de que descanse, se intenta
    // un ascenso automático contra el último lugar de la categoría superior.
    const primerLugar = parejas.find((p) => p.posicion === 1);
    if (sentidoInvertido && primerLugar && !ocupados.has(primerLugar.id)) {
      const superiorId = superiorIdPorCategoria.get(categoriaId);
      if (superiorId != null) {
        iteraciones++;
        if (iteraciones > MAX_LOOP) throw new Error('Límite de generación de retos excedido');
        try {
          const r = await crearPartido({ tipo: 'ascenso', retadoraId: primerLugar.id, jornadaId }, actor);
          ocupados.add(primerLugar.id);
          ocupados.add(r.retadaId);
          const parejasSuperior = porCategoria.get(superiorId);
          const posRetada = parejasSuperior?.find((p) => p.id === r.retadaId)?.posicion ?? 0;
          creados.push({
            categoriaId,
            retadoraId: primerLugar.id,
            retadaId: r.retadaId,
            posRetadora: 1,
            posRetada,
            partidoId: r.partidoId,
            tipo: 'ascenso',
            categoriaRetadaId: superiorId,
          });
        } catch (err) {
          const motivo = err instanceof Error ? err.message : 'Error desconocido';
          omitidos.push({ categoriaId, parejaId: primerLugar.id, posicion: 1, motivo });
        }
      }
    }
  }

  return { creados, omitidos };
}

export async function programarPartido(
  partidoId: string,
  data: { fechaJuego?: string; cancha?: number },
  actor: Actor,
): Promise<void> {
  validarUuid(partidoId, 'partido');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: string; estado: string; fecha_juego: string | null; cancha: number | null }>(
      "SELECT id, estado, fecha_juego, cancha FROM partidos WHERE id = $1 FOR UPDATE",
      [partidoId],
    );
    const partido = r.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.estado !== 'programado') throw conflict('Solo se puede programar un partido que esté en estado "programado"');

    let fechaJuego: Date | null = null;
    if (data.fechaJuego) {
      fechaJuego = new Date(data.fechaJuego + ':00Z');
      if (isNaN(fechaJuego.getTime())) throw badRequest('Fecha y hora no válidas');
    }

    await tx.query(
      `UPDATE partidos SET fecha_juego = COALESCE($2, fecha_juego), cancha = COALESCE($3, cancha) WHERE id = $1`,
      [partidoId, fechaJuego, data.cancha ?? null],
    );

    await tx.audit({
      accion: 'programar_partido',
      entidad: 'partido',
      entidadId: partidoId,
      antes: { fecha_juego: partido.fecha_juego, cancha: partido.cancha },
      despues: { fecha_juego: data.fechaJuego ?? partido.fecha_juego, cancha: data.cancha ?? partido.cancha },
    });
  });
}

export async function cancelarPartido(partidoId: string, motivo: string, actor: Actor): Promise<void> {
  validarUuid(partidoId, 'partido');
  motivo = limpiarTexto(motivo);
  if (motivo.length < 5) throw badRequest('El motivo debe tener al menos 5 caracteres');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{ id: string; estado: string }>(
      "SELECT id, estado FROM partidos WHERE id = $1 FOR UPDATE",
      [partidoId],
    );
    const partido = r.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.estado !== 'programado') throw conflict('Solo se puede cancelar un partido programado');

    await tx.query(
      `UPDATE partidos SET estado = 'cancelado', nota = $2 WHERE id = $1`,
      [partidoId, motivo],
    );

    await tx.audit({
      accion: 'cancelar_partido',
      entidad: 'partido',
      entidadId: partidoId,
      antes: { estado: 'programado' },
      despues: { estado: 'cancelado', motivo },
    });
  });
}

// ---------------------------------------------------------------------------
// Resultados
// ---------------------------------------------------------------------------

export async function registrarResultado(
  partidoId: string,
  sets: { a: number; b: number }[],
  actor: Actor,
): Promise<{ ganadoraId: string }> {
  validarUuid(partidoId, 'partido');

  const resultado = evaluarMarcador(sets);
  if (!resultado.ok) throw badRequest(resultado.error);

  return withAdminTx(actor, async (tx) => {
    const r = await tx.query<{
      id: string; estado: string; retadora_id: string; retada_id: string;
    }>(
      "SELECT id, estado, retadora_id, retada_id FROM partidos WHERE id = $1 FOR UPDATE",
      [partidoId],
    );
    const partido = r.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.estado !== 'programado') throw conflict(`El partido no está en estado "programado" (actual: "${partido.estado}")`);

    const ganadoraId = resultado.ganadora === 'a' ? partido.retadora_id : partido.retada_id;

    await tx.query(
      `UPDATE partidos SET estado = 'jugado', sets = $2::jsonb, ganadora_id = $3, jugado_en = now() WHERE id = $1`,
      [partidoId, JSON.stringify(sets), ganadoraId],
    );

    await tx.audit({
      accion: 'registrar_resultado',
      entidad: 'partido',
      entidadId: partidoId,
      despues: { sets, ganadora: resultado.ganadora, ganadoraId },
    });

    return { ganadoraId };
  });
}

/**
 * Corrige el marcador de un partido que YA fue capturado (estado 'jugado'), siempre y cuando
 * su jornada siga abierta ("programada"). Una vez que la jornada se cierra, sus resultados ya
 * movieron posiciones en el ranking (ver cerrarJornada/aplicarSemana), así que corregir el
 * marcador después dejaría esas posiciones desactualizadas sin recalcular toda la semana — por
 * eso esta función se bloquea en cuanto la jornada queda cerrada.
 */
export async function corregirResultado(
  partidoId: string,
  sets: { a: number; b: number }[],
  actor: Actor,
): Promise<{ ganadoraId: string }> {
  validarUuid(partidoId, 'partido');

  const resultado = evaluarMarcador(sets);
  if (!resultado.ok) throw badRequest(resultado.error);

  return withAdminTx(actor, async (tx) => {
    const r = await tx.query<{
      id: string; estado: string; retadora_id: string; retada_id: string;
      sets: { a: number; b: number }[] | null; ganadora_id: string | null; jornada_estado: string;
    }>(
      `SELECT p.id, p.estado, p.retadora_id, p.retada_id, p.sets, p.ganadora_id, j.estado AS jornada_estado
       FROM partidos p JOIN jornadas j ON j.id = p.jornada_id
       WHERE p.id = $1 FOR UPDATE`,
      [partidoId],
    );
    const partido = r.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.estado !== 'jugado') throw conflict(`Solo se puede corregir un partido ya jugado (actual: "${partido.estado}")`);
    if (partido.jornada_estado !== 'programada') {
      throw conflict('La jornada de este partido ya se cerró; el resultado ya no se puede corregir directamente.');
    }

    const ganadoraId = resultado.ganadora === 'a' ? partido.retadora_id : partido.retada_id;

    await tx.query(
      `UPDATE partidos SET sets = $2::jsonb, ganadora_id = $3 WHERE id = $1`,
      [partidoId, JSON.stringify(sets), ganadoraId],
    );

    await tx.audit({
      accion: 'corregir_resultado',
      entidad: 'partido',
      entidadId: partidoId,
      antes: { sets: partido.sets, ganadoraId: partido.ganadora_id },
      despues: { sets, ganadora: resultado.ganadora, ganadoraId },
    });

    return { ganadoraId };
  });
}

export async function resolverPorClub(
  partidoId: string,
  ganadoraId: string,
  nota: string,
  actor: Actor,
): Promise<void> {
  validarUuid(partidoId, 'partido');
  validarUuid(ganadoraId, 'ganadora');
  nota = limpiarTexto(nota);
  if (nota.length < 10) throw badRequest('La nota de la resolución debe tener al menos 10 caracteres');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{
      id: string; estado: string; retadora_id: string; retada_id: string;
    }>(
      "SELECT id, estado, retadora_id, retada_id FROM partidos WHERE id = $1 FOR UPDATE",
      [partidoId],
    );
    const partido = r.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.estado !== 'programado') throw conflict('Solo se puede resolver un partido programado');
    if (ganadoraId !== partido.retadora_id && ganadoraId !== partido.retada_id) {
      throw badRequest('La ganadora debe ser una de las dos parejas del partido');
    }

    await tx.query(
      `UPDATE partidos SET estado = 'resuelto_club', ganadora_id = $2, nota = $3, jugado_en = now() WHERE id = $1`,
      [partidoId, ganadoraId, nota],
    );

    await tx.audit({
      accion: 'resolver_por_club',
      entidad: 'partido',
      entidadId: partidoId,
      despues: { ganadoraId, nota },
    });
  });
}

/**
 * Corrige la ganadora de un partido que fue resuelto por el club (botón "Resolver"), cuando se
 * marcó la pareja equivocada por error. Solo mientras la jornada siga abierta ("programada") —
 * igual que corregirResultado, una vez cerrada la jornada ya movió posiciones en el ranking y no
 * se puede corregir aquí (ver cerrarJornada). Conserva la nota original de la resolución.
 */
export async function corregirResolucion(
  partidoId: string,
  ganadoraId: string,
  actor: Actor,
): Promise<void> {
  validarUuid(partidoId, 'partido');
  validarUuid(ganadoraId, 'ganadora');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{
      id: string; estado: string; retadora_id: string; retada_id: string;
      ganadora_id: string | null; jornada_estado: string;
    }>(
      `SELECT p.id, p.estado, p.retadora_id, p.retada_id, p.ganadora_id, j.estado AS jornada_estado
       FROM partidos p JOIN jornadas j ON j.id = p.jornada_id
       WHERE p.id = $1 FOR UPDATE`,
      [partidoId],
    );
    const partido = r.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.estado !== 'resuelto_club') {
      throw conflict(`Solo se puede corregir aquí un partido resuelto por el club (actual: "${partido.estado}")`);
    }
    if (partido.jornada_estado !== 'programada') {
      throw conflict('La jornada de este partido ya se cerró; el resultado ya no se puede corregir directamente.');
    }
    if (ganadoraId !== partido.retadora_id && ganadoraId !== partido.retada_id) {
      throw badRequest('La ganadora debe ser una de las dos parejas del partido');
    }

    await tx.query(`UPDATE partidos SET ganadora_id = $2 WHERE id = $1`, [partidoId, ganadoraId]);

    await tx.audit({
      accion: 'corregir_resolucion',
      entidad: 'partido',
      entidadId: partidoId,
      antes: { ganadoraId: partido.ganadora_id },
      despues: { ganadoraId },
    });
  });
}

/**
 * Deshace un partido resuelto por el club (botón "Resolver") y lo regresa a "programado" —
 * para cuando en realidad sí se va a jugar y no debía quedar como default. Borra la ganadora,
 * la nota y la fecha de juego de la resolución. Después se captura normal con el botón
 * "Resultado". Solo mientras la jornada siga abierta ("programada").
 */
export async function deshacerResolucion(partidoId: string, actor: Actor): Promise<void> {
  validarUuid(partidoId, 'partido');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{
      id: string; estado: string; ganadora_id: string | null; nota: string | null; jornada_estado: string;
    }>(
      `SELECT p.id, p.estado, p.ganadora_id, p.nota, j.estado AS jornada_estado
       FROM partidos p JOIN jornadas j ON j.id = p.jornada_id
       WHERE p.id = $1 FOR UPDATE`,
      [partidoId],
    );
    const partido = r.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.estado !== 'resuelto_club') {
      throw conflict(`Solo se puede deshacer un partido resuelto por el club (actual: "${partido.estado}")`);
    }
    if (partido.jornada_estado !== 'programada') {
      throw conflict('La jornada de este partido ya se cerró; ya no se puede deshacer desde aquí.');
    }

    await tx.query(
      `UPDATE partidos SET estado = 'programado', ganadora_id = NULL, nota = NULL, jugado_en = NULL WHERE id = $1`,
      [partidoId],
    );

    await tx.audit({
      accion: 'deshacer_resolucion',
      entidad: 'partido',
      entidadId: partidoId,
      antes: { estado: 'resuelto_club', ganadoraId: partido.ganadora_id, nota: partido.nota },
      despues: { estado: 'programado' },
    });
  });
}

// ---------------------------------------------------------------------------
// Corrección de un partido que quedó "no_jugado" por error, con la jornada ya cerrada
// ---------------------------------------------------------------------------

export interface CambioPosicionCorreccion {
  parejaId: string;
  posAntes: number;
  posDespues: number;
  motivo: string;
}

/**
 * Captura el resultado real de un partido de RETO que quedó marcado "no_jugado" al cerrarse la
 * jornada por error (por ejemplo, el cron la cerró mientras el partido todavía se estaba jugando).
 * Como la jornada ya movió posiciones asumiendo que ese partido no se jugó (penalizando a ambas
 * parejas por "inactividad"), no basta con capturar el marcador: hay que recalcular TODA la
 * categoría de esa jornada con el resultado correcto incluido.
 *
 * Se reconstruye el orden que tenía la categoría ANTES de cerrar esa jornada a partir de la propia
 * tabla `movimientos` que el cierre ya generó (su `pos_antes` no cambia entre correcciones), se
 * reúnen todos los retos ya resueltos de esa categoría/jornada (incluyendo el que se acaba de
 * capturar) y se vuelve a correr el mismo motor (`aplicarSemana`) que usa el cierre normal.
 *
 * Deliberadamente NO soporta categorías donde hubo un ascenso esa semana (requiere revisión
 * manual), ni partidos de tipo "ascenso": en esos casos se rechaza con un mensaje claro.
 *
 * Si varios partidos de la MISMA categoría quedaron "no_jugado", se debe llamar una vez por cada
 * uno; cada llamada vuelve a leer todos los resultados ya capturados de esa categoría/jornada, así
 * que el resultado final queda correcto en cuanto se haya corregido el último de ellos.
 */
export async function corregirResultadoJornadaCerrada(
  partidoId: string,
  sets: { a: number; b: number }[],
  actor: Actor,
): Promise<{ cambios: CambioPosicionCorreccion[] }> {
  validarUuid(partidoId, 'partido');
  const resultado = evaluarMarcador(sets);
  if (!resultado.ok) throw badRequest(resultado.error);

  return withAdminTx(actor, async (tx) => {
    const pr = await tx.query<{
      id: string; jornada_id: number; tipo: string; estado: string;
      retadora_id: string; retada_id: string; categoria_retadora_id: number; categoria_retada_id: number;
    }>(
      `SELECT id, jornada_id, tipo, estado, retadora_id, retada_id, categoria_retadora_id, categoria_retada_id
       FROM partidos WHERE id = $1 FOR UPDATE`,
      [partidoId],
    );
    const partido = pr.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.tipo !== 'reto') {
      throw conflict('Esta corrección solo aplica a partidos de reto dentro de una misma categoría; un ascenso requiere revisión manual.');
    }
    if (partido.estado !== 'no_jugado') {
      throw conflict(`Este partido no está en estado "no_jugado" (actual: "${partido.estado}"); esta herramienta es solo para partidos que quedaron sin jugar al cerrarse la jornada por error.`);
    }
    if (partido.categoria_retadora_id !== partido.categoria_retada_id) {
      throw conflict('Partido de reto con categorías distintas: revisión manual requerida.');
    }
    const categoriaId = partido.categoria_retadora_id;
    const jornadaId = partido.jornada_id;

    const jr = await tx.query<{ estado: string }>('SELECT estado FROM jornadas WHERE id = $1 FOR UPDATE', [jornadaId]);
    if (!jr.rows[0]) throw notFound('Jornada no encontrada');
    if (jr.rows[0].estado !== 'cerrada') {
      throw conflict('Esta jornada no está cerrada; usa el botón "Resultado" normal para capturar este partido.');
    }

    // Si hubo un ascenso que tocó esta categoría esa semana, el recálculo automático no lo
    // contempla: se rechaza para que se revise a mano en vez de arriesgar un cálculo incorrecto.
    const ascensoR = await tx.query(
      `SELECT 1 FROM partidos WHERE jornada_id = $1 AND tipo = 'ascenso'
       AND (categoria_retadora_id = $2 OR categoria_retada_id = $2) AND estado <> 'cancelado' LIMIT 1`,
      [jornadaId, categoriaId],
    );
    if (ascensoR.rows[0]) {
      throw conflict('Esta categoría tuvo un ascenso esa semana; esta corrección automática no lo soporta, se necesita revisión manual.');
    }

    // 1. Captura el resultado real del partido.
    const ganadoraId = resultado.ganadora === 'a' ? partido.retadora_id : partido.retada_id;
    await tx.query(
      `UPDATE partidos SET estado = 'jugado', sets = $2::jsonb, ganadora_id = $3, jugado_en = now() WHERE id = $1`,
      [partidoId, JSON.stringify(sets), ganadoraId],
    );

    // 2. Reconstruye el orden que tenía la categoría ANTES de cerrar esta jornada.
    const movR = await tx.query<{ pareja_id: string; pos_antes: number }>(
      `SELECT pareja_id, pos_antes FROM movimientos
       WHERE jornada_id = $1 AND categoria_antes = $2 ORDER BY pos_antes`,
      [jornadaId, categoriaId],
    );
    if (movR.rows.length === 0) {
      throw conflict('No se encontró el historial de posiciones de esta categoría para esa jornada; no se puede recalcular con seguridad.');
    }
    const orden = movR.rows.map((r) => r.pareja_id);
    const posAntesPorPareja = new Map(movR.rows.map((r) => [r.pareja_id, r.pos_antes]));

    // 3. Todos los retos de esa categoría/jornada ya resueltos (incluye el que se acaba de capturar).
    const retosR = await tx.query<{ retadora_id: string; retada_id: string; ganadora_id: string }>(
      `SELECT retadora_id, retada_id, ganadora_id FROM partidos
       WHERE jornada_id = $1 AND tipo = 'reto' AND categoria_retadora_id = $2
       AND estado IN ('jugado','resuelto_club')`,
      [jornadaId, categoriaId],
    );
    const retos: RetoResuelto[] = retosR.rows.map((r) => ({
      retadoraId: r.retadora_id, retadaId: r.retada_id, ganadoraId: r.ganadora_id,
    }));

    // 4. Quiénes jugaron, y quiénes nunca tuvieron partido asignado esa semana (exentos de inactividad).
    const todosR = await tx.query<{ retadora_id: string; retada_id: string; estado: string }>(
      `SELECT retadora_id, retada_id, estado FROM partidos
       WHERE jornada_id = $1 AND categoria_retadora_id = $2 AND tipo = 'reto'`,
      [jornadaId, categoriaId],
    );
    const jugaron = new Set<string>();
    const asignados = new Set<string>();
    for (const row of todosR.rows) {
      asignados.add(row.retadora_id);
      asignados.add(row.retada_id);
      if (row.estado === 'jugado' || row.estado === 'resuelto_club') {
        jugaron.add(row.retadora_id);
        jugaron.add(row.retada_id);
      }
    }
    const exentosInactividad = new Set(orden.filter((id) => !asignados.has(id)));

    const cfg = await configVals(tx, ['eximir_primer_lugar']);
    const eximirPrimerLugar = cfg.get('eximir_primer_lugar') === 'true';

    // 5. Recalcula con el mismo motor que usa el cierre normal, ahora con los datos correctos.
    const resultadoSemana = aplicarSemana({ orden, retos, jugaron, eximirPrimerLugar, exentosInactividad });

    // 6. Aplica: sobreescribe posiciones y el historial de movimientos de esa categoría/jornada.
    await tx.query("SET CONSTRAINTS parejas_posicion_unica DEFERRED");
    await tx.query(`DELETE FROM movimientos WHERE jornada_id = $1 AND categoria_antes = $2`, [jornadaId, categoriaId]);

    const cambios: CambioPosicionCorreccion[] = [];
    let i = 0;
    for (const parejaId of resultadoSemana.orden) {
      i++;
      if (i > MAX_LOOP) throw new Error('Demasiadas parejas al recalcular');
      const posDespues = i;
      const posAntes = posAntesPorPareja.get(parejaId) ?? posDespues;
      const motivo = resultadoSemana.motivos.get(parejaId) ?? 'sin_cambio';

      await tx.query(`UPDATE parejas SET posicion = $2 WHERE id = $1`, [parejaId, posDespues]);
      await tx.query(
        `INSERT INTO movimientos (jornada_id, pareja_id, categoria_antes, pos_antes, categoria_despues, pos_despues, motivo)
         VALUES ($1, $2, $3, $4, $3, $5, $6)`,
        [jornadaId, parejaId, categoriaId, posAntes, posDespues, motivo],
      );
      cambios.push({ parejaId, posAntes, posDespues, motivo });
    }

    await tx.audit({
      accion: 'corregir_resultado_jornada_cerrada',
      entidad: 'partido',
      entidadId: partidoId,
      antes: { estado: 'no_jugado' },
      despues: { estado: 'jugado', sets, ganadoraId, categoriaRecalculada: categoriaId, cambios },
    });

    return { cambios };
  });
}

/**
 * Exime de la penalización por inactividad a las dos parejas de un partido de RETO que
 * genuinamente NO se jugó (por decisión del club, falta de acuerdo, etc.) pero que el cierre
 * automático de la jornada marcó "no_jugado" y penalizó igual que a cualquier partido sin jugar
 * por descuido. A diferencia de corregirResultadoJornadaCerrada, aquí no hay marcador que
 * capturar: el partido se deja como "cancelado" (no cuenta para nada) y se recalcula TODA la
 * categoría de esa jornada tratando a ambas parejas como si nunca hubieran tenido partido
 * asignado esa semana, es decir, exentas de la bajada por inactividad.
 *
 * Mismas restricciones que corregirResultadoJornadaCerrada: solo partidos de "reto" dentro de
 * una misma categoría, jornada ya cerrada, y rechaza si esa categoría tuvo un ascenso esa semana
 * (requiere revisión manual en ese caso).
 */
export async function exentarPartidoJornadaCerrada(
  partidoId: string,
  actor: Actor,
): Promise<{ cambios: CambioPosicionCorreccion[] }> {
  validarUuid(partidoId, 'partido');

  return withAdminTx(actor, async (tx) => {
    const pr = await tx.query<{
      id: string; jornada_id: number; tipo: string; estado: string;
      retadora_id: string; retada_id: string; categoria_retadora_id: number; categoria_retada_id: number;
    }>(
      `SELECT id, jornada_id, tipo, estado, retadora_id, retada_id, categoria_retadora_id, categoria_retada_id
       FROM partidos WHERE id = $1 FOR UPDATE`,
      [partidoId],
    );
    const partido = pr.rows[0];
    if (!partido) throw notFound('Partido no encontrado');
    if (partido.tipo !== 'reto') {
      throw conflict('Esta corrección solo aplica a partidos de reto dentro de una misma categoría; un ascenso requiere revisión manual.');
    }
    if (partido.estado !== 'no_jugado') {
      throw conflict(`Este partido no está en estado "no_jugado" (actual: "${partido.estado}"); esta herramienta es solo para partidos que quedaron sin jugar al cerrarse la jornada por error.`);
    }
    if (partido.categoria_retadora_id !== partido.categoria_retada_id) {
      throw conflict('Partido de reto con categorías distintas: revisión manual requerida.');
    }
    const categoriaId = partido.categoria_retadora_id;
    const jornadaId = partido.jornada_id;

    const jr = await tx.query<{ estado: string }>('SELECT estado FROM jornadas WHERE id = $1 FOR UPDATE', [jornadaId]);
    if (!jr.rows[0]) throw notFound('Jornada no encontrada');
    if (jr.rows[0].estado !== 'cerrada') {
      throw conflict('Esta jornada no está cerrada.');
    }

    // Si hubo un ascenso que tocó esta categoría esa semana, el recálculo automático no lo
    // contempla: se rechaza para que se revise a mano en vez de arriesgar un cálculo incorrecto.
    const ascensoR = await tx.query(
      `SELECT 1 FROM partidos WHERE jornada_id = $1 AND tipo = 'ascenso'
       AND (categoria_retadora_id = $2 OR categoria_retada_id = $2) AND estado <> 'cancelado' LIMIT 1`,
      [jornadaId, categoriaId],
    );
    if (ascensoR.rows[0]) {
      throw conflict('Esta categoría tuvo un ascenso esa semana; esta corrección automática no lo soporta, se necesita revisión manual.');
    }

    // 1. El partido no se jugó de verdad: se deja cancelado, sin ganadora y sin penalizar a nadie.
    await tx.query(
      `UPDATE partidos SET estado = 'cancelado', nota = $2 WHERE id = $1`,
      [partidoId, 'No se jugó; eximido de la jornada cerrada por el club (sin penalización de inactividad).'],
    );

    // 2. Reconstruye el orden que tenía la categoría ANTES de cerrar esta jornada.
    const movR = await tx.query<{ pareja_id: string; pos_antes: number }>(
      `SELECT pareja_id, pos_antes FROM movimientos
       WHERE jornada_id = $1 AND categoria_antes = $2 ORDER BY pos_antes`,
      [jornadaId, categoriaId],
    );
    if (movR.rows.length === 0) {
      throw conflict('No se encontró el historial de posiciones de esta categoría para esa jornada; no se puede recalcular con seguridad.');
    }
    const orden = movR.rows.map((r) => r.pareja_id);
    const posAntesPorPareja = new Map(movR.rows.map((r) => [r.pareja_id, r.pos_antes]));

    // 3. Retos resueltos de esa categoría/jornada (el exentado ya quedó "cancelado" y no cuenta).
    const retosR = await tx.query<{ retadora_id: string; retada_id: string; ganadora_id: string }>(
      `SELECT retadora_id, retada_id, ganadora_id FROM partidos
       WHERE jornada_id = $1 AND tipo = 'reto' AND categoria_retadora_id = $2
       AND estado IN ('jugado','resuelto_club')`,
      [jornadaId, categoriaId],
    );
    const retos: RetoResuelto[] = retosR.rows.map((r) => ({
      retadoraId: r.retadora_id, retadaId: r.retada_id, ganadoraId: r.ganadora_id,
    }));

    // 4. Quiénes jugaron, y quiénes nunca tuvieron partido asignado esa semana (exentos "naturales").
    const todosR = await tx.query<{ retadora_id: string; retada_id: string; estado: string }>(
      `SELECT retadora_id, retada_id, estado FROM partidos
       WHERE jornada_id = $1 AND categoria_retadora_id = $2 AND tipo = 'reto'`,
      [jornadaId, categoriaId],
    );
    const jugaron = new Set<string>();
    const asignados = new Set<string>();
    for (const row of todosR.rows) {
      asignados.add(row.retadora_id);
      asignados.add(row.retada_id);
      if (row.estado === 'jugado' || row.estado === 'resuelto_club') {
        jugaron.add(row.retadora_id);
        jugaron.add(row.retada_id);
      }
    }
    const exentosInactividad = new Set(orden.filter((id) => !asignados.has(id)));
    // Las dos parejas de este partido exentado tampoco reciben penalización de inactividad.
    exentosInactividad.add(partido.retadora_id);
    exentosInactividad.add(partido.retada_id);

    const cfg = await configVals(tx, ['eximir_primer_lugar']);
    const eximirPrimerLugar = cfg.get('eximir_primer_lugar') === 'true';

    // 5. Recalcula con el mismo motor que usa el cierre normal, ahora sin penalizar a esta pareja.
    const resultadoSemana = aplicarSemana({ orden, retos, jugaron, eximirPrimerLugar, exentosInactividad });

    // 6. Aplica: sobreescribe posiciones y el historial de movimientos de esa categoría/jornada.
    await tx.query("SET CONSTRAINTS parejas_posicion_unica DEFERRED");
    await tx.query(`DELETE FROM movimientos WHERE jornada_id = $1 AND categoria_antes = $2`, [jornadaId, categoriaId]);

    const cambios: CambioPosicionCorreccion[] = [];
    let i = 0;
    for (const parejaId of resultadoSemana.orden) {
      i++;
      if (i > MAX_LOOP) throw new Error('Demasiadas parejas al recalcular');
      const posDespues = i;
      const posAntes = posAntesPorPareja.get(parejaId) ?? posDespues;
      const motivo = resultadoSemana.motivos.get(parejaId) ?? 'sin_cambio';

      await tx.query(`UPDATE parejas SET posicion = $2 WHERE id = $1`, [parejaId, posDespues]);
      await tx.query(
        `INSERT INTO movimientos (jornada_id, pareja_id, categoria_antes, pos_antes, categoria_despues, pos_despues, motivo)
         VALUES ($1, $2, $3, $4, $3, $5, $6)`,
        [jornadaId, parejaId, categoriaId, posAntes, posDespues, motivo],
      );
      cambios.push({ parejaId, posAntes, posDespues, motivo });
    }

    await tx.audit({
      accion: 'exentar_partido_jornada_cerrada',
      entidad: 'partido',
      entidadId: partidoId,
      antes: { estado: 'no_jugado' },
      despues: { estado: 'cancelado', categoriaRecalculada: categoriaId, cambios },
    });

    return { cambios };
  });
}

// ---------------------------------------------------------------------------
// Cierre de jornada
// ---------------------------------------------------------------------------

export async function cerrarJornada(jornadaId: number, actor: Actor): Promise<void> {
  if (!Number.isInteger(jornadaId) || jornadaId < 1) throw badRequest('Jornada no válida');

  await withAdminTx(actor, async (tx) => {
    // 1. Lock y verificar jornada
    const jornadaR = await tx.query<{ id: number; estado: string; tipo: string; numero: number | null }>(
      "SELECT id, estado, tipo, numero FROM jornadas WHERE id = $1 FOR UPDATE",
      [jornadaId],
    );
    const jornada = jornadaR.rows[0];
    if (!jornada) throw notFound('Jornada no encontrada');
    if (jornada.estado !== 'programada') throw conflict('La jornada ya está cerrada');

    // 2. Configuración
    const cfg = await configVals(tx, ['eximir_primer_lugar']);
    const eximirPrimerLugar = cfg.get('eximir_primer_lugar') === 'true';

    // 3. Obtener todas las categorías con parejas aprobadas
    const categoriasR = await tx.query<{ id: number; superior_id: number | null; nombre: string }>(
      `SELECT id, superior_id, nombre FROM categorias ORDER BY orden`,
    );

    // 4. Obtener todas las parejas aprobadas con posición, agrupadas por categoría
    const parejasR = await tx.query<{ id: string; categoria_id: number; posicion: number }>(
      `SELECT id, categoria_id, posicion FROM parejas WHERE estado = 'aprobada' AND posicion IS NOT NULL ORDER BY posicion`,
    );
    const parejaPorCat = new Map<number, { id: string; posicion: number }[]>();
    for (const p of parejasR.rows) {
      const arr = parejaPorCat.get(p.categoria_id) ?? [];
      arr.push({ id: p.id, posicion: p.posicion });
      parejaPorCat.set(p.categoria_id, arr);
    }

    // 5. Obtener partidos resueltos de esta jornada
    const partidosR = await tx.query<{
      id: string; tipo: string; retadora_id: string; retada_id: string;
      categoria_retadora_id: number; categoria_retada_id: number; ganadora_id: string;
    }>(
      `SELECT id, tipo, retadora_id, retada_id, categoria_retadora_id, categoria_retada_id, ganadora_id
       FROM partidos WHERE jornada_id = $1 AND estado IN ('jugado', 'resuelto_club')`,
      [jornadaId],
    );

    // 5b. Parejas que tuvieron partido asignado esta jornada (cualquier estado, incluido el que
    // quedó programado y nunca se jugó). Sirve para distinguir, más abajo, a quien de plano nunca
    // tuvo rival asignado (por ser la pareja sobrante de una categoría con número impar) — a esa
    // no se le debe bajar posición por "inactividad", porque no fue su culpa. Quien sí tenía
    // partido asignado y no lo jugó, en cambio, sigue bajando como siempre.
    const asignadosR = await tx.query<{ retadora_id: string; retada_id: string }>(
      `SELECT retadora_id, retada_id FROM partidos WHERE jornada_id = $1`,
      [jornadaId],
    );
    const tuvoPartidoAsignado = new Set<string>();
    for (const p of asignadosR.rows) {
      tuvoPartidoAsignado.add(p.retadora_id);
      tuvoPartidoAsignado.add(p.retada_id);
    }

    // Partidos de reto por categoría
    const retosPorCat = new Map<number, RetoResuelto[]>();
    const ascensos: AscensoResuelto[] = [];
    const jugaron = new Set<string>();

    for (const p of partidosR.rows) {
      jugaron.add(p.retadora_id);
      jugaron.add(p.retada_id);

      if (p.tipo === 'reto') {
        const arr = retosPorCat.get(p.categoria_retadora_id) ?? [];
        arr.push({
          retadoraId: p.retadora_id,
          retadaId: p.retada_id,
          ganadoraId: p.ganadora_id,
        });
        retosPorCat.set(p.categoria_retadora_id, arr);
      } else if (p.tipo === 'ascenso') {
        ascensos.push({
          categoriaInferiorId: p.categoria_retadora_id,
          categoriaSuperiorId: p.categoria_retada_id,
          retadoraId: p.retadora_id,
          retadaId: p.retada_id,
          ganadoraId: p.ganadora_id,
        });
      }
    }

    // 6. Aplicar motor del ranking por categoría
    await tx.query("SET CONSTRAINTS parejas_posicion_unica DEFERRED");

    const ordenesNuevos = new Map<number, string[]>();
    const motivosPorPareja = new Map<string, string>();
    let catIter = 0;

    for (const cat of categoriasR.rows) {
      catIter++;
      if (catIter > 20) throw new Error('Demasiadas categorías');

      const parejas = parejaPorCat.get(cat.id);
      if (!parejas || parejas.length === 0) continue;

      const orden = parejas.map((p) => p.id);
      const retos = retosPorCat.get(cat.id) ?? [];

      // Construir el set de jugaron para esta categoría
      const jugaronCat = new Set<string>();
      for (const id of orden) {
        if (jugaron.has(id)) jugaronCat.add(id);
      }

      // Parejas de esta categoría que nunca tuvieron partido asignado esta jornada (p. ej. la
      // sobrante por número impar): no bajan por inactividad.
      const exentosCat = new Set<string>();
      for (const id of orden) {
        if (!tuvoPartidoAsignado.has(id)) exentosCat.add(id);
      }

      const resultado = aplicarSemana({
        orden,
        retos,
        jugaron: jugaronCat,
        eximirPrimerLugar,
        exentosInactividad: exentosCat,
      });

      ordenesNuevos.set(cat.id, resultado.orden);
      for (const [id, motivo] of resultado.motivos) {
        motivosPorPareja.set(id, motivo);
      }
    }

    // 7. Aplicar ascensos
    let ordenesFinales: Map<number, string[]> = new Map(ordenesNuevos);
    let ascIter = 0;
    for (const asc of ascensos) {
      ascIter++;
      if (ascIter > 10) throw new Error('Demasiados ascensos en una jornada');

      try {
        const readOnlyMap = new Map<number, readonly string[]>(ordenesFinales);
        ordenesFinales = aplicarAscenso(readOnlyMap, asc);
        motivosPorPareja.set(asc.retadoraId, asc.ganadoraId === asc.retadoraId ? 'victoria' : 'derrota');
        motivosPorPareja.set(asc.retadaId, asc.ganadoraId === asc.retadoraId ? 'derrota' : 'sin_cambio');
      } catch (err) {
        log.warn('ascenso_ignorado', { error: serializeError(err), ascenso: asc });
      }
    }

    // 8. Actualizar posiciones en la base de datos e insertar movimientos
    let updateIter = 0;
    for (const [catId, orden] of ordenesFinales) {
      for (let i = 0; i < orden.length; i++) {
        updateIter++;
        if (updateIter > MAX_LOOP * 2) throw new Error('Demasiadas actualizaciones de posición');

        const parejaId = orden[i];
        const posNueva = i + 1;

        // Obtener categoría y posición actuales
        const origPareja = parejasR.rows.find((p) => p.id === parejaId);
        const catAntes = origPareja?.categoria_id ?? catId;
        const posAntes = origPareja?.posicion ?? posNueva;

        // Actualizar posición y categoría (en caso de ascenso)
        await tx.query(
          `UPDATE parejas SET posicion = $2, categoria_id = $3 WHERE id = $1`,
          [parejaId, posNueva, catId],
        );

        // Insertar movimiento
        const motivo = motivosPorPareja.get(parejaId) ?? 'sin_cambio';
        await tx.query(
          `INSERT INTO movimientos (jornada_id, pareja_id, categoria_antes, pos_antes, categoria_despues, pos_despues, motivo)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [jornadaId, parejaId, catAntes, posAntes, catId, posNueva, motivo],
        );
      }
    }

    // 9. Marcar partidos no jugados
    await tx.query(
      `UPDATE partidos SET estado = 'no_jugado' WHERE jornada_id = $1 AND estado = 'programado'`,
      [jornadaId],
    );

    // 10. Cerrar jornada
    await tx.query(
      `UPDATE jornadas SET estado = 'cerrada', cerrada_en = now() WHERE id = $1`,
      [jornadaId],
    );

    await tx.audit({
      accion: 'cerrar_jornada',
      entidad: 'jornada',
      entidadId: String(jornadaId),
      despues: {
        numero: jornada.numero,
        categorias_procesadas: [...ordenesFinales.keys()],
        partidos_resueltos: partidosR.rows.length,
        ascensos: ascensos.length,
      },
    });
  });
}

export async function cerrarJornadasVencidas(actor: Actor): Promise<number> {
  // Buscar jornadas vencidas FUERA de la transacción (cada cierre es su propia tx)
  const r = await query<{ id: number }>(
    `SELECT id FROM jornadas
     WHERE estado = 'programada' AND tipo = 'normal' AND cierre < now()
     ORDER BY inicio
     LIMIT 10`,
  );

  let cerradas = 0;
  for (const row of r.rows) {
    if (cerradas >= 10) break;
    try {
      await cerrarJornada(row.id, actor);
      cerradas++;
      log.info('jornada_cerrada_por_cron', { jornadaId: row.id });
    } catch (err) {
      log.error('error_cerrando_jornada', { jornadaId: row.id, error: serializeError(err) });
      // Continúa con las siguientes: un fallo no debe bloquear las demás
    }
  }

  return cerradas;
}

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------

const CLAVES_QUE_REGENERAN_JORNADAS = new Set([
  'inicio_ranking', 'fin_ranking', 'pausa_inicio', 'pausa_fin', 'zona_horaria',
]);

export async function actualizarConfig(clave: string, valor: string, actor: Actor): Promise<void> {
  const def = CONFIG_DEFS[clave];
  if (!def) throw badRequest('Configuración desconocida');

  valor = limpiarTexto(valor);
  const errorValidacion = def.validar(valor);
  if (errorValidacion) throw badRequest(errorValidacion);

  await withAdminTx(actor, async (tx) => {
    const antesR = await tx.query<{ valor: string }>(
      "SELECT valor FROM configuracion WHERE clave = $1 FOR UPDATE",
      [clave],
    );
    const antes = antesR.rows[0]?.valor ?? null;

    await tx.query(
      `UPDATE configuracion SET valor = $2, actualizado_en = now() WHERE clave = $1`,
      [clave, valor],
    );

    // Regenerar jornadas si cambiaron las fechas del ranking
    if (CLAVES_QUE_REGENERAN_JORNADAS.has(clave)) {
      try {
        await tx.query(`SELECT generar_jornadas()`);
      } catch (err) {
        log.error('error_generando_jornadas', { error: serializeError(err) });
        throw badRequest(`Error al regenerar las jornadas: ${(err as Error).message}`);
      }
    }

    await tx.audit({
      accion: 'actualizar_config',
      entidad: 'configuracion',
      entidadId: clave,
      antes: { valor: antes },
      despues: { valor },
      detalle: def.etiqueta,
    });
  });
}

// ---------------------------------------------------------------------------
// Premio al campeón
// ---------------------------------------------------------------------------

/** Ordena dos jugadores (clave + nombre) para que siempre se guarden en el mismo orden. */
function ordenarPareja(
  a: { clave: string; nombre: string },
  b: { clave: string; nombre: string },
): [{ clave: string; nombre: string }, { clave: string; nombre: string }] {
  return a.clave < b.clave ? [a, b] : [b, a];
}

/**
 * Toma la pareja en 1er lugar de cada categoría en este momento y la registra como campeona
 * de la temporada actual (inicio_ranking se usa como identificador de temporada). No cobra
 * nada ni mueve posiciones: solo guarda el registro para que, cuando esos mismos dos jugadores
 * se vuelvan a inscribir, la inscripción pública les salga gratis automáticamente.
 */
export async function registrarCampeonesTemporada(
  actor: Actor,
): Promise<{ registrados: number; detalle: { categoria: string; jugador1: string; jugador2: string }[] }> {
  return withAdminTx(actor, async (tx) => {
    const temporada = await configVal(tx, 'inicio_ranking');

    const categoriasR = await tx.query<{ id: number; nombre: string }>(
      `SELECT id, nombre FROM categorias ORDER BY orden`,
    );

    const detalle: { categoria: string; jugador1: string; jugador2: string }[] = [];
    let registrados = 0;
    let iter = 0;

    for (const cat of categoriasR.rows) {
      iter++;
      if (iter > 20) throw new Error('Demasiadas categorías');

      const parejaR = await tx.query<{ id: string }>(
        `SELECT id FROM parejas WHERE categoria_id = $1 AND estado = 'aprobada' AND posicion = 1`,
        [cat.id],
      );
      const parejaId = parejaR.rows[0]?.id;
      if (!parejaId) continue;

      const jugR = await tx.query<{ nombre: string; clave: string }>(
        `SELECT nombre, clave FROM jugadores WHERE pareja_id = $1 AND activo ORDER BY creado_en`,
        [parejaId],
      );
      if (jugR.rows.length !== 2) continue;

      const [menor, mayor] = ordenarPareja(jugR.rows[0], jugR.rows[1]);

      try {
        await tx.query(
          `INSERT INTO campeones_temporada
             (categoria_id, pareja_id, jugador1_clave, jugador2_clave, jugador1_nombre, jugador2_nombre, temporada)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [cat.id, parejaId, menor.clave, mayor.clave, menor.nombre, mayor.nombre, temporada],
        );
        registrados++;
        detalle.push({ categoria: cat.nombre, jugador1: menor.nombre, jugador2: mayor.nombre });
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === '23505') continue; // ya estaba registrado para esta temporada: no es error
        throw err;
      }
    }

    await tx.audit({
      accion: 'registrar_campeones_temporada',
      entidad: 'campeones_temporada',
      despues: { temporada, registrados, detalle },
    });

    return { registrados, detalle };
  });
}

/** Agrega manualmente un registro de campeón (para corregir un caso especial o un olvido). */
export async function agregarCampeonManual(
  data: { categoriaId: number; jugador1: string; jugador2: string },
  actor: Actor,
): Promise<void> {
  if (!Number.isInteger(data.categoriaId) || data.categoriaId < 1 || data.categoriaId > 6) {
    throw badRequest('Categoría no válida');
  }
  const clave1 = claveJugador(data.jugador1);
  const clave2 = claveJugador(data.jugador2);
  if (clave1.length < 3 || clave2.length < 3) throw badRequest('Escribe el nombre completo de ambos jugadores');
  if (clave1 === clave2) throw badRequest('Los dos jugadores deben ser personas distintas');

  const [menor, mayor] = ordenarPareja(
    { clave: clave1, nombre: limpiarTexto(data.jugador1) },
    { clave: clave2, nombre: limpiarTexto(data.jugador2) },
  );

  await withAdminTx(actor, async (tx) => {
    const temporada = await configVal(tx, 'inicio_ranking');
    const catR = await tx.query<{ nombre: string }>('SELECT nombre FROM categorias WHERE id = $1', [data.categoriaId]);
    if (!catR.rows[0]) throw badRequest('Categoría no válida');

    try {
      const r = await tx.query<{ id: string }>(
        `INSERT INTO campeones_temporada (categoria_id, jugador1_clave, jugador2_clave, jugador1_nombre, jugador2_nombre, temporada)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [data.categoriaId, menor.clave, mayor.clave, menor.nombre, mayor.nombre, temporada],
      );

      await tx.audit({
        accion: 'agregar_campeon_manual',
        entidad: 'campeones_temporada',
        entidadId: r.rows[0].id,
        despues: { categoria: catR.rows[0].nombre, jugador1: menor.nombre, jugador2: mayor.nombre, temporada },
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === '23505') throw conflict('Ya existe un registro de campeón con esos dos jugadores para esta temporada');
      throw err;
    }
  });
}

/** Elimina un registro de campeón (manual o automático) que ya no debe aplicar. */
export async function eliminarCampeon(id: string, actor: Actor): Promise<void> {
  validarUuid(id, 'registro de campeón');

  await withAdminTx(actor, async (tx) => {
    const r = await tx.query<{
      id: string; jugador1_nombre: string; jugador2_nombre: string; usado: boolean;
    }>('SELECT id, jugador1_nombre, jugador2_nombre, usado FROM campeones_temporada WHERE id = $1 FOR UPDATE', [id]);
    if (!r.rows[0]) throw notFound('Registro no encontrado');

    await tx.query('DELETE FROM campeones_temporada WHERE id = $1', [id]);

    await tx.audit({
      accion: 'eliminar_campeon',
      entidad: 'campeones_temporada',
      entidadId: id,
      antes: { jugador1: r.rows[0].jugador1_nombre, jugador2: r.rows[0].jugador2_nombre, usado: r.rows[0].usado },
    });
  });
}
