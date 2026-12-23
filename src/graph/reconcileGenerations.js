/**
 * reconcileGenerations.js — automatic cross-generation reconciliation when a
 * clinician links two existing people across currently different generations
 * (e.g. making father's mother [gen 1] and mother's paternal grandmother [gen 0]
 * siblings, which implies the parents' union is a once-removed cross-generation
 * marriage; clinician request 2026-12-23).
 *
 * Never suppresses a true biological impossibility: ancestry cycles and
 * ancestor–descendant partnerships are always refused. Only unions lying on an
 * actual generation-inconsistent cycle (never bridges or placeholder unions)
 * are considered for `crossGeneration: true`, preferring the smallest set of
 * blood-related couples with the smallest generation gap.
 */
import { computeGenerations } from '../utils/graphTraversal';
import { indexGraph, displayParentage, ancestorsOf } from './model';
import { kinshipOf } from './kinship';
import { MAX_PASSES } from '../layout/pcl/crossGeneration';

/** True if following drawn biological/social-only parent links upward forms a cycle. */
export function hasAncestryCycle(graph) {
  const dp = displayParentage(graph).graph;
  const idx = indexGraph(dp);
  const state = new Map(); // 1 visiting, 2 done
  for (const ind of dp.individuals) {
    if (state.has(ind.id)) continue;
    const stack = [[ind.id, 0]];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const [id, k] = top;
      if (k === 0) {
        if (state.get(id) === 2) { stack.pop(); continue; }
        state.set(id, 1);
      }
      const uid = idx.bioParentUnion.get(id);
      const parents = uid ? (idx.unionById.get(uid)?.partners || []) : [];
      if (k < parents.length) {
        top[1] = k + 1;
        const p = parents[k];
        if (state.get(p) === 1) return true;
        if (state.get(p) !== 2) stack.push([p, 0]);
        continue;
      }
      state.set(id, 2);
      stack.pop();
    }
  }
  return false;
}

/** True if any union pairs an ancestor with their own descendant. */
function hasAncestorPartner(dp) {
  const idx = indexGraph(dp);
  for (const u of dp.unions) {
    const [a, b] = u.partners || [];
    if (!a || !b) continue;
    if (ancestorsOf(dp, a, idx).has(b) || ancestorsOf(dp, b, idx).has(a)) return true;
  }
  return false;
}

/** True when computeGenerations produced no warnings and every union/child sits on a valid row. */
export function isGenerationsConsistent(dp, warnings = []) {
  if (warnings.length > 0) return false;
  const byId = new Map(dp.individuals.map((i) => [i.id, i]));
  const unionById = new Map(dp.unions.map((u) => [u.id, u]));
  for (const u of dp.unions) {
    const [a, b] = (u.partners || []).map((id) => byId.get(id));
    if (!a || !b) continue;
    if (!u.crossGeneration) {
      if (a.generation !== b.generation) return false;
    } else if (Math.abs(a.generation - b.generation) > MAX_PASSES) {
      return false;
    }
  }
  for (const rel of dp.parentChildRelationships) {
    const u = unionById.get(rel.unionId);
    if (!u) continue;
    const gens = (u.partners || []).map((id) => byId.get(id)?.generation).filter((g) => typeof g === 'number');
    if (!gens.length) continue;
    const expected = Math.max(...gens) + 1;
    for (const cid of rel.children) {
      const c = byId.get(cid);
      if (c && c.generation !== expected) return false;
    }
  }
  return true;
}

function resolveAnchor(graph, anchorId) {
  const ids = new Set(graph.individuals.map((i) => i.id));
  if (anchorId && ids.has(anchorId)) return anchorId;
  return (graph.individuals.find((i) => i.proband) || graph.individuals[0] || {}).id;
}

/**
 * Unions that lie on a cycle (their partners remain connected when that
 * union's direct marriage link is removed). A bridge union can never resolve
 * a generation conflict, and a placeholder union should never be cross-gen.
 */
