// El agente: el loop completo, sin framework.
//
// Son pocas lineas a proposito. Un agente es esto y nada mas:
//
//   1. se le manda la pregunta y la lista de herramientas que puede usar
//   2. el modelo contesta "usa esta herramienta con estos argumentos"
//   3. nosotros la ejecutamos y le devolvemos el resultado
//   4. vuelve al paso 2 hasta que contesta con texto en vez de pedir otra
//
// La diferencia entre esto y pegarle los documentos a la pregunta es que acá
// decide el modelo: puede buscar, leer lo que vino, y volver a buscar con
// otras palabras si lo que trajo no alcanza.

import Anthropic from "@anthropic-ai/sdk";

import { citationProblem, isRefusal } from "./citations.ts";
import { config } from "./config.ts";
import { search } from "./search.ts";

// El modelo elige cuantos fragmentos pedir, y cada uno se paga en la vuelta
// siguiente: sin tope, un pedido de 500 mete medio vault en el contexto.
const MAX_FRAGMENTS = 10;

// Cuantas busquedas puede hacer por pregunta. El prompt tambien lo dice, pero ahi
// es un pedido: el que lo hace cumplir es este numero. Cuentan las que fallan y
// las que pide varias en una misma vuelta.
const MAX_SEARCHES = 4;

// La regla central del proyecto, escrita donde se aplica. Si esto se afloja,
// el sistema deja de servir: un RAG que inventa es peor que no tener nada,
// porque suena igual de seguro cuando acierta y cuando no.
const SYSTEM = `Respondes preguntas sobre las notas personales de alguien, usando unicamente la herramienta search_vault.

Reglas que no se rompen:
- Nunca respondes algo que no hayas leido en un resultado de search_vault.
- Toda afirmacion lleva al lado la nota de la que salio, entre parentesis, con su ruta.
- Si lo que buscaste no alcanza, buscas otra vez con otras palabras (hasta ${MAX_SEARCHES} busquedas).
- Si despues de buscar no esta la respuesta, decis exactamente: "No encontre eso en las notas." y nada mas. No completas con lo que sabes del mundo.
- No inventas rutas de notas.

Respondes corto y directo, en español.`;

const TOOLS: Anthropic.Tool[] = [
  {
    name: "search_vault",
    description:
      "Busca por significado en las notas y devuelve los fragmentos mas parecidos a la consulta. " +
      "Funciona mejor con una frase que describa la idea buscada que con una sola palabra suelta.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Lo que se quiere encontrar, en lenguaje natural." },
        limit: { type: "number", description: "Cuantos fragmentos traer. Por defecto 5, maximo 10." },
      },
      required: ["query"],
    },
  },
];

async function runTool(input: { query: string; limit?: number }): Promise<{ text: string; paths: string[] }> {
  const all = await search(input.query, Math.min(Math.max(Math.trunc(Number(input.limit)) || 5, 1), MAX_FRAGMENTS));

  // El corte por distancia se aplica aca y no en search(): la busqueda cruda
  // sirve para medir y para explorar, y queremos verla sin filtrar. Lo que no
  // puede pasar es que un fragmento lejano llegue al modelo pareciendo una
  // fuente, porque entonces contesta con eso.
  const hits = all.filter((hit) => hit.distance <= config.absentThreshold);

  if (hits.length === 0) {
    const text =
      all.length === 0
        ? "Sin resultados."
        : `Sin resultados suficientemente cercanos (el mas parecido quedo a ${all[0].distance.toFixed(3)}, y el corte es ${config.absentThreshold}). No hay respuesta a esto en las notas.`;
    return { text, paths: [] };
  }

  const text = hits
    .map((hit, i) => {
      const where = hit.heading ? `${hit.title} > ${hit.heading}` : hit.title;
      return `[${i + 1}] ${where}\nruta: ${hit.path}\ndistancia: ${hit.distance.toFixed(3)}\n${hit.content}`;
    })
    .join("\n\n---\n\n");

  return { text, paths: hits.map((hit) => hit.path) };
}

export type AgentResult = {
  answer: string;
  searches: string[];
  // Las rutas que la herramienta llego a mostrarle. Sirven para una pregunta
  // que no se puede contestar mirando solo el texto: una nota que cito, le
  // llego de verdad, o se la invento?
  sources: string[];
  // El texto completo que le devolvieron las busquedas.
  seen: string;
  // La respuesta no tenia fuente valida y no se muestra.
  withheld: boolean;
};

