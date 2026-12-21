/**
 * lineageHighlight.js — UXR-1 smart relationship & lineage path highlighting.
 *
 * Pure, read-only graph computation: takes a pedigree graph and the current
 * selection (1 person, 2 people / couple, or more) and returns the exact
 * ownership sets of nodes and edges to highlight — without ever modifying
 * layout coordinates, routing geometry, or graph state.
 *
 * Clinical invariants respected:
 *  - Derived strictly from graph relationships (`unionId`, `childId`,
 *    `geneticParents`, `socialParentLinks`, `reproductiveLinks`).
 *  - Consanguinity paths only exist when shared ancestors are present in the
 *    graph (rule 4 / UXR-1 A3); `reported_unresolved` unions never fabricate
 *    ancestor paths.
 *  - Runs in O(V + E) even on multi-loop inbred pedigrees (CS-10 / CS-12,
 *    double first cousins, berdel) — well within UXR-1 A9 (< 100 ms on 300 nodes).
 */
import { indexGraph } from './model';
import { kinshipOf, kinshipCoefficient, childInbreeding, degreeLabel, cousinMarriageName } from './kinship';

export const LINEAGE_PATH_COUNT = 4;

/** Record `key -> pathIdx` keeping the lowest index if already set (deterministic). */
function put(map, key, pathIdx) {
  if (!key) return;
  if (!map.has(key) || pathIdx < map.get(key)) map.set(key, pathIdx);
}

/**
 * All nodes and directed genetic parent edges `(child -> parent)` that lie on
 * ANY simple upward path from `descendant` to `ancestor` in O(V + E).
 * Handles arbitrary inbreeding loops with zero exponential blowup.
 */
function pathsUpTo(idx, descendant, ancestor) {
  // 1. All genetic ancestors reachable upward from `descendant` (incl. itself)
  const ancOfDesc = new Set([descendant]);
  const childrenInSubgraph = new Map(); // parent -> Set<child> (reverse edges inside ancOfDesc)
  const upStack = [descendant];
  while (upStack.length) {
    const cur = upStack.pop();
    const gp = idx.geneticParents(cur);
    if (!gp) continue;
    for (const p of gp) {
      if (!p || p === cur || idx.byId.get(p)?.placeholder) continue;
      if (!childrenInSubgraph.has(p)) childrenInSubgraph.set(p, new Set());
      childrenInSubgraph.get(p).add(cur);
      if (!ancOfDesc.has(p)) {
        ancOfDesc.add(p);
        upStack.push(p);
      }
    }
  }
  if (!ancOfDesc.has(ancestor)) return null;

  // 2. Intersect with nodes reachable downward from `ancestor` inside `ancOfDesc`
  const onPath = new Set([ancestor]);
  const steps = []; // [childId, parentId]
  const downStack = [ancestor];
  while (downStack.length) {
    const p = downStack.pop();
    const kids = childrenInSubgraph.get(p);
    if (!kids) continue;
    for (const c of kids) {
      steps.push([c, p]);
      if (!onPath.has(c)) {
        onPath.add(c);
        downStack.push(c);
      }
    }
  }
  if (!onPath.has(descendant)) return null;

  // Shortest generation span from descendant up to ancestor (BFS)
  let span = 0;
  const dist = new Map([[descendant, 0]]);
  const q = [descendant];
  for (let head = 0; head < q.length; head++) {
    const cur = q[head];
    if (cur === ancestor) { span = dist.get(cur); break; }
    for (const p of idx.geneticParents(cur) || []) {
      if (!p || !onPath.has(p) || dist.has(p)) continue;
      dist.set(p, dist.get(cur) + 1);
      q.push(p);
    }
  }
  return { onPath, steps, span };
}

/** Add one genetic `(child -> parent)` lineage step onto the highlight sets. */
function addLineageStep(idx, state, childId, parentId, pathIdx) {
  state.nodes.add(childId);
  state.nodes.add(parentId);
  put(state.pathIndexByNode, childId, pathIdx);
  put(state.pathIndexByNode, parentId, pathIdx);

  const bioUid = idx.bioParentUnion.get(childId);
  const reproLinks = idx.reproByChild.get(childId) || [];
  const donorLink = reproLinks.find((l) => l.personId === parentId);
  if (donorLink) {
    put(state.reproLinks, `${childId}\0${parentId}`, pathIdx);
    // Surrogate carries the child under her virtual bond
    if (donorLink.role === 'surrogate') put(state.carriedChildStems, childId, pathIdx);
    return;
  }
  if (bioUid) {
    const u = idx.unionById.get(bioUid);
    if (u && u.partners.includes(parentId)) {
      put(state.unionLines, bioUid, pathIdx);
      put(state.descentUnions, bioUid, pathIdx);
      put(state.childStems, `${bioUid}\0${childId}`, pathIdx);
      // If carried by a gestational carrier, the descent goes via reproLine + carrier stem
      const carrier = reproLinks.find((l) => l.role === 'gestational_carrier');
      if (carrier) {
        put(state.reproLinks, `${childId}\0${carrier.personId}`, pathIdx);
        put(state.carriedChildStems, childId, pathIdx);
      }
    }
  }
}

