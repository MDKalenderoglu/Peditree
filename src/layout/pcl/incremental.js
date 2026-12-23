/**
 * incremental.js — edit-local relayout (KI-2).
 *
 * After an edit, the clinician should see only the affected family block
 * change; the rest of the pedigree stays where it was. Previous coordinates
 * are keyed by permanent person ids (schema v2), so "the same person" is
 * well defined across edits.
 *
 *   1. affected people = what the edit touched (new / removed people, the
 *      partners of changed unions, the parents and children of changed child
 *      groups, people whose generation changed, social links that changed);
 *   2. 'local': only atoms containing affected people may be re-ordered;
 *      everyone else is pulled hard to their previous x (index.js W_PIN);
 *   3. 'wide': every atom may move, the previous order is still preferred;
 *   4. 'full': the normal fresh layout.
 * A level is accepted only if its drawing has no layout-invariant and no
 * connector-readability violation, and has no more line crossings, off-centre
 * couples or long partner lines than the previous drawing; stability never
 * keeps a misleading, tangled or lopsided drawing. When no stable level
 * qualifies, the fresh layout is computed too, and the clean candidate with
 * the fewest readability problems (their sum) wins — on a tie the more
 * stable one. An unchanged graph (reopened file, undo target) is
 * reproduced exactly ('frozen').
 */
import { computePclLayout } from './index';
import { layoutParentage } from './art';
import { checkAllInvariants } from '../../audit/layoutInvariants';
import { checkConnectorReadability, readabilityMetrics } from '../../audit/connectorReadability';
import { pregnancyKind, displayParentage } from '../../graph/model';
import { lineNoteWidth } from '../../utils/symbolText';

const WIDE_SHARE = 0.5; // an edit touching more than half the people: start wide

/** People affected by the change prevGraph → graph (ids present in graph). */
export function affectedPeople(prevGraph, graph) {
  const out = new Set();
  const prevInd = new Map((prevGraph.individuals || []).map((i) => [i.id, i]));
  const curInd = new Map((graph.individuals || []).map((i) => [i.id, i]));
  const add = (id) => { if (curInd.has(id)) out.add(id); };

  for (const [id, p] of curInd) {
    const before = prevInd.get(id);
    if (!before) { out.add(id); continue; }
    if (before.generation !== p.generation || pregnancyKind(before) !== pregnancyKind(p)) out.add(id);
  }
  const prevUnions = new Map((prevGraph.unions || []).map((u) => [u.id, u]));
  const curUnions = new Map((graph.unions || []).map((u) => [u.id, u]));
  // the words on a "same village" line set how far apart the partners stand
  const noteRoom = (u) => (u.relationshipBackground === 'same_village_or_same_origin' ? Math.round(lineNoteWidth(u.lineNote)) : 0);
  for (const [id, u] of curUnions) {
    const before = prevUnions.get(id);
    if (!before || before.partners.join('|') !== u.partners.join('|') || !!before.crossGeneration !== !!u.crossGeneration || noteRoom(before) !== noteRoom(u)) {
      u.partners.forEach(add);
      if (before) before.partners.forEach(add);
    }
  }
  for (const [id, u] of prevUnions) if (!curUnions.has(id)) u.partners.forEach(add);

  // the sibships as drawn: an adopted-in child moved among its siblings reorders the sibship
  const kids = (g) => new Map((displayParentage(g).graph.parentChildRelationships || []).map((r) => [r.unionId, r.children]));
  const prevKids = kids(prevGraph), curKids = kids(graph);
  for (const uid of new Set([...prevKids.keys(), ...curKids.keys()])) {
    const a = prevKids.get(uid) || [], b = curKids.get(uid) || [];
    if (a.join('|') === b.join('|')) continue;
    (curUnions.get(uid) || prevUnions.get(uid) || { partners: [] }).partners.forEach(add);
    const sa = new Set(a), sb = new Set(b);
    const added = b.filter((c) => !sa.has(c)), removed = a.filter((c) => !sb.has(c));
    // a child added or removed: the parents and that child are affected; the
    // existing siblings keep their places (they make room, but stay pinned).
    // A pure birth-order change affects the whole sibship.
    const kept = b.filter((c) => sa.has(c));
    const reordered = kept.join('|') !== a.filter((c) => sb.has(c)).join('|');
    (reordered ? [...a, ...b] : [...added, ...removed]).forEach(add);
  }
  const links = (g) => new Set((g.socialParentLinks || []).map((l) => `${l.childId}|${l.unionId || l.personId}|${l.kind}`));
  const pl = links(prevGraph), cl = links(graph);
  for (const k of new Set([...pl, ...cl])) {
    if (pl.has(k) && cl.has(k)) continue;
    const [childId, unionId] = k.split('|');
    add(childId);
    (curUnions.get(unionId) || prevUnions.get(unionId) || { partners: [] }).partners.forEach(add);
  }
  // assisted reproduction: the child, the donor or carrier, and the child's parents
  const repro = (g) => new Set((g.reproductiveLinks || []).map((l) => `${l.childId}|${l.personId}|${l.role}`));
  const pr = repro(prevGraph), cr = repro(graph);
  for (const k of new Set([...pr, ...cr])) {
    if (pr.has(k) && cr.has(k)) continue;
    const [childId, personId] = k.split('|');
    add(childId); add(personId);
    for (const g of [graph, prevGraph]) {
      const r = (g.parentChildRelationships || []).find((x) => x.children.includes(childId));
      if (r) ((g.unions || []).find((u) => u.id === r.unionId)?.partners || []).forEach(add);
    }
  }
  // people related to a removed person (their partners, parents, children)
  for (const [id] of prevInd) {
    if (curInd.has(id)) continue;
    for (const u of prevGraph.unions || []) if (u.partners.includes(id)) u.partners.forEach(add);
    for (const r of prevGraph.parentChildRelationships || []) {
      if (r.children.includes(id)) { r.children.forEach(add); (prevUnions.get(r.unionId)?.partners || []).forEach(add); }
    }
  }
  return out;
}

