'use client';

import { Fragment, useState, useEffect, useCallback } from 'react';
import type { JornadaRow, PartidoConNombres, CategoriaRow } from '@/lib/queries';

interface Props {
  jornadas: JornadaRow[];
  categorias: CategoriaRow[];
}

interface RetoGenerado {
  categoriaId: number;
  retadoraId: string;
  retadaId: string;
  posRetadora: number;
  posRetada: number;
  partidoId: string;
  tipo?: 'reto' | 'ascenso';
  categoriaRetadaId?: number;
}

interface RetoOmitido {
  categoriaId: number;
  parejaId: string;
  posicion: number;
  motivo: string;
}

type ModalType =
  | 'resultado'
  | 'corregir'
  | 'resolver'
  | 'corregir-resolver'
  | 'deshacer-resolver'
  | 'resultado-post-cierre'
  | 'exentar-no-jugado'
  | 'programar'
  | 'cancelar'
  | null;

export default function PartidosClient({ jornadas, categorias }: Props) {
  const [jornadaId, setJornadaId] = useState<number | null>(() => {
    const programada = jornadas.find((j) => j.estado === 'programada' && j.tipo === 'normal');
    return programada?.id ?? jornadas[jornadas.length - 1]?.id ?? null;
  });

  const [partidos, setPartidos] = useState<PartidoConNombres[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [generando, setGenerando] = useState(false);
  const [resumenGeneracion, setResumenGeneracion] = useState<{ creados: RetoGenerado[]; omitidos: RetoOmitido[] } | null>(null);

  const nombreCategoria = useCallback(
    (id: number) => categorias.find((c) => c.id === id)?.nombre ?? `Categoría ${id}`,
    [categorias],
  );

  // Los partidos ya llegan ordenados por categoría desde el servidor (ver adminGetPartidos),
  // pero la tabla no mostraba a qué categoría pertenecía cada fila, así que a simple vista se
  // veían revueltos. Esto agrupa visualmente con un encabezado cada vez que cambia la categoría
  // (o al llegar a los partidos de ascenso, que cruzan dos categorías y van aparte al final).
  const grupoDe = useCallback(
    (p: PartidoConNombres) =>
      p.tipo === 'ascenso'
        ? { key: 'ascenso', label: 'Ascensos entre categorías' }
        : { key: `cat-${p.categoria_retadora_id}`, label: nombreCategoria(p.categoria_retadora_id) },
    [nombreCategoria],
  );

  // Modal state
  const [modal, setModal] = useState<ModalType>(null);
  const [selectedPartido, setSelectedPartido] = useState<PartidoConNombres | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Form fields
  const [sets, setSets] = useState([{ a: 0, b: 0 }, { a: 0, b: 0 }, { a: 0, b: 0 }]);
  const [ganadoraId, setGanadoraId] = useState('');
  const [nota, setNota] = useState('');
  const [fechaJuego, setFechaJuego] = useState('');
  const [cancha, setCancha] = useState('');
  const [motivo, setMotivo] = useState('');

  const fetchPartidos = useCallback(async () => {
    if (!jornadaId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/jornadas/${jornadaId}`);
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error ?? 'Error al cargar partidos');
      }
      const data = await res.json();
      setPartidos(Array.isArray(data) ? data : data.partidos ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error de conexión');
    } finally {
      setLoading(false);
    }
  }, [jornadaId]);

  useEffect(() => {
    fetchPartidos();
  }, [fetchPartidos]);

  const handleGenerarRetos = useCallback(async () => {
    if (!jornadaId || generando) return;
    if (
      !confirm(
        'Esto arma automáticamente los retos de la semana para TODAS las categorías (cada pareja contra la que está una posición arriba). Las parejas que ya tengan partido esta semana se brincan solas, no se duplica nada. ¿Continuar?',
      )
    ) {
      return;
    }

    setGenerando(true);
    setError(null);
    setSuccess(null);
    setResumenGeneracion(null);
    try {
      const res = await fetch('/api/admin/partidos/generar-retos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jornadaId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Error al generar los retos');
        return;
      }
      setResumenGeneracion({ creados: data.creados ?? [], omitidos: data.omitidos ?? [] });
      setSuccess(`Se crearon ${data.creados?.length ?? 0} partido(s) nuevo(s) para esta semana`);
      fetchPartidos();
    } catch {
      setError('Error de conexión');
    } finally {
      setGenerando(false);
    }
  }, [jornadaId, generando, fetchPartidos]);

  const openModal = (type: ModalType, p: PartidoConNombres) => {
    setSelectedPartido(p);
    setModal(type);
    setError(null);
    setSuccess(null);
    if (type === 'corregir' && p.sets) {
      const actuales = p.sets as { a: number; b: number }[];
      const relleno = [0, 1, 2].map((i) => actuales[i] ?? { a: 0, b: 0 });
      setSets(relleno);
    } else {
      setSets([{ a: 0, b: 0 }, { a: 0, b: 0 }, { a: 0, b: 0 }]);
    }
    setGanadoraId(type === 'corregir-resolver' ? (p.ganadora_id ?? '') : '');
    setNota('');
    setFechaJuego(p.fecha_juego ? new Date(p.fecha_juego).toISOString().slice(0, 16) : '');
    setCancha(p.cancha?.toString() ?? '');
    setMotivo('');
  };

  const closeModal = () => {
    setModal(null);
    setSelectedPartido(null);
  };

  const submitAction = async (url: string, method: string, body: unknown) => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Error en la operación');
        return;
      }
      setSuccess('Operación exitosa');
      closeModal();
      fetchPartidos();
    } catch {
      setError('Error de conexión');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResultado = () => {
    if (!selectedPartido) return;
    const validSets = sets.filter((s) => s.a > 0 || s.b > 0);
    if (validSets.length < 2) {
      setError('Captura al menos 2 sets');
      return;
    }
    submitAction(`/api/admin/partidos/${selectedPartido.id}/resultado`, 'POST', { sets: validSets });
  };

  const handleCorregir = () => {
    if (!selectedPartido) return;
    const validSets = sets.filter((s) => s.a > 0 || s.b > 0);
    if (validSets.length < 2) {
      setError('Captura al menos 2 sets');
      return;
    }
    submitAction(`/api/admin/partidos/${selectedPartido.id}/resultado`, 'PUT', { sets: validSets });
  };

  const handleResultadoPostCierre = () => {
    if (!selectedPartido) return;
    const validSets = sets.filter((s) => s.a > 0 || s.b > 0);
    if (validSets.length < 2) {
      setError('Captura al menos 2 sets');
      return;
    }
    submitAction(`/api/admin/partidos/${selectedPartido.id}/resultado`, 'PATCH', { sets: validSets });
  };

  const handleExentarNoJugado = () => {
    if (!selectedPartido) return;
    submitAction(`/api/admin/partidos/${selectedPartido.id}/exentar`, 'POST', {});
  };

  const handleResolver = () => {
    if (!selectedPartido || !ganadoraId || nota.trim().length < 10) {
      setError('Selecciona la ganadora y escribe una nota (mínimo 10 caracteres)');
      return;
    }
    submitAction(`/api/admin/partidos/${selectedPartido.id}/resolver`, 'POST', { ganadoraId, nota: nota.trim() });
  };

  const handleCorregirResolver = () => {
    if (!selectedPartido || !ganadoraId) {
      setError('Selecciona la ganadora correcta');
      return;
    }
    submitAction(`/api/admin/partidos/${selectedPartido.id}/resolver`, 'PUT', { ganadoraId });
  };

  const handleDeshacerResolver = () => {
    if (!selectedPartido) return;
    submitAction(`/api/admin/partidos/${selectedPartido.id}/resolver`, 'DELETE', {});
  };

  const handleProgramar = () => {
    if (!selectedPartido) return;
    submitAction(`/api/admin/partidos/${selectedPartido.id}/programar`, 'PUT', {
      fechaJuego: fechaJuego || undefined,
      cancha: cancha ? parseInt(cancha, 10) : undefined,
    });
  };

  const handleCancelar = () => {
    if (!selectedPartido || motivo.trim().length < 5) {
      setError('Escribe el motivo (mínimo 5 caracteres)');
      return;
    }
    submitAction(`/api/admin/partidos/${selectedPartido.id}/cancelar`, 'POST', { motivo: motivo.trim() });
  };

  const jornadaSeleccionada = jornadas.find((j) => j.id === jornadaId);
  const puedeGenerar = jornadaSeleccionada?.estado === 'programada';

  return (
    <div>
      {/* Selector de jornada */}
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 20 }}>
        <div className="form-group" style={{ maxWidth: 300, margin: 0 }}>
          <label className="form-label">Jornada</label>
          <select
            className="form-input"
            value={jornadaId ?? ''}
            onChange={(e) => setJornadaId(e.target.value ? parseInt(e.target.value, 10) : null)}
          >
            <option value="">Seleccionar jornada</option>
            {jornadas.map((j) => (
              <option key={j.id} value={j.id}>
                #{j.numero ?? j.id} — {j.estado} ({new Date(j.inicio).toLocaleDateString('es-MX')})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Generar retos de la semana */}
      <div
        className="card"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 16,
          padding: 18,
          marginBottom: 20,
          background: 'linear-gradient(135deg, var(--color-bg-card), var(--color-bg-alt))',
          border: '1px solid var(--color-accent-border, var(--color-border))',
        }}
      >
        <div>
          <p style={{ fontWeight: 700, fontSize: '0.95rem', margin: 0 }}>Generar retos de la semana</p>
          <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', margin: '4px 0 0', maxWidth: 480 }}>
            Arma de un solo clic, para todas las categorías, el reto de cada pareja contra la que está una posición
            arriba. Es seguro repetirlo: lo que ya esté armado se brinca solo.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          style={{ fontSize: '0.85rem', whiteSpace: 'nowrap' }}
          onClick={handleGenerarRetos}
          disabled={!puedeGenerar || generando}
          title={!puedeGenerar ? 'Elige una jornada con estado "programada" para poder generar retos' : undefined}
        >
          {generando ? 'Generando…' : 'Generar retos de la semana'}
        </button>
      </div>

      {error && <div className="toast toast-error" style={{ marginBottom: 16 }}>{error}</div>}
      {success && <div className="toast toast-success" style={{ marginBottom: 16 }}>{success}</div>}

      {resumenGeneracion && (
        <div className="card" style={{ padding: 18, marginBottom: 20 }}>
          <p style={{ fontWeight: 700, fontSize: '0.9rem', marginBottom: 10 }}>Resultado de la generación</p>
          {resumenGeneracion.creados.length > 0 && (
            <div style={{ marginBottom: resumenGeneracion.omitidos.length > 0 ? 14 : 0 }}>
              <p style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--color-success)', marginBottom: 6 }}>
                Creados ({resumenGeneracion.creados.length})
              </p>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.8rem', color: 'var(--color-text-secondary)' }}>
                {resumenGeneracion.creados.map((r) => (
                  <li key={r.partidoId}>
                    {r.tipo === 'ascenso' ? (
                      <>
                        Ascenso: 1er lugar de {nombreCategoria(r.categoriaId)} reta a lugar {r.posRetada} de{' '}
                        {nombreCategoria(r.categoriaRetadaId ?? r.categoriaId)}
                      </>
                    ) : (
                      <>
                        {nombreCategoria(r.categoriaId)}: lugar {r.posRetadora} reta a lugar {r.posRetada}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {resumenGeneracion.omitidos.length > 0 && (
            <div>
              <p style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--color-text-muted)', marginBottom: 6 }}>
                Sin partido esta semana ({resumenGeneracion.omitidos.length})
              </p>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                {resumenGeneracion.omitidos.map((o) => (
                  <li key={o.parejaId}>
                    {nombreCategoria(o.categoriaId)}: lugar {o.posicion} ({o.motivo})
                  </li>
                ))}
              </ul>
            </div>
          )}
          {resumenGeneracion.creados.length === 0 && resumenGeneracion.omitidos.length === 0 && (
            <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
              No hay parejas aprobadas con posición asignada todavía.
            </p>
          )}
        </div>
      )}

      {loading ? (
        <p style={{ color: 'var(--color-text-muted)' }}>Cargando partidos…</p>
      ) : partidos.length === 0 ? (
        <p style={{ color: 'var(--color-text-muted)' }}>No hay partidos en esta jornada.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="ranking-table" style={{ width: '100%', fontSize: '0.85rem' }}>
            <thead>
              <tr>
                <th>Tipo</th>
                <th>Retadora</th>
                <th>Retada</th>
                <th>Estado</th>
                <th>Marcador</th>
                <th>Cancha</th>
                <th>Acciones</th>
              </tr>
            </thead>
            <tbody>
              {(() => {
                let ultimoGrupo: string | null = null;
                return partidos.map((p) => {
                  const grupo = grupoDe(p);
                  const mostrarEncabezado = grupo.key !== ultimoGrupo;
                  ultimoGrupo = grupo.key;
                  return (
                    <Fragment key={p.id}>
                      {mostrarEncabezado && (
                        <tr>
                          <td
                            colSpan={7}
                            style={{
                              background: 'var(--color-bg-alt)',
                              fontWeight: 700,
                              fontSize: '0.8rem',
                              padding: '8px 10px',
                              borderTop: '2px solid var(--color-border)',
                            }}
                          >
                            {grupo.label}
                          </td>
                        </tr>
                      )}
                      <tr>
                        <td>
                          <span style={{
                            fontSize: '0.75rem',
                            padding: '2px 6px',
                            borderRadius: 4,
                            background: p.tipo === 'ascenso' ? 'var(--color-accent)' : 'var(--color-bg-alt)',
                            color: p.tipo === 'ascenso' ? '#fff' : 'var(--color-text)',
                          }}>
                            {p.tipo}
                          </span>
                        </td>
                        <td>{p.retadora_nombres} <span style={{ color: 'var(--color-text-muted)' }}>#{p.pos_retadora}</span></td>
                        <td>{p.retada_nombres} <span style={{ color: 'var(--color-text-muted)' }}>#{p.pos_retada}</span></td>
                        <td>{p.estado}</td>
                        <td>
                          {p.sets ? (p.sets as { a: number; b: number }[]).map((s) => `${s.a}-${s.b}`).join(', ') : '—'}
                          {p.ganadora_id && (
                            <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--color-accent)', marginTop: 2 }}>
                              Ganó: {p.ganadora_id === p.retadora_id ? p.retadora_nombres : p.retada_nombres}
                            </div>
                          )}
                        </td>
                        <td>{p.cancha ?? '—'}</td>
                        <td>
                          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                            {p.estado === 'programado' && (
                              <>
                                <Btn label="Resultado" onClick={() => openModal('resultado', p)} title="Captura el marcador del partido jugado (quien gane sube, quien pierda baja)." />
                                <Btn label="Resolver" onClick={() => openModal('resolver', p)} title="Úsalo cuando el partido no se jugó por falta de acuerdo entre las parejas; tú decides la ganadora según la evidencia." />
                                <Btn label="Programar" onClick={() => openModal('programar', p)} title="Asigna fecha, hora y cancha al partido (solo informativo, no es obligatorio)." />
                                <Btn label="Cancelar" onClick={() => openModal('cancelar', p)} danger title="Cancela el partido por completo; no cuenta para el ranking." />
                              </>
                            )}
                            {p.estado === 'jugado' && jornadaSeleccionada?.estado === 'programada' && (
                              <Btn
                                label="Corregir resultado"
                                onClick={() => openModal('corregir', p)}
                                title="Reemplaza el marcador capturado por error, mientras esta jornada siga abierta. Disponible solo hasta que se cierre la jornada."
                              />
                            )}
                            {p.estado === 'resuelto_club' && jornadaSeleccionada?.estado === 'programada' && (
                              <Btn
                                label="Corregir resolución"
                                onClick={() => openModal('corregir-resolver', p)}
                                title="Cambia la ganadora de un partido resuelto por error con el botón 'Resolver', mientras esta jornada siga abierta. Disponible solo hasta que se cierre la jornada."
                              />
                            )}
                            {p.estado === 'resuelto_club' && jornadaSeleccionada?.estado === 'programada' && (
                              <Btn
                                label="Deshacer resolución"
                                onClick={() => openModal('deshacer-resolver', p)}
                                title="Regresa el partido a pendiente (programado), por si en realidad sí se va a jugar. Disponible solo hasta que se cierre la jornada."
                              />
                            )}
                            {p.estado === 'no_jugado' && p.tipo === 'reto' && jornadaSeleccionada?.estado === 'cerrada' && (
                              <Btn
                                label="Capturar (jornada cerrada)"
                                onClick={() => openModal('resultado-post-cierre', p)}
                                title="Úsalo solo cuando este partido sí se jugó pero la jornada se cerró antes de capturarlo (por ejemplo, por el cierre automático). Recalcula las posiciones de toda la categoría con el resultado correcto."
                              />
                            )}
                            {p.estado === 'no_jugado' && p.tipo === 'reto' && jornadaSeleccionada?.estado === 'cerrada' && (
                              <Btn
                                label="Eximir (no jugado)"
                                onClick={() => openModal('exentar-no-jugado', p)}
                                title="Úsalo solo cuando este partido de verdad NO se jugó (por decisión del club) y no quieres que ninguna de las dos parejas baje por inactividad. Deja el partido cancelado y recalcula la categoría sin penalizarlas."
                              />
                            )}
                          </div>
                        </td>
                      </tr>
                    </Fragment>
                  );
                });
              })()}
            </tbody>
          </table>
        </div>
      )}

      {/* Modal overlay */}
      {modal && selectedPartido && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.6)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 200,
            padding: 16,
          }}
          onClick={(e) => { if (e.target === e.currentTarget) closeModal(); }}
        >
          <div className="card" style={{ maxWidth: 500, width: '100%', padding: 24, maxHeight: '90vh', overflowY: 'auto' }}>
            <h3 style={{ fontSize: '1rem', fontWeight: 600, marginBottom: 16, textTransform: 'capitalize' }}>
              {modal} — {selectedPartido.retadora_nombres} vs {selectedPartido.retada_nombres}
            </h3>

            {error && <div className="toast toast-error" style={{ marginBottom: 12 }}>{error}</div>}

            {modal === 'resultado' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Captura el marcador de cada set jugado. La pareja que gane el partido sube una posición y la que
                  pierda baja una (se calcula automáticamente al guardar).
                </p>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, fontSize: '0.78rem', fontWeight: 700 }}>
                  <span style={{ width: 50 }} />
                  <span style={{ width: 60, textAlign: 'center' }}>{selectedPartido.retadora_nombres}</span>
                  <span style={{ visibility: 'hidden' }}>-</span>
                  <span style={{ width: 60, textAlign: 'center' }}>{selectedPartido.retada_nombres}</span>
                </div>
                {sets.map((s, i) => (
                  <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                    <span style={{ fontSize: '0.85rem', width: 50 }}>Set {i + 1}:</span>
                    <input
                      type="number"
                      min={0}
                      max={99}
                      className="form-input"
                      style={{ width: 60 }}
                      value={s.a}
                      onChange={(e) => {
                        const v = [...sets];
                        v[i] = { ...v[i], a: parseInt(e.target.value) || 0 };
                        setSets(v);
                      }}
                    />
                    <span>-</span>
                    <input
                      type="number"
                      min={0}
                      max={99}
                      className="form-input"
                      style={{ width: 60 }}
                      value={s.b}
                      onChange={(e) => {
                        const v = [...sets];
                        v[i] = { ...v[i], b: parseInt(e.target.value) || 0 };
                        setSets(v);
                      }}
                    />
                  </div>
                ))}
                <ModalActions onConfirm={handleResultado} onCancel={closeModal} loading={submitting} />
              </>
            )}

            {modal === 'corregir' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Este partido ya tenía un marcador capturado; aquí aparece precargado. Corrígelo y guarda — se
                  reemplaza por completo. Esto solo funciona mientras la jornada siga abierta; en cuanto se cierre,
                  ya no se podrá corregir desde aquí.
                </p>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, fontSize: '0.78rem', fontWeight: 700 }}>
                  <span style={{ width: 50 }} />
                  <span style={{ width: 60, textAlign: 'center' }}>{selectedPartido.retadora_nombres}</span>
                  <span style={{ visibility: 'hidden' }}>-</span>
                  <span style={{ width: 60, textAlign: 'center' }}>{selectedPartido.retada_nombres}</span>
                </div>
                {sets.map((s, i) => (
                  <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                    <span style={{ fontSize: '0.85rem', width: 50 }}>Set {i + 1}:</span>
                    <input
                      type="number"
                      min={0}
                      max={99}
                      className="form-input"
                      style={{ width: 60 }}
                      value={s.a}
                      onChange={(e) => {
                        const v = [...sets];
                        v[i] = { ...v[i], a: parseInt(e.target.value) || 0 };
                        setSets(v);
                      }}
                    />
                    <span>-</span>
                    <input
                      type="number"
                      min={0}
                      max={99}
                      className="form-input"
                      style={{ width: 60 }}
                      value={s.b}
                      onChange={(e) => {
                        const v = [...sets];
                        v[i] = { ...v[i], b: parseInt(e.target.value) || 0 };
                        setSets(v);
                      }}
                    />
                  </div>
                ))}
                <ModalActions onConfirm={handleCorregir} onCancel={closeModal} loading={submitting} confirmLabel="Guardar corrección" />
              </>
            )}

            {modal === 'resolver' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Úsalo solo cuando las dos parejas no se pusieron de acuerdo para jugar. Revisa las capturas de
                  pantalla que te hayan mandado y elige a quién le das el partido como ganadora; escribe el motivo
                  de tu decisión.
                </p>
                <div className="form-group">
                  <label className="form-label">Ganadora</label>
                  <select className="form-input" value={ganadoraId} onChange={(e) => setGanadoraId(e.target.value)}>
                    <option value="">Seleccionar</option>
                    <option value={selectedPartido.retadora_id}>{selectedPartido.retadora_nombres}</option>
                    <option value={selectedPartido.retada_id}>{selectedPartido.retada_nombres}</option>
                  </select>
                </div>
                <div className="form-group">
                  <label className="form-label">Nota (mínimo 10 caracteres)</label>
                  <textarea className="form-input" rows={3} maxLength={500} value={nota} onChange={(e) => setNota(e.target.value)} />
                </div>
                <ModalActions onConfirm={handleResolver} onCancel={closeModal} loading={submitting} />
              </>
            )}

            {modal === 'corregir-resolver' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Este partido se resolvió a mano y quedó con la ganadora equivocada. Elige la pareja correcta y
                  guarda — se reemplaza de inmediato. Esto solo funciona mientras la jornada siga abierta; en
                  cuanto se cierre, ya no se podrá corregir desde aquí.
                </p>
                <div className="form-group">
                  <label className="form-label">Ganadora correcta</label>
                  <select className="form-input" value={ganadoraId} onChange={(e) => setGanadoraId(e.target.value)}>
                    <option value="">Seleccionar</option>
                    <option value={selectedPartido.retadora_id}>{selectedPartido.retadora_nombres}</option>
                    <option value={selectedPartido.retada_id}>{selectedPartido.retada_nombres}</option>
                  </select>
                </div>
                <ModalActions onConfirm={handleCorregirResolver} onCancel={closeModal} loading={submitting} confirmLabel="Guardar corrección" />
              </>
            )}

            {modal === 'resultado-post-cierre' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Este partido sí se jugó, pero la jornada se cerró antes de capturarlo (quedó como
                  "no jugado" por error). Captura el marcador real: el sistema va a recalcular las
                  posiciones de TODA la categoría de esa semana con el resultado correcto, deshaciendo
                  la bajada injusta que les tocó a ambas parejas por "no jugar". Si hay más partidos de
                  esta misma categoría en el mismo caso, captúralos todos — el último que captures deja
                  las posiciones correctas.
                </p>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, fontSize: '0.78rem', fontWeight: 700 }}>
                  <span style={{ width: 50 }} />
                  <span style={{ width: 60, textAlign: 'center' }}>{selectedPartido.retadora_nombres}</span>
                  <span style={{ visibility: 'hidden' }}>-</span>
                  <span style={{ width: 60, textAlign: 'center' }}>{selectedPartido.retada_nombres}</span>
                </div>
                {sets.map((s, i) => (
                  <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                    <span style={{ fontSize: '0.85rem', width: 50 }}>Set {i + 1}:</span>
                    <input
                      type="number"
                      min={0}
                      max={99}
                      className="form-input"
                      style={{ width: 60 }}
                      value={s.a}
                      onChange={(e) => {
                        const v = [...sets];
                        v[i] = { ...v[i], a: parseInt(e.target.value) || 0 };
                        setSets(v);
                      }}
                    />
                    <span>-</span>
                    <input
                      type="number"
                      min={0}
                      max={99}
                      className="form-input"
                      style={{ width: 60 }}
                      value={s.b}
                      onChange={(e) => {
                        const v = [...sets];
                        v[i] = { ...v[i], b: parseInt(e.target.value) || 0 };
                        setSets(v);
                      }}
                    />
                  </div>
                ))}
                <ModalActions onConfirm={handleResultadoPostCierre} onCancel={closeModal} loading={submitting} confirmLabel="Capturar y recalcular" />
              </>
            )}

            {modal === 'exentar-no-jugado' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Este partido de verdad NO se jugó (por decisión del club), pero la jornada se cerró
                  antes y penalizó a ambas parejas por "no jugar", como si fuera inactividad normal.
                  Al confirmar, el partido queda cancelado (no cuenta para nada) y se recalcula TODA
                  la categoría de esa semana sin bajar a ninguna de las dos parejas.
                </p>
                <ModalActions onConfirm={handleExentarNoJugado} onCancel={closeModal} loading={submitting} confirmLabel="Eximir y recalcular" />
              </>
            )}

            {modal === 'deshacer-resolver' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Esto regresa el partido a "programado", como si no se hubiera resuelto — se borra la
                  ganadora y la nota del default. Úsalo cuando el partido en realidad sí se va a jugar:
                  después se captura normal con el botón "Resultado". Solo funciona mientras la jornada
                  siga abierta.
                </p>
                <ModalActions onConfirm={handleDeshacerResolver} onCancel={closeModal} loading={submitting} confirmLabel="Deshacer y dejar pendiente" />
              </>
            )}

            {modal === 'programar' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Opcional: anota el día, hora y número de cancha en que se jugará este partido, para que quede
                  registrado. No afecta el resultado ni el ranking.
                </p>
                <div className="form-group">
                  <label className="form-label">Fecha y hora</label>
                  <input type="datetime-local" className="form-input" value={fechaJuego} onChange={(e) => setFechaJuego(e.target.value)} />
                </div>
                <div className="form-group">
                  <label className="form-label">Cancha (1-12)</label>
                  <input type="number" min={1} max={12} className="form-input" value={cancha} onChange={(e) => setCancha(e.target.value)} />
                </div>
                <ModalActions onConfirm={handleProgramar} onCancel={closeModal} loading={submitting} />
              </>
            )}

            {modal === 'cancelar' && (
              <>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: 12 }}>
                  Cancela este partido por completo (por ejemplo, si se programó por error). No cuenta para el
                  ranking y ninguna pareja sube ni baja.
                </p>
                <div className="form-group">
                  <label className="form-label">Motivo (mínimo 5 caracteres)</label>
                  <textarea className="form-input" rows={3} maxLength={300} value={motivo} onChange={(e) => setMotivo(e.target.value)} />
                </div>
                <ModalActions onConfirm={handleCancelar} onCancel={closeModal} loading={submitting} confirmLabel="Cancelar partido" danger />
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Btn({
  label,
  onClick,
  danger,
  title,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  title?: string;
}) {
  return (
    <button
      className={`btn ${danger ? 'btn-danger' : 'btn-secondary'}`}
      onClick={onClick}
      title={title}
      style={{ fontSize: '0.75rem', padding: '4px 8px' }}
    >
      {label}
    </button>
  );
}

function ModalActions({
  onConfirm,
  onCancel,
  loading,
  confirmLabel = 'Confirmar',
  danger,
}: {
  onConfirm: () => void;
  onCancel: () => void;
  loading: boolean;
  confirmLabel?: string;
  danger?: boolean;
}) {
  return (
    <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
      <button className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} onClick={onConfirm} disabled={loading}>
        {loading ? 'Procesando…' : confirmLabel}
      </button>
      <button className="btn btn-secondary" onClick={onCancel} disabled={loading}>
        Cerrar
      </button>
    </div>
  );
}