function emptyState(mode) {
  return {
    active: true,
    mode,
    nodes: new Set(),
    ancestors: new Set(),
    pathIndexByNode: new Map(),
    unionLines: new Map(),
    descentUnions: new Map(),
    childStems: new Map(),
    carriedChildStems: new Map(),
    allChildrenUnions: new Map(),
    adoptiveLinks: new Map(),
    reproLinks: new Map(),
    twinPairs: new Set(),
    coupleUnionId: null,
    degree: null,
    cousinName: null,
    inbreedingF: 0,
    sharedGenes: 0,
    commonAncestorIds: [],
    pathCount: 0,
    generationSpan: 0,
  };
}

/**
 * Compute the highlight sets for the current graph and selection.
 * Returns `null` when nothing is selected (or graph is empty).
 */
export function computeLineageHighlight(graph, selectedIds = []) {
  if (!graph || !Array.isArray(graph.individuals) || !graph.individuals.length) return null;
  const ids = (selectedIds || []).filter((id) => graph.individuals.some((i) => i.id === id));
  if (!ids.length) return null;

  const idx = indexGraph(graph);
  const socialLinks = graph.socialParentLinks || [];
  const reproAll = graph.reproductiveLinks || [];

  // ── 1 person selected (UXR-1 A2): parent union + partner unions + children ──
  if (ids.length === 1) {
    const p = ids[0];
    const st = emptyState('single');
    st.nodes.add(p);
    put(st.pathIndexByNode, p, 0);

    // Biological parent union
    const bioUid = idx.bioParentUnion.get(p);
    if (bioUid) {
      const u = idx.unionById.get(bioUid);
      if (u) {
        for (const partner of u.partners || []) st.nodes.add(partner);
        put(st.unionLines, bioUid, 0);
        put(st.descentUnions, bioUid, 0);
        put(st.childStems, `${bioUid}\0${p}`, 0);
      }
    }

    // Social parent links (adopted in / adopted by relatives — couple or single person)
    for (const sl of socialLinks) {
      if (sl.childId === p) {
        if (sl.unionId) {
          const u = idx.unionById.get(sl.unionId);
          if (!u) continue;
          for (const partner of u.partners || []) st.nodes.add(partner);
          put(st.unionLines, sl.unionId, 0);
          if (!bioUid) {
            // Adopted-in: drawn under social parents via displayParentage
            put(st.descentUnions, sl.unionId, 0);
            put(st.childStems, `${sl.unionId}\0${p}`, 0);
          } else {
            // Adopted by relatives: dashed adoptiveDescent line
            put(st.adoptiveLinks, `${sl.unionId}\0${p}`, 0);
          }
        } else if (sl.personId) {
          st.nodes.add(sl.personId);
          put(st.adoptiveLinks, `p:${sl.personId}\0${p}`, 0);
        }
      } else if (sl.personId === p) {
        st.nodes.add(sl.childId);
        put(st.adoptiveLinks, `p:${sl.personId}\0${sl.childId}`, 0);
      }
    }

    // Assisted reproduction links involving `p` (as child or as donor/carrier)
    for (const rl of reproAll) {
      if (rl.childId === p) {
        st.nodes.add(rl.personId);
        put(st.reproLinks, `${rl.childId}\0${rl.personId}`, 0);
        if (rl.role === 'gestational_carrier' || rl.role === 'surrogate') put(st.carriedChildStems, p, 0);
      } else if (rl.personId === p) {
        st.nodes.add(rl.childId);
        put(st.reproLinks, `${rl.childId}\0${rl.personId}`, 0);
        if (rl.role === 'gestational_carrier' || rl.role === 'surrogate') put(st.carriedChildStems, rl.childId, 0);
      }
    }

    // Partner unions and their children (biological + social)
    for (const uid of idx.unionsOf.get(p) || []) {
      const u = idx.unionById.get(uid);
      if (!u) continue;
      for (const partner of u.partners || []) st.nodes.add(partner);
      put(st.unionLines, uid, 0);

      const bioKids = idx.childrenOf(uid);
      const socKids = socialLinks.filter((l) => l.unionId === uid).map((l) => l.childId);
      const allKids = [...new Set([...bioKids, ...socKids])];
      for (const c of allKids) {
        st.nodes.add(c);
        for (const rl of idx.reproByChild.get(c) || []) {
          st.nodes.add(rl.personId);
          put(st.reproLinks, `${c}\0${rl.personId}`, 0);
          if (rl.role === 'gestational_carrier' || rl.role === 'surrogate') put(st.carriedChildStems, c, 0);
        }
      }
      if (allKids.length > 0) {
        put(st.descentUnions, uid, 0);
        put(st.allChildrenUnions, uid, 0);
      }
    }
    return st;
  }

  // ── 2 people selected (couple clicked OR two people chosen via multi-select) ──
  if (ids.length === 2) {
    const [a, b] = ids;
    const couple = (graph.unions || []).find((u) => u.partners.includes(a) && u.partners.includes(b)) || null;

    // 2a. Check direct ancestor–descendant lineage first (only when not a couple)
    if (!couple) {
      const directAB = pathsUpTo(idx, b, a); // a is ancestor of b
      const directBA = directAB ? null : pathsUpTo(idx, a, b); // b is ancestor of a
      const direct = directAB || directBA;
      if (direct) {
        const st = emptyState('direct_lineage');
        const topAnc = directAB ? a : b;
        st.ancestors.add(topAnc);
        st.commonAncestorIds = [topAnc];
        st.generationSpan = direct.span;
        st.pathCount = 1;
        const phi = kinshipCoefficient(graph, a, b, idx);
        st.sharedGenes = 2 * phi;
        for (const [c, p] of direct.steps) addLineageStep(idx, st, c, p, 0);
        return st;
      }
    }

    // 2b. Check shared drawn ancestors (consanguineous couple OR any two related people)
    const kin = kinshipOf(graph, a, b, idx);
    if (kin && kin.ancestors && kin.ancestors.length > 0) {
      const st = emptyState(couple ? 'consanguineous' : 'shared_ancestors');
      st.coupleUnionId = couple ? couple.id : null;
      st.degree = kin.degree ? degreeLabel(kin.degree) : null;
      st.cousinName = cousinMarriageName(graph, a, b, idx);
      st.commonAncestorIds = [...kin.ancestors];
      st.pathCount = kin.couples.length;
      if (couple) {
        st.inbreedingF = childInbreeding(graph, couple.id, idx);
        put(st.unionLines, couple.id, 0);
      } else {
        st.sharedGenes = 2 * kinshipCoefficient(graph, a, b, idx);
      }
      st.nodes.add(a);
      st.nodes.add(b);

      // Siblings who are twins: highlight their twin mark when both are selected
      const bioA = idx.bioParentUnion.get(a);
      if (bioA && bioA === idx.bioParentUnion.get(b)) {
        const mults = idx.pcrByUnion.get(bioA)?.multiples || [];
        if (mults.some((m) => m.children.includes(a) && m.children.includes(b))) st.twinPairs.add(bioA);
      }

      // Trace every common-ancestor couple in its own colorblind-safe path group
      kin.couples.forEach((group, coupleIdx) => {
        const pathIdx = coupleIdx % LINEAGE_PATH_COUNT;
        for (const anc of group.ancestors) {
          st.ancestors.add(anc);
          st.nodes.add(anc);
          put(st.pathIndexByNode, anc, pathIdx);
        }
        // Highlight the common ancestor couple's own union line if they are a pair
        if (group.ancestors.length === 2) {
          const [g1, g2] = group.ancestors;
          const ancUnion = (graph.unions || []).find((u) => u.partners.includes(g1) && u.partners.includes(g2));
          if (ancUnion) put(st.unionLines, ancUnion.id, pathIdx);
        }
        for (const anc of group.ancestors) {
          const pa = pathsUpTo(idx, a, anc);
          const pb = pathsUpTo(idx, b, anc);
          if (pa) for (const [c, p] of pa.steps) addLineageStep(idx, st, c, p, pathIdx);
          if (pb) for (const [c, p] of pb.steps) addLineageStep(idx, st, c, p, pathIdx);
        }
      });
      return st;
    }

    // 2c. Couple marked consanguineous without drawn shared ancestors (Rule 4 / UXR-1 A3)
    if (couple && (couple.consanguineous || couple.consanguinityStatus === 'reported_unresolved')) {
      const st = emptyState('unresolved_consanguinity');
      st.coupleUnionId = couple.id;
      st.nodes.add(a);
      st.nodes.add(b);
      put(st.unionLines, couple.id, 0);
      return st;
    }

    // 2d. Non-consanguineous couple: focus the couple, their union line, and their children
    if (couple) {
      const st = emptyState('couple');
      st.coupleUnionId = couple.id;
      st.nodes.add(a);
      st.nodes.add(b);
      put(st.unionLines, couple.id, 0);
      const bioKids = idx.childrenOf(couple.id);
      const socKids = socialLinks.filter((l) => l.unionId === couple.id).map((l) => l.childId);
      const allKids = [...new Set([...bioKids, ...socKids])];
      for (const c of allKids) {
        st.nodes.add(c);
        for (const rl of idx.reproByChild.get(c) || []) {
          st.nodes.add(rl.personId);
          put(st.reproLinks, `${c}\0${rl.personId}`, 0);
          if (rl.role === 'gestational_carrier' || rl.role === 'surrogate') put(st.carriedChildStems, c, 0);
        }
      }
      if (allKids.length > 0) {
        put(st.descentUnions, couple.id, 0);
        put(st.allChildrenUnions, couple.id, 0);
      }
      return st;
    }

    // 2e. Two unrelated non-partner people
    const st = emptyState('unrelated');
    st.nodes.add(a);
    st.nodes.add(b);
    return st;
  }

  // ── 3+ people selected: keep selected people visible, no misleading path ──
  const st = emptyState('multi');
  for (const id of ids) st.nodes.add(id);
  return st;
}

