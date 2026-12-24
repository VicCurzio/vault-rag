import pg from "pg";

import { config } from "./config.ts";

// ef_search es cuantos candidatos explora el indice de vectores. El default de
// pgvector es 40: pedirle mas filas que eso devuelve 40, sin avisar.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  options: `-c hnsw.ef_search=${config.searchCandidates}`,
});

// pgvector espera el literal '[1,2,3]'. Lo armamos en un solo lugar para que
// ningun llamador invente su propio formato.
export function toVector(values: number[]): string {
  return `[${values.join(",")}]`;
}
