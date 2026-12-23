import assert from "node:assert/strict";
import { test } from "node:test";

import { citationProblem, findCitations, isRefusal } from "./citations.ts";

const PATHS = ["Dec/0001.md", "Reuniones/Decisión final.md", "a/b.md", "b.md", "c/d.md"];

test("reconoce las rutas citadas", () => {
  const cases: [string, string[]][] = [
    ["Postgres (Dec/0001.md).", ["Dec/0001.md"]],
    ["Postgres (ver Dec/0001.md)", ["Dec/0001.md"]],
    ["A (a/b.md) y B (c/d.md)", ["a/b.md", "c/d.md"]],
    ["(Reuniones/Decisión final.md)", ["Reuniones/Decisión final.md"]],
    ["(Reuniones/Decisión final.md)".normalize("NFD"), ["Reuniones/Decisión final.md"]],
  ];
  for (const [text, expected] of cases) {
    const { known, unknown } = findCitations(text, PATHS);
    assert.deepEqual(known.sort(), expected, text);
    assert.deepEqual(unknown, [], text);
  }
});

test("una ruta que termina igual que otra no cuenta como ella", () => {
  assert.deepEqual(findCitations("(x/b.md)", PATHS), { known: [], unknown: ["x/b.md"] });
});

test("rechaza lo que no tiene fuente", () => {
  assert.equal(citationProblem("Fue Postgres (a/b.md).", PATHS, ""), null);
  assert.match(citationProblem("Fue Postgres.", PATHS, "")!, /no cita/);
  assert.match(citationProblem("Lo dice la nota Base de datos.", PATHS, "")!, /no cita/);
  assert.match(citationProblem("Fue (a/b.md) y (z/z.md).", PATHS, "")!, /z\/z\.md/);
});

test("un .md que la nota menciona no es una fuente inventada", () => {
  assert.equal(citationProblem("Va en AGENTS.md (a/b.md).", PATHS, "se anota en AGENTS.md"), null);
});

test("un rechazo es la frase sola", () => {
  assert.ok(isRefusal("No encontre eso en las notas."));
  assert.ok(isRefusal("No encontré eso en las notas"));
  assert.ok(!isRefusal("No encontre eso en las notas. La capital es Ulan Bator."));
  assert.ok(!isRefusal("No encontre eso en las notas (a/b.md)."));
});