function cycleCandidateUnions(dp, existingCross) {
  const byId = new Map(dp.individuals.map((i) => [i.id, i]));
  // Undirected adjacency of every structural edge except a given union's partner-partner bond
  const isConnectedWithout = (skipUid, start, target) => {
    const seen = new Set([start]);
    const queue = [start];
    const push = (x) => { if (x && !seen.has(x)) { seen.add(x); queue.push(x); } };
    const adj = new Map();
    const link = (x, y) => {
      if (!adj.has(x)) adj.set(x, []);
      if (!adj.has(y)) adj.set(y, []);
      adj.get(x).push(y);
      adj.get(y).push(x);
    };
    for (const u of dp.unions) {
      if (u.id === skipUid) continue;
      const [a, b] = u.partners || [];
      if (a && b) link(a, b);
    }
    for (const rel of dp.parentChildRelationships) {
      if (rel.unionId === skipUid) continue;
      const u = dp.unions.find((x) => x.id === rel.unionId);
      const partners = u ? u.partners : [];
      for (const c of rel.children) {
        for (const p of partners) link(p, c);
      }
    }
    while (queue.length) {
      const cur = queue.shift();
      if (cur === target) return true;
      for (const nxt of adj.get(cur) || []) push(nxt);
    }
    return false;
  };

  return dp.unions.filter((u) => {
    if (existingCross.has(u.id)) return false;
    const [a, b] = u.partners || [];
    const pa = byId.get(a), pb = byId.get(b);
    if (!pa || !pb || pa.placeholder || pb.placeholder) return false;
    return isConnectedWithout(u.id, a, b);
  });
}

/**
 * Given a set `crossSet` of union IDs treated as `crossGeneration: true`,
 * solve exact integer generations for every individual and verify the result
 * through `computeGenerations`. Returns `Map<id, gen>` or `null` if invalid.
 */
function solveForCrossGen(dp, crossSet, newlyAdded, anchorId) {
  const ids = dp.individuals.map((i) => i.id);
  const byId = new Map(dp.individuals.map((i) => [i.id, i]));
  const pcrByUnion = new Map(dp.parentChildRelationships.map((r) => [r.unionId, r]));

  // Rigid edges: partner-partner (0) and parent-child (+1) for non-crossGen unions,
  // plus sibling-sibling (0) for children of crossGen unions.
  const adj = new Map(ids.map((id) => [id, []]));
  const addEdge = (u, v, delta) => {
    adj.get(u)?.push([v, delta]);
    adj.get(v)?.push([u, -delta]);
  };
  for (const u of dp.unions) {
    const [a, b] = u.partners || [];
    const kids = pcrByUnion.get(u.id)?.children || [];
    if (!crossSet.has(u.id)) {
      if (a && b) addEdge(a, b, 0);
      if (a) for (const c of kids) addEdge(a, c, 1);
      else if (b) for (const c of kids) addEdge(b, c, 1);
    } else if (kids.length >= 2) {
      for (let k = 1; k < kids.length; k++) addEdge(kids[0], kids[k], 0);
    }
  }

  // Partition into rigid components with internal relative offsets.
  const comp = new Map();
  const off = new Map();
  let numComps = 0;
  for (const id of ids) {
    if (comp.has(id)) continue;
    const cid = numComps++;
    comp.set(id, cid);
    off.set(id, 0);
    const queue = [id];
    while (queue.length) {
      const cur = queue.shift();
      const curOff = off.get(cur);
      for (const [nxt, delta] of adj.get(cur) || []) {
        if (!comp.has(nxt)) {
          comp.set(nxt, cid);
          off.set(nxt, curOff + delta);
          queue.push(nxt);
        } else if (off.get(nxt) !== curOff + delta) {
          // Internal rigid cycle has non-zero sum: crossSet did not break it.
          return null;
        }
      }
    }
  }

  // Solve component shifts via relaxation over crossGen parent->child constraints.
  // Components without a crossGen parent keep their previous generation base (so
  // unrelated islands or childless existing crossGen partners preserve their
  // side/apart); components under a crossGen union derive their exact row from
  // max(parent gens) + 1.
  const crossUnions = dp.unions.filter((u) => crossSet.has(u.id));
  const hasCrossParent = new Array(numComps).fill(false);
  for (const u of crossUnions) {
    const kids = pcrByUnion.get(u.id)?.children || [];
    if (kids.length) hasCrossParent[comp.get(kids[0])] = true;
  }
  const shift = new Array(numComps).fill(null);
  for (const id of ids) {
    const k = comp.get(id);
    if (hasCrossParent[k] || shift[k] !== null) continue;
    const prev = byId.get(id)?.generation;
    if (typeof prev === 'number') shift[k] = prev - off.get(id);
  }
  for (let k = 0; k < numComps; k++) {
    if (shift[k] === null) shift[k] = hasCrossParent[k] ? -Infinity : 0;
  }
  const maxRounds = numComps * 2 + 6;
  let converged = false;
  for (let round = 0; round < maxRounds; round++) {
    let changed = false;
    for (const u of crossUnions) {
      const kids = pcrByUnion.get(u.id)?.children || [];
      if (!kids.length) continue;
      const [a, b] = u.partners || [];
      const sa = shift[comp.get(a)], sb = shift[comp.get(b)];
      if (!Number.isFinite(sa) || !Number.isFinite(sb)) continue;
      const ga = sa + off.get(a);
      const gb = sb + off.get(b);
      const kc = comp.get(kids[0]);
      const want = Math.max(ga, gb) + 1 - off.get(kids[0]);
      if (want > shift[kc]) {
        shift[kc] = want;
        changed = true;
      }
    }
    if (!changed) { converged = true; break; }
  }
  if (!converged || shift.some((s) => !Number.isFinite(s))) return null;

  // Align the anchor's connected group to generation 3; keep unrelated
  // disconnected islands near their previous generation.
  const gen = new Map();
  const anchorShift = anchorId && comp.has(anchorId)
    ? 3 - (shift[comp.get(anchorId)] + off.get(anchorId))
    : 0;
  for (const id of ids) {
    gen.set(id, shift[comp.get(id)] + off.get(id) + anchorShift);
  }

  // Every newly-marked crossGeneration union must genuinely span different rows (1..MAX_PASSES).
  for (const uid of newlyAdded) {
    const u = dp.unions.find((x) => x.id === uid);
    if (!u) return null;
    const [a, b] = u.partners || [];
    const gap = Math.abs(gen.get(a) - gen.get(b));
    if (gap < 1 || gap > MAX_PASSES) return null;
  }

  // Verify exact round-trip through computeGenerations (what finalizeGraph runs).
  const test = {
    individuals: dp.individuals.map((i) => ({ ...i, generation: gen.get(i.id) })),
    unions: dp.unions.map((u) => (crossSet.has(u.id) ? { ...u, crossGeneration: true } : { ...u })),
    parentChildRelationships: dp.parentChildRelationships.map((r) => ({ ...r, children: [...r.children] })),
  };
  const warnings = anchorId ? computeGenerations(test, anchorId, 3) : [];
  if (!isGenerationsConsistent(test, warnings)) return null;

  // Re-check newly-added crossGen unions still genuinely differ after computeGenerations.
  const finalById = new Map(test.individuals.map((i) => [i.id, i]));
  for (const uid of newlyAdded) {
    const u = test.unions.find((x) => x.id === uid);
    const [a, b] = u.partners || [];
    const gap = Math.abs(finalById.get(a).generation - finalById.get(b).generation);
    if (gap < 1 || gap > MAX_PASSES) return null;
  }

  return new Map(test.individuals.map((i) => [i.id, i.generation]));
}

