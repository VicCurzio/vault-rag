// Indexa el vault: recorre los .md, los parte en pedazos, calcula un vector
// por pedazo y lo guarda.
//
//   npm run ingest            indexa todo lo que cambio
//   npm run ingest -- --all   reindexa todo, aunque no haya cambiado
//   npm run ingest -- --limit 50
//
// Es incremental por el hash del archivo: calcular embeddings es lo unico caro
// de todo el proyecto, asi que una nota que no cambio no se vuelve a embeber.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";

import { parseNote } from "./chunk.ts";
import { config } from "./config.ts";
import { pool, toVector } from "./db.ts";
import { embed } from "./embed.ts";
import { prepareIndex } from "./index-model.ts";

const IGNORED = new Set([".git", ".obsidian", "node_modules", ".claude", "dist", "build"]);
const BATCH = 16;

const args = process.argv.slice(2);
const force = args.includes("--all");
const limitIndex = args.indexOf("--limit");
const limit = limitIndex === -1 ? Infinity : Number(args[limitIndex + 1]);

if (limitIndex !== -1 && !(Number.isInteger(limit) && limit > 0)) {
  console.error("--limit necesita un numero entero mayor que cero. Ejemplo: npm run ingest -- --limit 50");
  process.exit(1);
}

async function walk(dir: string, found: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, found);
    else if (entry.name.endsWith(".md")) found.push(full);
  }
  return found;
}

const toRelative = (file: string) => relative(config.vaultPath, file).replaceAll("\\", "/");

if (!existsSync(config.vaultPath)) {
  console.error(`No existe la carpeta de VAULT_PATH: ${config.vaultPath}. Corregila en .env.`);
  process.exit(1);
}

const all = await walk(config.vaultPath);
const allowed = all.filter((file) => !config.isExcluded(toRelative(file)));
const files = allowed.slice(0, limit);

console.log(`${all.length} notas encontradas en ${config.vaultPath}`);

// Una carpeta sin notas casi siempre es una ruta equivocada o un disco sin
// montar. Se corta aca porque lo que sigue borra del indice lo que no encontro.
if (all.length === 0) {
  console.error("No hay ningun .md en esa carpeta. No se toco el indice; revisa VAULT_PATH en .env.");
  process.exit(1);
}

await prepareIndex(force);

// No volver a indexar una nota no alcanza: lo que ya esta guardado seguiria
// saliendo en las busquedas. Se saca lo que ya no existe en la carpeta y lo que
// quedo en EXCLUDE_PATHS. Se compara contra todas las notas y no contra las que
// recorta --limit, que solo acota cuanto se indexa.
const current = new Set(allowed.map(toRelative));
const indexedNotes = await pool.query<{ id: string; path: string }>("select id, path from notes");
const toRemove = indexedNotes.rows.filter((row) => !current.has(row.path));

if (toRemove.length > 0) {
  await pool.query("delete from notes where id = any($1::bigint[])", [
    toRemove.map((row) => row.id),
  ]);
  const byExclusion = toRemove.filter((row) => config.isExcluded(row.path)).length;
  if (byExclusion > 0) console.log(`${byExclusion} notas ya indexadas se borraron por EXCLUDE_PATHS.`);
  if (toRemove.length > byExclusion) {
    console.log(`${toRemove.length - byExclusion} notas que ya no existen se sacaron del indice.`);
  }
}

if (config.excluded.length > 0) {
  console.log(`${all.length - allowed.length} notas excluidas por EXCLUDE_PATHS.`);
}

let indexed = 0;
let skipped = 0;
let emptied = 0;
let chunkCount = 0;
const failed: string[] = [];

