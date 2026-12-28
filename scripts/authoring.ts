import { parseArgs } from "node:util";
import ts from "typescript";
import { fold } from "../src/map/text.ts";
import { dateBounds } from "../src/map/time.ts";
import { visitSchema, type Config } from "./config.ts";
/** Validates and reports issues as one readable line instead of a Zod dump. */
function validate(visit: AuthoredVisit, where: string): void {
  const result = visitSchema.safeParse(visit);
  if (result.success) return;
  const issues = result.error.issues
    .map((issue) => `${issue.path.join(".") || "visit"}: ${issue.message}`)
    .join("; ");
  throw new Error(`${where}${issues}`);
}

export type AuthoredVisit = {
  country: string;
  city: string;
  region?: string;
  label?: string;
  trip?: string;
  dayTrip?: true;
  via?: true;
  date?: string;
  dateRange?: [string, string];
};
const isoDate = /^\d{4}-\d{2}-\d{2}$/;

/** `2024-04-25` or `2025-04-04..2025-04-06` (either end may be empty for an open range). */
export function parseDates(text: string): Pick<AuthoredVisit, "date" | "dateRange"> {
  if (isoDate.test(text)) return { date: text };
  const range = text.split("..");
  if (range.length === 2 && range.every((end) => end === "" || isoDate.test(end)))
    return { dateRange: [range[0], range[1]] };
  throw new Error(`Dates must be YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD, not "${text}"`);
}

export function parseVisitArgs(argv: readonly string[]): {
  visit: AuthoredVisit;
  dryRun: boolean;
  geocode: boolean;
} {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      region: { type: "string" },
      label: { type: "string" },
      trip: { type: "string" },
      "day-trip": { type: "boolean", default: false },
      via: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "no-geocode": { type: "boolean", default: false },
    },
  });
  if (positionals.length !== 3)
    throw new Error("Usage: npm run add -- <COUNTRY> <City> <date | start..end> [--region R] [--label L] [--trip T] [--day-trip | --via] [--dry-run] [--no-geocode]");
  const [country, city, dates] = positionals;
  const visit: AuthoredVisit = {
    country: country.toUpperCase(),
    city,
    ...(values.region ? { region: values.region } : {}),
    ...(values.label ? { label: values.label } : {}),
    ...(values.trip ? { trip: values.trip } : {}),
    ...(values["day-trip"] ? { dayTrip: true } : {}),
    ...(values.via ? { via: true } : {}),
    ...parseDates(dates),
  };
  validate(visit, "");
  return { visit, dryRun: values["dry-run"], geocode: !values["no-geocode"] };
}

/** An existing visit with the same country, folded city and dates. */
export function duplicateOf(
  config: Config,
  visit: AuthoredVisit,
): Config["visits"][number] | undefined {
  const [start, end] = dateBounds(visit);
  return config.visits.find(
    (existing) =>
      existing.country === visit.country &&
      fold(existing.city ?? "") === fold(visit.city) &&
      dateBounds(existing)[0] === start &&
      dateBounds(existing)[1] === end,
  );
}

const quote = (value: string) => JSON.stringify(value);
/** Formats one entry in the repository's two-space, trailing-comma style. */
export function formatVisit(visit: AuthoredVisit, indent = "    "): string {
  const inner = `${indent}  `;
  const lines = [
    `country: ${quote(visit.country)}`,
    `city: ${quote(visit.city)}`,
    ...(visit.region ? [`region: ${quote(visit.region)}`] : []),
    ...(visit.label ? [`label: ${quote(visit.label)}`] : []),
    ...(visit.trip ? [`trip: ${quote(visit.trip)}`] : []),
    ...(visit.dayTrip ? ["dayTrip: true"] : []),
    ...(visit.via ? ["via: true"] : []),
    ...(visit.date ? [`date: ${quote(visit.date)}`] : []),
    ...(visit.dateRange
      ? [`dateRange: [${quote(visit.dateRange[0])}, ${quote(visit.dateRange[1])}]`]
      : []),
  ];
  return `${indent}{\n${lines.map((line) => `${inner}${line},`).join("\n")}\n${indent}},`;
}

/**
 * Inserts a visit at the end of the `visits` array literal in data/visits.ts,
 * touching no other byte of the file.
 */
