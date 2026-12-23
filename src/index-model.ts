// Controla que los vectores guardados sean del modelo que esta configurado.
// Compararlos con los de otro modelo no da error: da resultados sin sentido.

import { config } from "./config.ts";
import { pool } from "./db.ts";

type Stored = { model: string; dimensions: number };

async function storedModel(): Promise<Stored | undefined> {
  try {
    const result = await pool.query<Stored>("select model, dimensions from embedding_model");
    return result.rows[0];
  } catch (error) {
    // 42P01: la tabla no existe, o sea que faltan migraciones.
    if ((error as { code?: string }).code === "42P01") {
      throw new Error("La base no esta al dia. Corre `npm run migrate`.");
    }
    throw error;
  }
}

const matches = (stored: Stored) =>
  stored.model === config.embeddingModel && stored.dimensions === config.embeddingDimensions;

const describe = (stored: Stored) => `${stored.model} (${stored.dimensions})`;
const configured = `${config.embeddingModel} (${config.embeddingDimensions})`;

let checked = false;

// Para buscar. Se mira una vez por proceso: el modelo no cambia en el medio.
export async function assertSearchable(): Promise<void> {
  if (checked) return;
  const stored = await storedModel();
  if (!stored) throw new Error("Todavia no hay notas indexadas. Corre `npm run ingest`.");
  if (!matches(stored)) {
    throw new Error(
      `El indice se hizo con ${describe(stored)} y la configuracion pide ${configured}. ` +
        "Corre `npm run ingest -- --all`.",
    );
  }
  checked = true;
}

// Para indexar. Con --all y otro modelo vacia el indice antes de empezar: si la
// corrida se corta a la mitad, no quedan mezclados vectores de los dos.
export async function prepareIndex(force: boolean): Promise<void> {
  const stored = await storedModel();

  // En pgvector, atttypmod es la dimension declarada de la columna.
  const column = await pool.query<{ dimensions: number }>(
    `select atttypmod as dimensions from pg_attribute
      where attrelid = 'chunks'::regclass and attname = 'embedding'`,
  );
  const { dimensions } = column.rows[0];
  if (dimensions !== config.embeddingDimensions) {
    throw new Error(
      `La columna de vectores es de ${dimensions} y el modelo configurado da ` +
        `${config.embeddingDimensions}. Hace falta una migracion nueva que cambie la dimension.`,
    );
  }

  if (stored && matches(stored)) return;
  if (stored && !force) {
    throw new Error(
      `El indice se hizo con ${describe(stored)} y la configuracion pide ${configured}. ` +
        "Corre `npm run ingest -- --all` para rehacerlo entero.",
    );
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("delete from notes");
    await client.query("delete from embedding_model");
    await client.query("insert into embedding_model (model, dimensions) values ($1, $2)", [
      config.embeddingModel,
      config.embeddingDimensions,
    ]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
