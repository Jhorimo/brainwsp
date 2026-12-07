-- Empresa "solo envío": sus líneas se usan únicamente para mandar por API; no se guarda lo
-- que reciben y su historial se borra solo (apagado por defecto).
ALTER TABLE "Company" ADD COLUMN "sendOnly" BOOLEAN NOT NULL DEFAULT false;
