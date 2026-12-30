# Seguridad

## Credenciales de integración

`APP KEY` identifica públicamente una integración. `AUTH KEY` es un secreto aleatorio de alta entropía. El servidor almacena dos cosas sobre él:

```text
authHash          = SHA256(CREDENTIAL_HASH_PEPPER + ':' + AUTH_KEY)          # autentica las peticiones entrantes, irreversible
authKeyEncrypted  = AES-256-GCM(SHA256(CREDENTIAL_ENCRYPTION_KEY), AUTH_KEY) # reversible, solo para el botón "ver AUTH KEY" del panel
```

`authHash` es lo único que se usa para validar peticiones de BrainPOS/ERP — nunca se descifra `authKeyEncrypted` en esa ruta. `authKeyEncrypted` solo se descifra cuando un OWNER/ADMIN pide verlo desde el panel (`GET /api-credentials/:id/reveal`), y cada vez que eso pasa se registra en `AuditLog`. Credenciales creadas antes de que existiera esta función no tienen `authKeyEncrypted` — hay que regenerarlas para poder verlas.

## Cambiar CREDENTIAL_ENCRYPTION_KEY

Cifra `ApiCredential.authKeyEncrypted`, `GoogleCalendarIntegration.accessToken` y `refreshToken`, `SystemSettings.smtpPassEnc` y `CrmConnection.tokenEncrypted` y `secretEncrypted`. También firma los enlaces de los correos del widget. Solo la usa el `api`; el worker no. No interviene en la autenticación de las integraciones, que depende de `authHash`.

1. En el `.env`, pon la clave nueva en `CREDENTIAL_ENCRYPTION_KEY` y la anterior en `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS`. Si nunca hubo una, la anterior es el valor por defecto del código (`FALLBACK_ENCRYPTION_KEY` en `secret.ts`).
2. Vuelve a crear el contenedor `api`. Desde ahí escribe con la nueva y lee con las dos.
3. En el contenedor: `node apps/api/dist/common/credential-key.cli.js check` (solo cuenta) y luego `apply` (vuelve a cifrar). Se puede repetir.
4. Cuando `check` diga que no queda nada pendiente, `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS` solo sirve para los enlaces de correos ya enviados. Al quitarla dejan de valer.

## Sesiones Baileys

Las credenciales y Signal keys se serializan con `BufferJSON` y se guardan en PostgreSQL. En producción se recomienda cifrar además estas columnas con una llave KMS/Envelope Encryption.

## Reglas obligatorias de producción

- TLS 1.2+ para API/panel.
- PostgreSQL y Redis sin exposición pública.
- Contraseñas distintas a las del compose local.
- Firewall entre servicios.
- Secret Manager para JWT/pepper/KMS.
- Auditoría para cambios administrativos.
- Rate limiting por IP + APP KEY.
- Allowlist opcional por IP para clientes ERP.
- Firma HMAC en webhooks.
- Política de retención/borrado de mensajes y multimedia.
- Backups cifrados.
