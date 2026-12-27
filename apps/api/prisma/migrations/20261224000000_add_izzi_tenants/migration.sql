-- CreateTable
CREATE TABLE "izzi_tenants" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "izziWorkspaceId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "izzi_tenants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "izzi_tenants_workspaceId_key" ON "izzi_tenants"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "izzi_tenants_accountId_izziWorkspaceId_key" ON "izzi_tenants"("accountId", "izziWorkspaceId");

-- AddForeignKey
ALTER TABLE "izzi_tenants" ADD CONSTRAINT "izzi_tenants_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
