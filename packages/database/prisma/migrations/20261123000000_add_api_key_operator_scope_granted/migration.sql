-- Two statements: a default on ADD COLUMN would write false into each existing row. Existing keys stay
-- NULL and keep operator scope, and each new row is not granted until the hub writes the marker.
ALTER TABLE "apikey" ADD COLUMN "operatorScopeGranted" BOOLEAN;
ALTER TABLE "apikey" ALTER COLUMN "operatorScopeGranted" SET DEFAULT false;
