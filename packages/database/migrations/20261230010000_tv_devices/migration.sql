-- Televisores conectados al tablero con código de acceso. Solo agrega una tabla nueva
-- (compatible con la versión anterior).
CREATE TABLE "TvDevice" (
    "id" TEXT NOT NULL,
    "companyId" TEXT,
    "name" TEXT,
    "code" TEXT,
    "codeExpiresAt" TIMESTAMP(3),
    "secretHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3),
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TvDevice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TvDevice_code_key" ON "TvDevice"("code");
CREATE INDEX "TvDevice_companyId_status_idx" ON "TvDevice"("companyId", "status");
CREATE INDEX "TvDevice_status_createdAt_idx" ON "TvDevice"("status", "createdAt");

ALTER TABLE "TvDevice" ADD CONSTRAINT "TvDevice_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
