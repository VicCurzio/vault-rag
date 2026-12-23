// Reconoce y valida las notas que cita una respuesta. Lo usan el agente, para no
// mostrar una respuesta sin fuente, y el eval, para medirlo.

const PEGADO = /[\p{L}\p{N}_\-/.]/u;

export type Citations = {
  // Rutas de la lista conocida que aparecen en el texto.
  known: string[];
  // Lo demas que termina en .md. Solo el tramo sin espacios: alcanza para
  // mostrar cual fue.
  unknown: string[];
};

// Primero se buscan las rutas conocidas, comparando el texto tal cual: asi andan
// las que llevan acentos o espacios, y "(ver a/b.md)" cuenta como a/b.md. Van de
// la mas larga a la mas corta y se borran al encontrarlas, para que "x/a.md" no
// cuente ademas como "a.md".
export function findCitations(text: string, paths: Iterable<string>): Citations {
  let rest = text.normalize("NFC");
  const known: string[] = [];

  for (const path of [...paths].sort((a, b) => b.length - a.length)) {
    const wanted = path.normalize("NFC");
    let from = 0;
    for (let i = rest.indexOf(wanted); i !== -1; i = rest.indexOf(wanted, from)) {
      if (i > 0 && PEGADO.test(rest[i - 1])) {
        from = i + 1;
        continue;
      }
      if (!known.includes(path)) known.push(path);
      rest = `${rest.slice(0, i)} ${rest.slice(i + wanted.length)}`;
      from = i;
    }
  }

  return { known, unknown: [...new Set(rest.match(/[^\s()[\]`"',;]+\.md/g) ?? [])] };
}

// La frase del prompt y nada mas. "No encontre eso en las notas. Pero la capital
// es X" no es un rechazo: es inventar con una disculpa adelante.
export function isRefusal(text: string): boolean {
  return /^["“«]?no encontr[eé] eso en las notas\.?["”»]?\.?$/i.test(text.trim().normalize("NFC"));
}

// Que tiene de malo la respuesta, o null si se puede mostrar.
//
// `seen` es el texto que devolvio la busqueda. Una nota puede hablar de un
// archivo .md ("se anota en AGENTS.md"), y repetirlo no es inventar una fuente.
export function citationProblem(
  text: string,
  sources: Iterable<string>,
  seen: string,
): string | null {
  const { known, unknown } = findCitations(text, sources);
  const invented = unknown.filter((path) => !seen.normalize("NFC").includes(path));

  if (invented.length > 0) return `nombra notas que no salieron de la busqueda: ${invented.join(", ")}`;
  if (known.length === 0) return "no cita la ruta de ninguna nota";
  return null;
}
