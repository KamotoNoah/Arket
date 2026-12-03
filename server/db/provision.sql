-- Supply database, app_role, network, coordinator with psql -v.
-- Run as the cluster administrator in a maintenance database.
\set ON_ERROR_STOP on
CREATE ROLE :"app_role" LOGIN;
CREATE DATABASE :"database";
REVOKE ALL ON DATABASE :"database" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database" TO :"app_role";
\connect :database
\ir identity.sql
