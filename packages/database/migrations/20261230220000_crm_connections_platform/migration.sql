-- La conexión con cada CRM pasa a ser de la plataforma (antes, de una empresa): las vendedoras
-- están en empresas distintas. En producción la tabla está vacía.
-- DropForeignKey
ALTER TABLE "CrmConnection" DROP CONSTRAINT "CrmConnection_companyId_fkey";

-- DropIndex
DROP INDEX "CrmConnection_companyId_name_key";

-- AlterTable
ALTER TABLE "CrmConnection" DROP COLUMN "companyId";

-- CreateTable
CREATE TABLE "CrmConnectionUser" (
    "connectionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrmConnectionUser_pkey" PRIMARY KEY ("connectionId","userId")
);

-- CreateIndex
CREATE INDEX "CrmConnectionUser_userId_idx" ON "CrmConnectionUser"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "CrmConnection_name_key" ON "CrmConnection"("name");

-- AddForeignKey
ALTER TABLE "CrmConnectionUser" ADD CONSTRAINT "CrmConnectionUser_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "CrmConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmConnectionUser" ADD CONSTRAINT "CrmConnectionUser_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
