#!/bin/sh
set -eu

# Runs only on fresh Postgres data volumes. Existing volumes can be reset with:
#   docker compose down -v && docker compose up -d

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-'EOSQL'
  CREATE SCHEMA IF NOT EXISTS extensions;
  CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA extensions;
  CREATE EXTENSION IF NOT EXISTS unaccent SCHEMA extensions;
EOSQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-'EOSQL'
  SELECT format('CREATE DATABASE %I OWNER %I', 'perca_test', CURRENT_USER)
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'perca_test')\gexec
EOSQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname perca_test <<-'EOSQL'
  CREATE SCHEMA IF NOT EXISTS extensions;
  CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA extensions;
  CREATE EXTENSION IF NOT EXISTS unaccent SCHEMA extensions;
EOSQL