/**
 * Determine whether a rendered layout edge is highlighted by `hl`, based
 * strictly on its ownership metadata (`unionId`, `childId`, `personId`).
 */
export function matchEdgeHighlight(hl, edge) {
  if (!hl || !hl.active || !edge) return { highlighted: false, pathIndex: 0 };
  const uid = edge.unionId;
  switch (edge.type) {
    case 'union':
    case 'consanguineousUnion':
    case 'consanguineousUnionUnresolved':
    case 'divorceSlash':
    case 'childless':
    case 'lineNote':
      if (uid && hl.unionLines.has(uid)) return { highlighted: true, pathIndex: hl.unionLines.get(uid) };
      return { highlighted: false, pathIndex: 0 };

    case 'parentChildDrop':
    case 'sibship':
      if (uid && hl.allChildrenUnions.has(uid)) return { highlighted: true, pathIndex: hl.allChildrenUnions.get(uid) };
      if (uid && hl.descentUnions.has(uid)) return { highlighted: true, pathIndex: hl.descentUnions.get(uid) };
      return { highlighted: false, pathIndex: 0 };

    case 'childStem':
      if (uid && hl.allChildrenUnions.has(uid)) return { highlighted: true, pathIndex: hl.allChildrenUnions.get(uid) };
      if (uid && edge.childId && hl.childStems.has(`${uid}\0${edge.childId}`)) {
        return { highlighted: true, pathIndex: hl.childStems.get(`${uid}\0${edge.childId}`) };
      }
      if (edge.childId && hl.carriedChildStems.has(edge.childId)) {
        return { highlighted: true, pathIndex: hl.carriedChildStems.get(edge.childId) };
      }
      return { highlighted: false, pathIndex: 0 };

    case 'twinBar':
    case 'twinUnknown':
      if (uid && hl.allChildrenUnions.has(uid)) return { highlighted: true, pathIndex: hl.allChildrenUnions.get(uid) };
      if (uid && hl.twinPairs.has(uid)) return { highlighted: true, pathIndex: 0 };
      return { highlighted: false, pathIndex: 0 };

    case 'adoptiveDescent':
      if (uid && hl.allChildrenUnions.has(uid)) return { highlighted: true, pathIndex: hl.allChildrenUnions.get(uid) };
      if (uid && edge.childId && hl.adoptiveLinks.has(`${uid}\0${edge.childId}`)) {
        return { highlighted: true, pathIndex: hl.adoptiveLinks.get(`${uid}\0${edge.childId}`) };
      }
      if (edge.personId && edge.childId && hl.adoptiveLinks.has(`p:${edge.personId}\0${edge.childId}`)) {
        return { highlighted: true, pathIndex: hl.adoptiveLinks.get(`p:${edge.personId}\0${edge.childId}`) };
      }
      return { highlighted: false, pathIndex: 0 };

    case 'reproLine':
      if (uid && hl.allChildrenUnions.has(uid)) return { highlighted: true, pathIndex: hl.allChildrenUnions.get(uid) };
      if (edge.childId && edge.personId && hl.reproLinks.has(`${edge.childId}\0${edge.personId}`)) {
        return { highlighted: true, pathIndex: hl.reproLinks.get(`${edge.childId}\0${edge.personId}`) };
      }
      return { highlighted: false, pathIndex: 0 };

    default:
      return { highlighted: false, pathIndex: 0 };
  }
}
