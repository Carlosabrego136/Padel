import { requireAdmin } from '@/lib/auth';
import { clientIp, json, readJson, route, assertSameOrigin } from '@/lib/http';
import { resultadoSchema, uuidSchema } from '@/lib/validation';
import { registrarResultado, corregirResultado, corregirResultadoJornadaCerrada } from '@/lib/ranking/service';

export const POST = route(async (req, { params }: { params: { id: string } }) => {
  assertSameOrigin(req);
  const ip = clientIp(req);
  const admin = await requireAdmin(req, ip);
  const id = uuidSchema.parse(params.id);
  const body = await readJson(req);
  const { sets } = resultadoSchema.parse(body);
  const resultado = await registrarResultado(id, sets, { id: admin.id, label: admin.email, ip: admin.ip });
  return json({ ok: true, resultado });
});

// Corrige el marcador de un partido ya jugado, solo mientras su jornada siga abierta.
export const PUT = route(async (req, { params }: { params: { id: string } }) => {
  assertSameOrigin(req);
  const ip = clientIp(req);
  const admin = await requireAdmin(req, ip);
  const id = uuidSchema.parse(params.id);
  const body = await readJson(req);
  const { sets } = resultadoSchema.parse(body);
  const resultado = await corregirResultado(id, sets, { id: admin.id, label: admin.email, ip: admin.ip });
  return json({ ok: true, resultado });
});

// Captura el resultado real de un partido de reto que quedó "no_jugado" porque la jornada se
// cerró por error (por ejemplo, el cron la cerró) antes de que se capturara. Recalcula toda la
// categoría de esa jornada con el resultado correcto incluido.
export const PATCH = route(async (req, { params }: { params: { id: string } }) => {
  assertSameOrigin(req);
  const ip = clientIp(req);
  const admin = await requireAdmin(req, ip);
  const id = uuidSchema.parse(params.id);
  const body = await readJson(req);
  const { sets } = resultadoSchema.parse(body);
  const resultado = await corregirResultadoJornadaCerrada(id, sets, { id: admin.id, label: admin.email, ip: admin.ip });
  return json({ ok: true, resultado });
});
