-- Run once as the provisioning administrator, connected to an empty database.
-- The defaults match the local Mutinynet development coordinator.
\set ON_ERROR_STOP on
\if :{?network}
\else
  \set network mutinynet
\endif
\if :{?coordinator}
\else
  \set coordinator arket-local-v1
\endif
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_')
     OR EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace) THEN
    RAISE EXCEPTION 'deployment identity requires an empty database';
  END IF;
END $$;
CREATE SCHEMA arket_deployment;
CREATE TABLE arket_deployment.identity (
  singleton boolean PRIMARY KEY CHECK (singleton),
  network text NOT NULL CHECK (network IN ('mutinynet','mainnet')),
  coordinator text NOT NULL CHECK (length(coordinator)>0)
);
INSERT INTO arket_deployment.identity VALUES (true, :'network', :'coordinator');
\if :{?app_role}
  GRANT USAGE ON SCHEMA arket_deployment TO :"app_role";
  GRANT SELECT ON arket_deployment.identity TO :"app_role";
  CREATE SCHEMA arket_v1 AUTHORIZATION :"app_role";
\endif
COMMIT;