/** Line crossings in a drawing (each is drawn with a line jump). */
export function crossingsOf(edges) {
  return (edges || []).reduce((n, e) => n + (Array.isArray(e.bridges) ? e.bridges.length : 0), 0);
}

function clean(graph, layout) {
  const drawn = { ...layoutParentage(graph), ...layout };
  return checkAllInvariants(drawn).length === 0 && checkConnectorReadability(drawn).length === 0;
}

/** Readability problems a drawing has: line crossings, off-centre couples, long partner lines. */
function problemsOf(graph, layout) {
  const m = readabilityMetrics({ ...layoutParentage(graph), ...layout });
  return { crossings: crossingsOf(layout.edges), offCenter: m.offCenter, longUnions: m.longUnions };
}
const noWorse = (p, base) => p.crossings <= base.crossings && p.offCenter <= base.offCenter && p.longUnions <= base.longUnions;

/**
 * Where the previous drawing kept the places of a line between partners generations apart
 * (crossGeneration.js stand-ins, never drawn): read back from the line itself — the stand-in where
 * the line arrives on the lower partner's row, a kept place where it runs down through a row in
 * between. Without them an edit nearby laid the line out anew, round the whole family
 * (clinician report 2026-11-12).
 */
export function standInPlaces(graph, prevNodes, prevEdges) {
  const out = new Map();
  if (!Array.isArray(prevEdges) || !prevEdges.length) return out;
  const node = new Map(prevNodes.map((n) => [n.id, n]));
  const rowY = new Map();
  for (const n of prevNodes) if (typeof n.generation === 'number' && !rowY.has(n.generation)) rowY.set(n.generation, n.y);
  for (const u of graph.unions || []) {
    const [a, b] = (u.partners || []).map((id) => node.get(id));
    if (!a || !b || a.generation === b.generation || typeof a.generation !== 'number' || typeof b.generation !== 'number') continue;
    const [upper, lower] = a.generation < b.generation ? [a, b] : [b, a];
    const legs = prevEdges.filter((e) => e.unionId === u.id && e.crossGeneration);
    if (!legs.length) continue;
    const arrive = legs.find((e) => Math.abs(e.y2 - lower.y) < 0.5 && e.x1 === e.x2)
      || legs.find((e) => Math.abs(e.y1 - lower.y) < 0.5 && e.x1 === e.x2);
    if (arrive) out.set(`__xg__${u.id}`, { x: arrive.x2, y: lower.y });
    for (let g = upper.generation + 1; g < lower.generation; g++) {
      const y = rowY.get(g);
      if (y === undefined) continue;
      const down = legs.find((e) => e.x1 === e.x2 && Math.min(e.y1, e.y2) <= y && Math.max(e.y1, e.y2) >= y);
      if (down) out.set(`__xg__${u.id}__${g}`, { x: down.x1, y });
    }
  }
  return out;
}

/**
 * The graph with a couple drawn woman-left kept so, as the previous drawing showed it (union.leftPartner, for this
 * layout only — never stored): "Konumlandır" may put a woman left of her husband where that keeps a line
 * straight (tidy.js), and the next edit nearby turned the couple back and redrew the family round it
 * (clinician report 2026-11-12). A side the clinician chose stays as it is.
 */
