import { HttpException, HttpStatus, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { CrmConnection } from '@prisma/client';
import { decryptApiSecret } from '../common/utils/secret';

const TIMEOUT_MS = 8_000;

export class CrmUnavailableException extends ServiceUnavailableException {
  constructor(name: string) { super(`Sin conexión con ${name}. Intenta de nuevo en un momento.`); }
}

// El CRM respondió 409: alguien la tomó o la cambió antes. `data` es la respuesta actual.
export class CrmConflict extends Error {
  constructor(message: string, readonly reason: string, readonly data: unknown) { super(message); }
}

@Injectable()
export class CrmClientService {
  private readonly logger = new Logger(CrmClientService.name);

  // `email` es siempre el del usuario en la base de BrainWSP, nunca un dato del navegador.
  async fetch(connection: CrmConnection, email: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${connection.baseUrl}/api/integrations/brainwsp${path}`, {
        method: init.method ?? 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${decryptApiSecret(connection.tokenEncrypted)}`,
          'X-Usuario-Correo': email.toLowerCase(),
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        // Una redirección llevaría el token a otra dirección.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn(`CRM ${connection.id} no responde: ${error instanceof Error ? error.name : 'error'}`);
      throw new CrmUnavailableException(connection.name);
    }
    if (response.ok) return response;

    if (response.status === 404) throw new NotFoundException('Ya no está disponible');
    if (response.status === 409 || response.status === 422) {
      const body = (await response.json().catch(() => ({}))) as { message?: string; motivo?: string; data?: unknown };
      const message = typeof body.message === 'string' ? body.message : 'No se pudo completar la acción';
      if (response.status === 409) throw new CrmConflict(message, body.motivo === 'tomada' ? 'tomada' : 'cambio', body.data);
      throw new HttpException(message, HttpStatus.UNPROCESSABLE_ENTITY);
    }
    if (response.status === 429) throw new HttpException('Demasiadas consultas seguidas. Espera un momento.', HttpStatus.TOO_MANY_REQUESTS);
    // Un 401 del CRM es un token mal configurado, no la sesión del usuario: si pasara tal cual,
    // el panel cerraría la sesión.
    this.logger.warn(`CRM ${connection.id} respondió ${response.status}`);
    throw new CrmUnavailableException(connection.name);
  }

  async json<T>(connection: CrmConnection, email: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const response = await this.fetch(connection, email, path, init);
    try {
      return (await response.json()) as T;
    } catch {
      this.logger.warn(`CRM ${connection.id} no respondió JSON`);
      throw new CrmUnavailableException(connection.name);
    }
  }
}
