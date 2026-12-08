import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { holdOf } from "../server/hold.ts";

// docs/hold-table.json is the event table as data. These tests fail when server/hold.ts,
// docs/protocol.md or README.md disagrees with it.

type Result = "posted" | "held";
type Row = { type: string; state: string; result: Result };

// A Windows checkout can have CRLF line ends.
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const table = JSON.parse(read("docs/hold-table.json")) as { rows: Row[]; pingNamingSupervisorId: Result };

const line = ({ type, state, result }: Row) => `${type} ${state} ${result}`;

const copies = [
  {
    path: "docs/protocol.md",
    heading: "## Held events",
    ping: /A `ping` whose text names a supervisor message id, `s<YYYYMMDD>-<n>`, is (posted|held)\./,
  },
  {
    path: "README.md",
    heading: "## Events the bridge holds",
    ping: /A `ping` whose text names a supervisor message id \(`s<YYYYMMDD>-<n>`, for example `s20261208-13`\) is (posted|held)(?: too)?;/,
  },
];

// GitHub trims and splits cells on ASCII spaces and tabs only. U+00A0 is text, so a line that holds only
// U+00A0 is a row, not a blank line.
const trim = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, "");
const blank = (l: string) => trim(l) === "";

// A line that starts another block ends the table: an ATX heading, a fence, a thematic break, a blockquote.
const startsBlock = (l: string) =>
  /^ {0,3}#{1,6}([ \t]|$)/.test(l) || /^ {0,3}(`{3,}|~{3,})/.test(l) || /^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/.test(l) || /^ {0,3}>/.test(l);

// The cells of a Markdown table row, with or without outer pipes, as GitHub renders it. Cells split on
// unescaped pipes only, and an escaped pipe is one literal pipe in its cell.
function cells(row: string): string[] {
  const text = trim(row);
  const parts: string[] = [];
  let cell = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (text[i] === "|") {
      parts.push(cell);
      cell = "";
    } else cell += text[i];
  }
  parts.push(cell);
  if (text.startsWith("|")) parts.shift();
  if (cell === "" && parts.length > 0) parts.pop();
  return parts.map(trim);
}

// The rows of the one table under a heading, read from the text of a file. The table is the header, the
// rule and every line after them up to the first blank line or the first line that starts another block:
// GitHub renders each of those as a row. A row this cannot read fails with the file and line. A cell that lists several names gives one row per name.
function markdownRows(path: string, heading: string, text = read(path)): Row[] {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, `${path} has no "${heading}" section`);
  const first = lines.findIndex((l, i) => i > start && l.includes("|"));
  assert.ok(first > 0 && !lines.slice(start + 1, first).some((l) => l.startsWith("## ")), `${path} has no table under "${heading}"`);
  let end = first + 1;
  while (end < lines.length && !blank(lines[end]!) && !startsBlock(lines[end]!)) end++;

  const at = (i: number) => `${path}:${i + 1}`;
  assert.deepEqual(cells(lines[first]!), ["`type`", "`state`", "Result"], `${at(first)} table header`);
  assert.ok(
    cells(lines[first + 1] ?? "").length === 3 && cells(lines[first + 1]!).every((cell) => /^:?-+:?$/.test(cell)),
    `${at(first + 1)} table rule`,
  );

  const names = (cell: string, i: number) =>
    cell.split(", ").map((name) => {
      const found = /^`(\w+)`$/.exec(name);
      assert.ok(found, `${at(i)} table cell: ${cell}`);
      return found[1]!;
    });
  return lines.slice(first + 2, end).flatMap((row, n) => {
    const i = first + 2 + n;
    const parts = cells(row);
    assert.equal(parts.length, 3, `${at(i)} table row has ${parts.length} cells, not 3: ${row}`);
    const [types, states, result] = parts as [string, string, string];
    assert.ok(result === "posted" || result === "held", `${at(i)} table result: ${result}`);
    return names(types, i).flatMap((type) =>
      (states === "any" ? ["any"] : names(states, i)).map((state): Row => ({ type, state, result })),
    );
  });
}

test("docs/hold-table.json has valid rows, one per type and state", () => {
  assert.deepEqual(Object.keys(table).sort(), ["pingNamingSupervisorId", "rows"]);
  assert.match(table.pingNamingSupervisorId, /^(posted|held)$/);
  for (const row of table.rows) {
    assert.deepEqual(Object.keys(row).sort(), ["result", "state", "type"], line(row));
    assert.match(row.result, /^(posted|held)$/, line(row));
    // Only a report has rows by state.
    assert.ok(row.state === "any" || row.type === "report", line(row));
  }
  const keys = table.rows.map(({ type, state }) => `${type} ${state}`);
  assert.deepEqual(keys, [...new Set(keys)]);
});

for (const { path, heading, ping } of copies) {
  test(`the table in ${path} matches docs/hold-table.json`, () => {
    assert.deepEqual(markdownRows(path, heading).map(line).sort(), table.rows.map(line).sort());
  });

  test(`the ping rule in ${path} matches docs/hold-table.json`, () => {
    const found = ping.exec(read(path));
    assert.ok(found, `${path} no longer has the ping sentence this test reads`);
    assert.equal(found[1], table.pingNamingSupervisorId);
  });
}