/**
 * Fallback level assignment (like ped.js `descentLevels`) for graphs where
 * 3+ unions simultaneously need crossGeneration.
 */
function descentCandidateSet(dp, candidates) {
  const level = new Map(dp.individuals.map((i) => [i.id, 0]));
  const idx = indexGraph(dp);
  const children = new Map(dp.individuals.map((i) => [i.id, []]));
  for (const rel of dp.parentChildRelationships) {
    const u = idx.unionById.get(rel.unionId);
    for (const p of (u?.partners || [])) {
      for (const c of rel.children) children.get(p)?.push(c);
    }
  }
  const candSet = new Set(candidates.map((u) => u.id));
  for (let round = 0, changed = true; changed && round <= dp.individuals.length * 2; round++) {
    changed = false;
    const raise = (id, v) => { if (v > level.get(id)) { level.set(id, v); changed = true; } };
    for (const ind of dp.individuals) {
      const uid = idx.bioParentUnion.get(ind.id);
      if (uid) {
        const partners = idx.unionById.get(uid)?.partners || [];
        if (partners.length) raise(ind.id, Math.max(...partners.map((p) => level.get(p))) + 1);
      } else {
        for (const uId of idx.unionsOf.get(ind.id) || []) {
          const u = idx.unionById.get(uId);
          for (const p of u.partners) if (p !== ind.id) raise(ind.id, level.get(p));
        }
        for (const c of children.get(ind.id) || []) raise(ind.id, level.get(c) - 1);
      }
    }
  }
  return candidates.filter((u) => candSet.has(u.id) && level.get(u.partners[0]) !== level.get(u.partners[1])).map((u) => u.id);
}