export function insertVisit(source: string, visit: AuthoredVisit): string {
  const file = ts.createSourceFile("visits.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let array: ts.ArrayLiteralExpression | undefined;
  const walk = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      node.name.text === "visits" &&
      ts.isArrayLiteralExpression(node.initializer)
    )
      array = node.initializer;
    if (!array) ts.forEachChild(node, walk);
  };
  walk(file);
  if (!array) throw new Error("data/visits.ts has no `visits: [...]` array to extend");
  const found: ts.ArrayLiteralExpression = array;
  const close = found.getEnd() - 1; // position of "]"
  const lineStart = source.lastIndexOf("\n", close) + 1;
  // The closing bracket's own indentation, or the property line's when "[]" shares a line.
  const closingLine = source.slice(lineStart, close);
  const closingIndent = /^\s*$/.test(closingLine)
    ? closingLine
    : (source.slice(lineStart).match(/^\s*/)?.[0] ?? "");
  const indent = `${closingIndent}  `;
  const elements = found.elements;
  let head: string;
  if (!elements.length) {
    head = `${source.slice(0, found.getStart() + 1)}\n`;
    return `${head}${formatVisit(visit, indent)}\n${closingIndent}${source.slice(close)}`;
  }
  const last = elements[elements.length - 1];
  let cursor = last.getEnd();
  // Keep an existing trailing comma; add one when the array had none.
  const afterLast = source.slice(cursor, close);
  const comma = afterLast.match(/^\s*,/);
  if (comma) cursor += comma[0].length;
  head = comma ? source.slice(0, cursor) : `${source.slice(0, cursor)},`;
  return `${head}\n${formatVisit(visit, indent)}${source.slice(lineStart - 1, lineStart)}${source.slice(lineStart)}`;
}

export type CsvRow = { line: number; fields: Record<string, string> };
/** Minimal RFC 4180 reader: comma or semicolon separated, optional double quotes, LF or CRLF. */
export function parseCsv(text: string): CsvRow[] {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // Pick the delimiter from the header line, outside quotes: Excel writes ";" in many locales.
  const headerLine = source.split("\n", 1)[0] ?? "";
  const countOutsideQuotes = (delimiter: string): number => {
    let count = 0;
    let quoted = false;
    for (const char of headerLine) {
      if (char === '"') quoted = !quoted;
      else if (!quoted && char === delimiter) count++;
    }
    return count;
  };
  const delimiter = countOutsideQuotes(";") > countOutsideQuotes(",") ? ";" : ",";

  // Read character by character so a quoted field may contain the delimiter or a line break.
  const records: { line: number; values: string[] }[] = [];
  let values: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
        // After a closing quote only spaces, the delimiter, a line break or the end of the file may follow.
        let next = i + 1;
        while (source[next] === " " || source[next] === "\t") next++;
        const after = source[next];
        if (after !== undefined && after !== delimiter && after !== "\n") {
          throw new Error(`line ${recordLine}: unexpected text after a closing quotation mark`);
        }
      } else {
        if (char === "\n") line++;
        field += char;
      }
    } else if (char === '"' && field.trim() === "") quoted = true;
    // A quote after other text, as in 5" north, is an ordinary character.
    else if (char === '"') field += char;
    else if (char === delimiter) {
      values.push(field);
      field = "";
    } else if (char === "\n") {
      values.push(field);
      records.push({ line: recordLine, values });
      values = [];
      field = "";
      line++;
      recordLine = line;
    } else field += char;
  }
  if (quoted) throw new Error(`line ${recordLine}: quoted field is never closed`);
  if (field !== "" || values.length) {
    values.push(field);
    records.push({ line: recordLine, values });
  }

  const header = (records[0]?.values ?? []).map((name) => name.trim().toLowerCase());
  const rows: CsvRow[] = [];
  for (const record of records.slice(1)) {
    const trimmed = record.values.map((value) => value.trim());
    if (trimmed.every((value) => value === "")) continue;
    rows.push({
      line: record.line,
      fields: Object.fromEntries(header.map((name, column) => [name, trimmed[column] ?? ""])),
    });
  }
  return rows;
}

export function visitFromRow(row: CsvRow): AuthoredVisit {
  const { country, city, start, end, label, trip, region, daytrip, via } = row.fields;
  if (!country || !city || !start) {
    const found = Object.keys(row.fields).filter((name) => name !== "");
    throw new Error(
      `line ${row.line}: country, city and start are required (columns found: ${found.length ? found.join(", ") : "none"})`,
    );
  }
  const visit: AuthoredVisit = {
    country: country.toUpperCase(),
    city,
    ...(region ? { region } : {}),
    ...(label ? { label } : {}),
    ...(trip ? { trip } : {}),
    ...(/^(1|true|yes|y)$/i.test(daytrip ?? "") ? { dayTrip: true as const } : {}),
    ...(/^(1|true|yes|y)$/i.test(via ?? "") ? { via: true as const } : {}),
    ...(end && end !== start ? { dateRange: [start, end] as [string, string] } : { date: start }),
  };
  validate(visit, `line ${row.line}: `);
  return visit;
}
