-- QR codes (owner, 2026-12-24): a printed code points at a fixed address (slug); where it leads can change any time.
CREATE TABLE "qr_links" (
    "id" UUID NOT NULL,
    "slug" VARCHAR(20) NOT NULL,
    "name" TEXT NOT NULL,
    "targetUrl" TEXT NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "qr_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "qr_links_slug_key" ON "qr_links"("slug");