async function indexNote(file: string): Promise<void> {
  const raw = readFileSync(file, "utf8");
  const path = toRelative(file);
  const hash = createHash("sha256").update(raw).digest("hex");

  const existing = await pool.query<{ id: string; hash: string }>(
    "select id, hash from notes where path = $1",
    [path],
  );

  if (!force && existing.rows[0]?.hash === hash) {
    skipped += 1;
    return;
  }

  const { title, chunks } = parseNote(raw, basename(file, ".md"));
  if (chunks.length === 0) {
    // Una nota que quedo vacia sale del indice: si no, su texto viejo seguiria
    // apareciendo en las busquedas y el agente citaria algo que ya no esta.
    if (existing.rows[0]) {
      await pool.query("delete from notes where id = $1", [existing.rows[0].id]);
      emptied += 1;
      return;
    }
    skipped += 1;
    return;
  }

  // Lo que se embebe no es lo mismo que lo que se guarda.
  //
  // Guardamos el texto limpio, para citarlo tal cual. Pero el vector se calcula
  // sobre el texto CON su titulo y su encabezado adelante, porque un pedazo
  // suelto no sabe de que nota salio: la seccion "Contexto" del ADR que elige
  // Drizzle no menciona a Drizzle por ningun lado, y sin el titulo es
  // indistinguible de la seccion "Contexto" de cualquier otro ADR.
  const forEmbedding = chunks.map((chunk) =>
    [title, chunk.heading, chunk.content].filter(Boolean).join("\n"),
  );

  const vectors: number[][] = [];
  for (let i = 0; i < chunks.length; i += BATCH) {
    vectors.push(...(await embed(forEmbedding.slice(i, i + BATCH), "passage")));
  }

  const client = await pool.connect();

  // Nota y pedazos entran juntos o no entra ninguno: si el proceso se corta a
  // la mitad, la nota no queda registrada como indexada con la mitad de sus
  // pedazos adentro.
  try {
    await client.query("begin");

    const note = await client.query<{ id: string }>(
      `insert into notes (path, title, hash) values ($1, $2, $3)
       on conflict (path) do update set title = excluded.title,
                                        hash = excluded.hash,
                                        indexed_at = now()
       returning id`,
      [path, title, hash],
    );

    const noteId = note.rows[0].id;
    await client.query("delete from chunks where note_id = $1", [noteId]);

    for (const [i, chunk] of chunks.entries()) {
      await client.query(
        `insert into chunks (note_id, ord, heading, content, embedding)
         values ($1, $2, $3, $4, $5)`,
        [noteId, chunk.ord, chunk.heading, chunk.content, toVector(vectors[i])],
      );
    }

    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }

  indexed += 1;
  chunkCount += chunks.length;
  if (indexed % 10 === 0) console.log(`  ${indexed} notas indexadas...`);
}

// Una nota que falla no frena a las demas. La que ya estaba indexada conserva su
// version anterior, y se reintenta en la proxima corrida porque su hash no cambio.
for (const file of files) {
  try {
    await indexNote(file);
  } catch (error) {
    failed.push(toRelative(file));
    console.error(`  fallo ${toRelative(file)}: ${error instanceof Error ? error.message : error}`);
  }
}

// La marca de "esto es historia" se recalcula siempre, sobre todas las notas ya
// guardadas: depende de la ruta y no del contenido, asi que cambiar
// DEMOTE_PATHS no tiene por que obligar a volver a calcular ningun vector.
//
// Va despues de guardar las notas, para que alcance a las nuevas, y corre aunque
// la lista este vacia, para que vaciar DEMOTE_PATHS tambien desmarque.
const stored = await pool.query<{ id: string; path: string }>("select id, path from notes");
const demotedIds = stored.rows.filter((row) => config.isDemoted(row.path)).map((row) => row.id);

await pool.query(
  `update notes set demoted = (id = any($1::bigint[]))
    where demoted <> (id = any($1::bigint[]))`,
  [demotedIds],
);
if (config.demoted.length > 0) {
  console.log(`${demotedIds.length} notas marcadas como historia por DEMOTE_PATHS.`);
}

if (emptied > 0) console.log(`${emptied} notas que quedaron vacias se sacaron del indice.`);
console.log(`Listo: ${indexed} notas indexadas (${chunkCount} pedazos), ${skipped} sin cambios.`);
if (failed.length > 0) {
  console.error(`${failed.length} notas fallaron y no se actualizaron: ${failed.join(", ")}`);
  process.exitCode = 1;
}
await pool.end();
