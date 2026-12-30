import type { PrismaService } from '../../prisma/prisma.service';

// La sesión (JWT) dura 12 h, o 30 días con «Recuérdame»: que la firma sea válida no basta, hay
// que mirar en la base que el usuario siga existiendo y activo. Si la base falla, el error sube
// tal cual (500) — nunca un 401, que cerraría la sesión de todos por una caída momentánea.
export async function isActiveUser(prisma: PrismaService, userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { active: true } });
  return !!user?.active;
}
