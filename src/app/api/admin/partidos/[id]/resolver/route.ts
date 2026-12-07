import { requireAdmin } from '@/lib/auth';
import { clientIp, json, readJson, route, assertSameOrigin } from '@/lib/http';
import { corregirResolucionSchema, resolverSchema, uuidSchema } from '@/lib/validation';
import { corregirResolucion, deshacerResolucion, resolverPorClub } from '@/lib/ranking/service';

export const POST = route(async (req, { params }: { params: { id: string } }) => {
  assertSameOrigin(req);
  const ip = clientIp(req);
  const admin = await requireAdmin(req, ip);
  const id = uuidSchema.parse(params.id);
  const body = await readJson(req);
  const { ganadoraId, nota } = resolverSchema.parse(body);
  await resolverPorClub(id, ganadoraId, nota, { id: admin.id, label: admin.email, ip: admin.ip });
  return json({ ok: true });
});

// Corrige la ganadora de un partido ya resuelto por el club, solo mientras su jornada siga abierta.
export const PUT = route(async (req, { params }: { params: { id: string } }) => {
  assertSameOrigin(req);
  const ip = clientIp(req);
  const admin = await requireAdmin(req, ip);
  const id = uuidSchema.parse(params.id);
  const body = await readJson(req);
  const { ganadoraId } = corregirResolucionSchema.parse(body);
  await corregirResolucion(id, ganadoraId, { id: admin.id, label: admin.email, ip: admin.ip });
  return json({ ok: true });
});

// Deshace la resolución del partido y lo regresa a "programado", solo mientras la jornada siga abierta.
export const DELETE = route(async (req, { params }: { params: { id: string } }) => {
  assertSameOrigin(req);
  const ip = clientIp(req);
  const admin = await requireAdmin(req, ip);
  const id = uuidSchema.parse(params.id);
  await deshacerResolucion(id, { id: admin.id, label: admin.email, ip: admin.ip });
  return json({ ok: true });
});