test("cells splits on unescaped pipes only", () => {
  assert.deepEqual(cells("| `a` | x\\|y | held |"), ["`a`", "x|y", "held"]);
  assert.deepEqual(cells("`a` | x\\| | held"), ["`a`", "x|", "held"]);
  assert.deepEqual(cells("\u00a0| b |"), ["\u00a0", "b"]);
  const doc = "## H\n\n| `type` | `state` | Result |\n| --- | --- | --- |\n| `a` | `b` | po\\|sted |\n";
  assert.throws(() => markdownRows("doc.md", "## H", doc), /doc\.md:5 table result: po\|sted/);
});

// These read a copy of each page, never the file. The ping row is the last row of the table, with or
// without outer pipes.
const pingRow = /^(\|? *`ping` [^\n]*)$/m;
const extra = "`report` | `queued` | held";
const blocks = ["# Next", "###### Next", "   ## Next", "#", "```", "~~~", "---", "* * *", "> quote"];

for (const { path, heading } of copies) {
  const mine = (below: string, ping = pingRow) => read(path).replace(ping, `$1\n${below}`);
  const rowsOf = (text: string) => markdownRows(path, heading, text).map(line).sort();
  const expected = table.rows.map(line).sort();

  test(`the ping row of ${path} is found with and without outer pipes`, () => {
    assert.ok(pingRow.test(read(path)), `${path} has no ping row`);
    const bare = read(path).replace(/^\| *(`ping` [^\n]*?) *\|$/m, "$1");
    assert.ok(pingRow.test(bare));
    assert.deepEqual(rowsOf(bare), expected);
    assert.throws(() => assert.deepEqual(rowsOf(bare.replace(pingRow, `$1\n${extra}`)), expected));
  });

  test(`a row without outer pipes in a copy of ${path} is read, not dropped`, () => {
    const copy = mine(extra);
    assert.ok(copy.includes(extra), `${path} has no ping row to add a row below`);
    assert.ok(rowsOf(copy).some((r) => r.includes(" queued ")));
    assert.throws(() => assert.deepEqual(rowsOf(copy), expected));
  });

  test(`a row the parser cannot read in a copy of ${path} fails with its file and line`, () => {
    const copy = mine("`report` | held");
    const row = copy.split("\n").indexOf("`report` | held") + 1;
    assert.throws(() => markdownRows(path, heading, copy), new RegExp(`${path.replace(".", "\\.")}:${row} table row has 2 cells`));
  });

  test(`a line of only U+00A0 below the table in a copy of ${path} is a row, not a blank line`, () => {
    const copy = mine(`\u00a0\n${extra}`);
    const row = copy.split("\n").indexOf("\u00a0") + 1;
    assert.throws(() => markdownRows(path, heading, copy), new RegExp(`${path.replace(".", "\\.")}:${row} table row has 1 cells`));
  });

  test(`a line that starts another block below the table in a copy of ${path} ends the table`, () => {
    for (const block of blocks) assert.deepEqual(rowsOf(mine(`${block}\n${extra}`)), expected, block);
  });
}

test("holdOf gives each event the result in docs/hold-table.json", () => {
  const result = (fields: Record<string, unknown>): Result =>
    holdOf(JSON.stringify({ v: 1, id: "o/r#1/e1", ...fields })) === null ? "posted" : "held";
  const named = table.rows.map((row) => row.state).filter((state) => state !== "any");

  for (const row of table.rows) {
    const states = row.state === "any" ? [undefined, ...named, "unnamed"] : [row.state];
    for (const state of states) assert.equal(result({ type: row.type, state }), row.result, `${line(row)}: ${state}`);
  }

  const naming = { text: "answer to s20261208-13" };
  assert.equal(result({ type: "ping", ...naming }), table.pingNamingSupervisorId);
  for (const row of table.rows.filter((r) => r.type === "report" && r.result === "held")) {
    assert.equal(result({ type: row.type, state: row.state, ...naming }), "held", line(row));
  }

  assert.equal(result({ type: "unnamed" }), "posted");
  assert.equal(result({ type: "report" }), "posted");
  assert.equal(result({ type: "report", state: "unnamed" }), "posted");
});

// Calling holdOf only tries names the file lists, and an unlisted name is posted anyway. So the sets
// are also read from the source text.
test("the sets in server/hold.ts list the names in docs/hold-table.json", () => {
  const source = read("server/hold.ts");
  const sets = Object.fromEntries(
    [...source.matchAll(/^const (\w+) = new Set\(\[(.*)\]\);$/gm)].map(([, name, items]) => [
      name!,
      items!.split(", ").sort(),
    ]),
  );
  assert.equal(source.split("new Set(").length - 1, Object.keys(sets).length, "a set this test cannot read");

  const quoted = (rows: Row[], field: "type" | "state") => rows.map((row) => `"${row[field]}"`).sort();
  const types = (result: Result) =>
    quoted(table.rows.filter((r) => r.state === "any" && r.result === result), "type");
  const states = (result: Result) =>
    quoted(table.rows.filter((r) => r.state !== "any" && r.result === result), "state");
  assert.deepEqual(sets, {
    posted: types("posted"),
    heldTypes: types("held"),
    postedReportStates: states("posted"),
    heldReportStates: states("held"),
    knownStates: ["...heldReportStates", "...postedReportStates"],
  });
});