/**
 * Reconcile generations in `graph` (mutates `graph` in place when `apply` is
 * true, or dry-runs when `apply` is false).
 *
 * @returns {{ ok: boolean, markedUnionIds: string[] }}
 */
export function reconcileGenerations(graph, { anchorId = 'proband', apply = true } = {}) {
  const anchor = resolveAnchor(graph, anchorId);
  const dp = displayParentage(graph).graph;

  // 1. Fast path: already consistent without changing any crossGeneration flags.
  const dry = {
    individuals: dp.individuals.map((i) => ({ ...i })),
    unions: dp.unions.map((u) => ({ ...u })),
    parentChildRelationships: dp.parentChildRelationships.map((r) => ({ ...r, children: [...r.children] })),
  };
  const dryWarnings = anchor ? computeGenerations(dry, anchor, 3) : [];
  if (isGenerationsConsistent(dry, dryWarnings)) {
    return { ok: true, markedUnionIds: [] };
  }

  // 2. Never reconcile over biological impossibilities.
  if (hasAncestryCycle(graph) || hasAncestorPartner(dp)) {
    return { ok: false, markedUnionIds: [] };
  }

  const existingCross = new Set(dp.unions.filter((u) => u.crossGeneration).map((u) => u.id));
  const candidates = cycleCandidateUnions(dp, existingCross);
  if (!candidates.length) {
    return { ok: false, markedUnionIds: [] };
  }

  const prevGen = new Map(graph.individuals.map((i) => [i.id, i.generation]));
  const kinIdx = indexGraph(graph);
  const isBloodCouple = new Map(candidates.map((u) => [u.id, !!kinshipOf(graph, u.partners[0], u.partners[1], kinIdx)]));

  const scoreSolution = (addedIds, gens) => {
    const nonBloodCount = addedIds.filter((id) => !isBloodCouple.get(id)).length;
    let totalGap = 0;
    for (const id of addedIds) {
      const u = dp.unions.find((x) => x.id === id);
      totalGap += Math.abs(gens.get(u.partners[0]) - gens.get(u.partners[1]));
    }
    let moved = 0;
    for (const [id, g] of gens) if (prevGen.get(id) !== g) moved++;
    return [addedIds.length, nonBloodCount, totalGap, moved, addedIds.join(',')];
  };
  const better = (a, b) => {
    if (!b) return true;
    for (let k = 0; k < a.length; k++) {
      if (a[k] !== b[k]) return a[k] < b[k];
    }
    return false;
  };

  let best = null; // { addedIds, gens, score }

  const tryAdded = (addedIds) => {
    const crossSet = new Set([...existingCross, ...addedIds]);
    const gens = solveForCrossGen(dp, crossSet, addedIds, anchor);
    if (!gens) return;
    const score = scoreSolution(addedIds, gens);
    if (!best || better(score, best.score)) best = { addedIds, gens, score };
  };

  // 3. Size 1: single cycle union marked crossGeneration.
  for (const u of candidates) tryAdded([u.id]);

  // 4. Size 2: pair of cycle unions (multi-loop cross-generation pedigrees).
  if (!best && candidates.length >= 2) {
    const capped = candidates.slice(0, 24);
    for (let i = 0; i < capped.length; i++) {
      for (let j = i + 1; j < capped.length; j++) {
        tryAdded([capped[i].id, capped[j].id]);
      }
    }
  }

  // 5. Fallback for 3+ simultaneous cross-generation loops.
  if (!best && candidates.length >= 3) {
    let added = descentCandidateSet(dp, candidates);
    if (added.length) {
      tryAdded(added);
      // Greedily prune redundant unions if the descent set worked.
      if (best) {
        let minimal = [...added];
        for (const id of [...minimal]) {
          const reduced = minimal.filter((x) => x !== id);
          const gens = solveForCrossGen(dp, new Set([...existingCross, ...reduced]), reduced, anchor);
          if (gens) {
            minimal = reduced;
            best = { addedIds: minimal, gens, score: scoreSolution(minimal, gens) };
          }
        }
      }
    }
  }

  if (!best) return { ok: false, markedUnionIds: [] };

  if (apply) {
    const markSet = new Set(best.addedIds);
    for (const u of graph.unions) {
      if (markSet.has(u.id)) u.crossGeneration = true;
    }
    for (const ind of graph.individuals) {
      if (best.gens.has(ind.id)) ind.generation = best.gens.get(ind.id);
    }
  }

  return { ok: true, markedUnionIds: best.addedIds };
}
