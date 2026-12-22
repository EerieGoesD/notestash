/**
 * Joins two copies of the same list that were changed apart from each other, so
 * that neither side's work is dropped.
 *
 * Everything on the list is a row with an id: what it holds (`data`) and where
 * it sits (`place`). Rows are matched by id wherever they are, so something
 * moved on one device and edited on another comes out moved and edited, once.
 *
 * `base` is the copy both sides started from. With it, whatever only one side
 * changed, added, moved or deleted is taken from that side. Without it (null) a
 * missing row cannot be told from a deleted one, so everything is kept.
 */

type Json = any;

/** `under` is the id of the row it sits in, or a top list, named with a "#". */
export type Row = { data: Json; place: { under: string; [extra: string]: Json } };

export type Copy = {
  rows: Map<string, Row>;
  /** The ids in each row or top list, in order. */
  order: Map<string, string[]>;
};

export type Rules = {
  /** Which side a field both of them changed is taken from. */
  mineWins: boolean;
  /** Fields where losing one side costs nothing worth keeping a copy for. */
  quiet?: string[];
  /** Fields that are times: the later one is kept. */
  latest?: string[];
};

const isRecord = (v: Json) => v !== null && typeof v === "object" && !Array.isArray(v);

const same = (a: Json, b: Json) => a === b || JSON.stringify(a) === JSON.stringify(b);

const sameRow = (a: Row, b: Row) => same(a.data, b.data) && same(a.place, b.place);

export const emptyCopy = (): Copy => ({ rows: new Map(), order: new Map() });

/** Adds a row at the end of the row or top list it sits in. Returns its key. */
export function addRow(copy: Copy, id: string, data: Json, place: Row["place"]): string {
  let key = id;
  for (let n = 2; copy.rows.has(key); n++) key = id + "\u0000" + n;
  copy.rows.set(key, { data, place });
  const list = copy.order.get(place.under);
  if (list) list.push(key);
  else copy.order.set(place.under, [key]);
  return key;
}

/** The id a row was added with. */
export const idOf = (key: string) => key.split("\u0000")[0];

/** The rows sitting in one row or top list, as [key, row], in order. */
export const rowsIn = (copy: Copy, under: string): [string, Row][] =>
  (copy.order.get(under) ?? []).map((key) => [key, copy.rows.get(key) as Row]);

/**
 * The order of one list. It comes from whichever side moved things about; the
 * other side's own go in after the one they followed there.
 */
function joinOrder(base: string[] | null, mine: string[], theirs: string[], mineWins: boolean): string[] {
  const inAll = (list: string[]) =>
    list.filter((id) => base?.includes(id) && mine.includes(id) && theirs.includes(id));
  const mineFirst = base ? !same(inAll(mine), inAll(base)) : mineWins;
  const [first, second] = mineFirst ? [mine, theirs] : [theirs, mine];
  const order = [...first];
  let before = "";
  for (const id of second) {
    if (!order.includes(id)) order.splice(before ? order.indexOf(before) + 1 : 0, 0, id);
    before = id;
  }
  return order;
}

/** What tells the entries of a small list inside a row apart: a file, a picture. */
const entryId = (v: Json): string | null =>
  typeof v === "string" ? v : isRecord(v) ? v.id ?? v.name ?? null : null;

function joinValue(
  key: string,
  base: Json,
  mine: Json,
  theirs: Json,
  rules: Rules,
  lost: string[],
): Json {
  if (same(mine, theirs)) return theirs;
  if (base !== undefined) {
    if (same(mine, base)) return theirs;
    if (same(theirs, base)) return mine;
  }
  if (isRecord(mine) && isRecord(theirs)) {
    return joinRecord(isRecord(base) ? base : {}, mine, theirs, rules, lost);
  }
  if (Array.isArray(mine) && Array.isArray(theirs)) {
    const ids = [mine, theirs].map((list) => list.map(entryId));
    if (ids.every((list) => !list.includes(null) && new Set(list).size === list.length)) {
      const from = Array.isArray(base) ? base : [];
      const at = (list: Json[], id: string) => list.find((v) => entryId(v) === id);
      const order = joinOrder(
        Array.isArray(base) ? (base.map(entryId) as string[]) : null,
        ids[0] as string[],
        ids[1] as string[],
        rules.mineWins,
      );
      return order.flatMap((id) => {
        const [b, m, t] = [at(from, id), at(mine, id), at(theirs, id)];
        if (m !== undefined && t !== undefined) return [joinValue(key, b, m, t, rules, lost)];
        const one = m ?? t;
        return b !== undefined && same(one, b) ? [] : [one];
      });
    }
  }
  if (rules.latest?.includes(key) && typeof mine === typeof theirs) return mine > theirs ? mine : theirs;
  // No common start: something ticked on either side stays ticked.
  if (base === undefined && key === "done") return mine || theirs;
  if (!rules.quiet?.includes(key)) lost.push(key);
  return rules.mineWins ? mine : theirs;
}