export async function ask(question: string, maxTurns = MAX_SEARCHES + 2): Promise<AgentResult> {
  if (!config.anthropicApiKey) {
    throw new Error("Falta ANTHROPIC_API_KEY en .env (la busqueda y los evals no la necesitan).");
  }

  const client = new Anthropic({ apiKey: config.anthropicApiKey });
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
  const searches: string[] = [];
  const sources = new Set<string>();
  let seen = "";
  let attempts = 0;
  let succeeded = 0;
  let lastError: unknown;
  let corrected = false;

  const finish = (answer: string, withheld = false): AgentResult => ({
    answer,
    searches,
    sources: [...sources],
    seen,
    withheld,
  });

  for (let turn = 0; turn < maxTurns; turn += 1) {
    const response = await client.messages.create({
      model: config.answerModel,
      max_tokens: 1024,
      system: SYSTEM,
      tools: TOOLS,
      // Gastadas las busquedas, lo unico que puede hacer es contestar.
      tool_choice: { type: attempts < MAX_SEARCHES ? "auto" : "none" },
      messages,
    });

    const toolUses = response.content.filter((block) => block.type === "tool_use");

    // Sin pedidos de herramienta, el modelo ya contesto. Falta ver si lo que
    // contesto se puede mostrar.
    if (toolUses.length === 0) {
      // Si no anduvo ninguna busqueda, "no encontre eso" seria mentira: no se
      // busco. El que pregunta tiene que ver el error.
      if (succeeded === 0 && lastError) throw lastError;

      const answer = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();

      // Sin haber buscado no vale ni siquiera decir que no esta.
      const problem =
        succeeded === 0
          ? "no buscaste en las notas"
          : isRefusal(answer)
            ? null
            : citationProblem(answer, sources, seen);

      if (problem === null) {
        // Una respuesta cortada puede haber perdido justo la cita del final. Se
        // avisa en vez de mostrarla como si estuviera entera.
        return finish(
          response.stop_reason === "max_tokens"
            ? `${answer}\n\n[Respuesta cortada: llego al tope de largo.]`
            : answer,
        );
      }

      // Una sola oportunidad de corregirla. Si vuelve mal, no se muestra: es la
      // regla del proyecto, y aca no depende de que el modelo haga caso.
      if (corrected || response.content.length === 0) break;
      corrected = true;
      messages.push(
        { role: "assistant", content: response.content },
        {
          role: "user",
          content:
            `Esa respuesta no se puede mostrar: ${problem}. Volve a contestar la pregunta original ` +
            "usando solo lo que devolvio search_vault, con la ruta de la nota al lado de cada " +
            'afirmacion. Si no esta, responde solo "No encontre eso en las notas."',
        },
      );
      continue;
    }

    messages.push({ role: "assistant", content: response.content });
    const results: Anthropic.ToolResultBlockParam[] = [];

    for (const use of toolUses) {
      const reply = (content: string, is_error = false) =>
        results.push({ type: "tool_result", tool_use_id: use.id, content, is_error });

      if (attempts >= MAX_SEARCHES) {
        reply("Ya se usaron todas las busquedas. Contesta con lo que encontraste.", true);
        continue;
      }
      attempts += 1;

      const input = use.input as { query?: unknown; limit?: number };
      if (use.name !== "search_vault" || typeof input.query !== "string" || !input.query.trim()) {
        reply("Pedido invalido: hay que usar search_vault con un texto en `query`.", true);
        continue;
      }

      searches.push(input.query);

      // Cada pedido de herramienta necesita su resultado, aunque sea un error:
      // asi una busqueda que falla no tira abajo las que anduvieron.
      try {
        const { text, paths } = await runTool({ query: input.query, limit: input.limit });
        succeeded += 1;
        seen += `${text}\n`;
        for (const path of paths) sources.add(path);
        reply(text);
      } catch (error) {
        lastError = error;
        reply("La busqueda fallo por un error interno.", true);
      }
    }

    messages.push({ role: "user", content: results });
  }

  if (succeeded === 0 && lastError) throw lastError;
  return finish("No pude respaldar la respuesta con tus notas, asi que no la muestro.", true);
}
