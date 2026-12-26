-- The admin dashboard's Sims page (src/admin/sim-views.ts) shows the sim
-- node's hourly reports. The dashboard connects as ${APP_ROLE}, so that role
-- may now read them: counts and milliseconds only, as 005 says. Writing stays
-- the sim role's alone.

GRANT SELECT ON sim_reports TO ${APP_ROLE};
