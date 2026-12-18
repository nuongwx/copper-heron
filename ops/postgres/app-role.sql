create role app login password 'app' nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

revoke all on database app from public;
grant connect on database app to app;

revoke create on schema public from public;
grant usage on schema public to app;

grant select, insert, update on all tables in schema public to app;
grant usage, select on all sequences in schema public to app;

alter default privileges for role owner in schema public
  grant select, insert, update on tables to app;
alter default privileges for role owner in schema public
  grant usage, select on sequences to app;
