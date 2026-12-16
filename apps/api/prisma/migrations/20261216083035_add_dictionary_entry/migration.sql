-- Standard data dictionary (ADR-008): global curated codes (tenant_id NULL)
-- plus per-tenant extensions. Seed content lands in separate data migrations.

-- CreateEnum
CREATE TYPE "dictionary_system_enum" AS ENUM ('LOINC', 'SNOMED', 'ICD10', 'LOCAL');

-- CreateEnum
CREATE TYPE "dictionary_status_enum" AS ENUM ('ACTIVE', 'RETIRED');

-- CreateTable
CREATE TABLE "dictionary_entry" (
    "id" UUID NOT NULL,
    "tenant_id" UUID,
    "system" "dictionary_system_enum" NOT NULL,
    "system_uri" VARCHAR(255),
    "code" VARCHAR(100) NOT NULL,
    "display" VARCHAR(500) NOT NULL,
    "synonyms" TEXT,
    "category" VARCHAR(100),
    "status" "dictionary_status_enum" NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "dictionary_entry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dictionary_entry_system_status_idx" ON "dictionary_entry"("system", "status");

-- CreateIndex
CREATE INDEX "dictionary_entry_system_code_idx" ON "dictionary_entry"("system", "code");

-- CreateIndex
-- NULLS NOT DISTINCT (PostgreSQL 15+): global rows have tenant_id NULL and
-- non-LOCAL rows have system_uri NULL; with default NULL semantics the same
-- global code could be inserted twice. Prisma models this as a plain
-- @@unique, which matches column-wise.
CREATE UNIQUE INDEX "dictionary_entry_tenant_id_system_system_uri_code_key" ON "dictionary_entry"("tenant_id", "system", "system_uri", "code") NULLS NOT DISTINCT;

-- AddForeignKey
ALTER TABLE "dictionary_entry" ADD CONSTRAINT "dictionary_entry_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