export function withPreviousSides(graph, prevNodes) {
  const at = new Map(prevNodes.map((n) => [n.id, n]));
  let changed = false;
  const unions = (graph.unions || []).map((u) => {
    if (u.leftPartner || u.crossGeneration || (u.partners || []).length !== 2) return u;
    const [a, b] = u.partners.map((id) => at.get(id));
    if (!a || !b || a.y !== b.y || a.x === b.x) return u;
    // only a couple drawn against the usual man-left: the usual side needs no reminder, and a reminder
    // there would hold back a spouse the edit gives a better side (ki2Stability ratchets)
    const left = a.x < b.x ? a : b, right = left === a ? b : a;
    if (!(left.sex === 'female' && right.sex === 'male')) return u;
    changed = true;
    return { ...u, leftPartner: left.id };
  });
  return changed ? { ...graph, unions } : graph;
}

/**
 * @param {object} graph       the new graph
 * @param {{ prevGraph?: object, prevNodes?: Array<{id,x,y}>, prevEdges?: Array, frozen?: boolean }} previous
 * @returns layout with meta.stability = { level, affected, tried, crossings }
 */
export function computeStableLayout(graph, previous = {}) {
  const prevNodes = previous.prevNodes || [];
  if (!prevNodes.length) {
    const full = computePclLayout(graph);
    return { ...full, meta: { ...full.meta, stability: { level: 'full', reason: 'no previous layout', affected: null, tried: ['full'] } } };
  }
  const prevX = new Map(prevNodes.map((n) => [n.id, n.x]));
  const prevY = new Map(prevNodes.map((n) => [n.id, n.y]));
  for (const [id, at] of standInPlaces(graph, prevNodes, previous.prevEdges)) {
    if (!prevX.has(id)) { prevX.set(id, at.x); prevY.set(id, at.y); }
  }
  const affected = previous.frozen || !previous.prevGraph ? new Set() : affectedPeople(previous.prevGraph, graph);
  const people = (graph.individuals || []).length || 1;
  const frozen = !!previous.frozen || (previous.prevGraph && affected.size === 0);
  // the previous drawing's readability problems; an edit-local result may not add any
  const baseline = previous.prevGraph && Array.isArray(previous.prevEdges)
    ? problemsOf(previous.prevGraph, { nodes: prevNodes, edges: previous.prevEdges })
    : null;
  const tried = [];
  const done = (layout, level, problems, extra = {}) => ({
    ...layout,
    meta: { ...layout.meta, stability: { level, affected: affected.size, tried, ...(problems || problemsOf(graph, layout)), ...extra } },
  });
  const total = (p) => p.crossings + p.offCenter + p.longUnions;

  // Someone was removed: keep the order the clinician knows, but close up
  // the gaps (clinician request 2026-10-23) — fresh coordinates, previous order.
  const ids = new Set(graph.individuals.map((i) => i.id));
  const removed = !!previous.prevGraph && (previous.prevGraph.individuals || []).some((i) => !ids.has(i.id));
  if (removed) {
    tried.push('compact');
    const compact = computePclLayout(graph, { stability: { prevX, prevY, freePersons: null, orderOnly: true } });
    if (clean(graph, compact)) return done(compact, 'compact');
  }
  // (a removal whose compact layout was not clean goes straight to a fresh layout)
  const attempts = [];
  if (!removed) {
    if (affected.size / people <= WIDE_SHARE) attempts.push(['local', { prevX, prevY, freePersons: affected, frozen }]);
    attempts.push(['wide', { prevX, prevY, freePersons: null }]);
  }
  const cleanStable = []; // clean but with added readability problems: [level, layout, problems]
  const sided = withPreviousSides(graph, prevNodes);
  for (const [level, stability] of attempts) {
    tried.push(level);
    const layout = computePclLayout(sided, { stability });
    if (!clean(graph, layout)) continue;
    if (frozen) return done(layout, level === 'local' ? 'frozen' : level);
    const p = problemsOf(graph, layout);
    if (!baseline || noWorse(p, baseline)) return done(layout, level, p);
    cleanStable.push([level, layout, p]);
  }
  tried.push('full');
  const full = computePclLayout(graph);
  // fewest readability problems among the clean stable candidates (the more local wins a tie)
  const best = cleanStable.reduce((b, c) => (!b || total(c[2]) < total(b[2]) ? c : b), null);
  const pf = problemsOf(graph, full);
  if (best && (!clean(graph, full) || total(pf) >= total(best[2]))) {
    return done(best[1], best[0], best[2], { reason: 'the edit adds readability problems in every layout' });
  }
  return done(full, 'full', pf, { reason: best ? 'fewer readability problems (crossings, off-centre couples, long partner lines) than the stable layouts' : 'stable layouts were not clean' });
}
