import { requireAdmin } from '@/lib/auth';
import { clientIp, json, route, assertSameOrigin } from '@/lib/http';
import { uuidSchema } from '@/lib/validation';
import { exentarPartidoJornadaCerrada } from '@/lib/ranking/service';

// Exime de la penalización por inactividad a un partido de reto que genuinamente NO se jugó
// (por decisión del club) pero que el cierre automático de la jornada marcó "no_jugado" y
// penalizó igual que a cualquier partido sin jugar por descuido. No hay marcador que capturar:
// el partido queda "cancelado" y se recalcula toda la categoría sin penalizar a ninguna de las
// dos parejas de ese partido.
export const POST = route(async (req, { params }: { params: { id: string } }) => {
  assertSameOrigin(req);
  const ip = clientIp(req);
  const admin = await requireAdmin(req, ip);
  const id = uuidSchema.parse(params.id);
  const resultado = await exentarPartidoJornadaCerrada(id, { id: admin.id, label: admin.email, ip: admin.ip });
  return json({ ok: true, resultado });
});
