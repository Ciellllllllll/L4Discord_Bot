import { Pool } from "pg";
import type { ZetaConfig } from "./config.js";

export function createZetaPool(config: Pick<ZetaConfig, "databaseUrl">): Pool {
  return new Pool({
    connectionString: config.databaseUrl,
    application_name: "l4-zeta-web",
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
  });
}