function joinRecord(base: Json, mine: Json, theirs: Json, rules: Rules, lost: string[]): Json {
  const out: Json = {};
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    if (key in mine && key in theirs) {
      out[key] = joinValue(key, base[key], mine[key], theirs[key], rules, lost);
      continue;
    }
    // Only one side has it: added there, or taken off by the other.
    const one = key in mine ? mine[key] : theirs[key];
    if (!(key in base) || !same(one, base[key])) out[key] = one;
  }
  return out;
}

export function joinCopies(
  base: Copy | null,
  mine: Copy,
  theirs: Copy,
  rules: Rules,
): { copy: Copy; clashes: number } {
  const rows = new Map<string, Row>();
  const lost: string[] = [];
  const changed: [Copy, string][] = [];

  for (const id of new Set([...theirs.rows.keys(), ...mine.rows.keys()])) {
    const [b, m, t] = [base?.rows.get(id), mine.rows.get(id), theirs.rows.get(id)];
    if (m && t) {
      const mineMoved = b ? !same(m.place, b.place) && same(t.place, b.place) : rules.mineWins;
      const bothMoved = b && !same(m.place, b.place) && !same(t.place, b.place);
      rows.set(id, {
        data: joinRecord(b?.data ?? {}, m.data, t.data, rules, lost),
        place: (bothMoved ? rules.mineWins : mineMoved) ? m.place : t.place,
      });
    } else {
      // On one side only: new there, or deleted by the other. Deleted only
      // counts when the side that still has it left it alone.
      const one = (m ?? t) as Row;
      if (b && sameRow(one, b)) continue;
      rows.set(id, one);
      if (b) changed.push([m ? mine : theirs, id]);
    }
  }

  // Something changed on one side and deleted on the other is kept with what was
  // in it, and brings back whatever it sat in, from the side that still had it.
  const bringBack = (copy: Copy, id: string) => {
    if (!rows.has(id)) rows.set(id, copy.rows.get(id) as Row);
    for (const child of copy.order.get(id) ?? []) if (!rows.has(child)) bringBack(copy, child);
  };
  for (const [copy, id] of changed) bringBack(copy, id);
  const isTop = (under: string) => under.startsWith("#");
  for (let settled = false; !settled; ) {
    settled = true;
    for (const [id, row] of [...rows]) {
      const under = row.place.under;
      if (isTop(under) || rows.has(under)) continue;
      const from = [theirs, mine, base].find((copy) => copy?.rows.has(under));
      if (from) bringBack(from, under);
      else rows.delete(id);
      settled = false;
    }
    // Two moved into each other, one on each device: the other device's places.
    for (const start of rows.keys()) {
      const seen = new Set<string>();
      let id = start;
      while (!isTop(id) && rows.has(id) && !seen.has(id)) {
        seen.add(id);
        id = (rows.get(id) as Row).place.under;
      }
      if (id !== start || isTop(id)) continue;
      for (const key of seen) {
        const there = theirs.rows.get(key);
        const row = rows.get(key) as Row;
        if (!there || same(there.place, row.place)) continue;
        rows.set(key, { ...row, place: there.place });
        settled = false;
      }
    }
  }

  const members = new Map<string, Set<string>>();
  for (const [id, row] of rows) {
    const under = row.place.under;
    if (!members.has(under)) members.set(under, new Set());
    (members.get(under) as Set<string>).add(id);
  }
  const order = new Map<string, string[]>();
  for (const [under, ids] of members) {
    const list = joinOrder(
      base ? base.order.get(under) ?? [] : null,
      mine.order.get(under) ?? [],
      theirs.order.get(under) ?? [],
      rules.mineWins,
    ).filter((id) => ids.has(id));
    for (const id of ids) if (!list.includes(id)) list.push(id);
    order.set(under, list);
  }
  return { copy: { rows, order }, clashes: lost.length };
}
