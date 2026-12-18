// @vitest-environment jsdom
/**
 * lineageHighlight.test.js — UXR-1 smart relationship & lineage path highlighting.
 *
 * Tests both the pure graph path engine (src/graph/lineageHighlight.js) and the
 * rendered app (App + PedigreeCanvas + IndividualEditor + exportUtils) in jsdom
 * against acceptance criteria A1–A6, A9.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, settle, createElement } from './support/dom';
import { computeLineageHighlight, matchEdgeHighlight } from '../graph/lineageHighlight';
import { buildTemplate, DOUBLE_FIRST_COUSINS } from '../graph/templates';
import { starterDocument, usePedigreeStore } from '../state/usePedigreeStore';
import { computePedigreeLayoutV2 } from '../utils/pedigreeLayoutV2';
import { prepareExportSvg } from '../utils/exportUtils';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import App from '../App';

describe('computeLineageHighlight (pure graph logic)', () => {
  it('A2: single person highlights parent union, partner unions and children — never unrelated lines or sibling stems', () => {
    const S = usePedigreeStore.getState;
    S().resetPedigree();
    // Add sibling to proband, spouse + child to proband, and an uncle on father's side with a child
    S().addSiblingTo('proband', 'female');
    S().addSpouseTo('proband', 'female');
    const spouseId = S().doc.graph.unions.find((u) => u.partners.includes('proband')).partners.find((p) => p !== 'proband');
    S().addChildTo('proband', 'male');
    S().addParentsTo('father', {});
    S().addSiblingTo('father', 'male');
    const graph = S().doc.graph;
    const layout = computePedigreeLayoutV2(graph);

    const hl = computeLineageHighlight(graph, ['proband']);
    expect(hl.mode).toBe('single');

    const parentUnion = graph.parentChildRelationships.find((r) => r.children.includes('proband')).unionId;
    const partnerUnion = graph.unions.find((u) => u.partners.includes('proband')).id;
    const probandChild = graph.parentChildRelationships.find((r) => r.unionId === partnerUnion).children[0];
    const sibling = graph.parentChildRelationships.find((r) => r.unionId === parentUnion).children.find((c) => c !== 'proband');
    const gpUnion = graph.parentChildRelationships.find((r) => r.children.includes('father')).unionId;

    // Nodes: proband, parents, spouse, child — NOT sibling, NOT grandparents/uncle
    expect(hl.nodes.has('proband')).toBe(true);
    expect(hl.nodes.has('father')).toBe(true);
    expect(hl.nodes.has('mother')).toBe(true);
    expect(hl.nodes.has(spouseId)).toBe(true);
    expect(hl.nodes.has(probandChild)).toBe(true);
    expect(hl.nodes.has(sibling)).toBe(false);

    // Edges checked strictly by ownership
    const matched = layout.edges.filter((e) => matchEdgeHighlight(hl, e).highlighted);
    const unmatched = layout.edges.filter((e) => !matchEdgeHighlight(hl, e).highlighted);

    expect(matched.some((e) => e.unionId === parentUnion && e.type === 'union')).toBe(true);
    expect(matched.some((e) => e.unionId === parentUnion && e.type === 'parentChildDrop')).toBe(true);
    expect(matched.some((e) => e.type === 'childStem' && e.childId === 'proband')).toBe(true);
    expect(matched.some((e) => e.unionId === partnerUnion && e.type === 'union')).toBe(true);
    expect(matched.some((e) => e.type === 'childStem' && e.childId === probandChild)).toBe(true);

    // Sibling's stem and grandparents' union MUST NOT be highlighted
    expect(unmatched.some((e) => e.type === 'childStem' && e.childId === sibling)).toBe(true);
    expect(unmatched.some((e) => e.unionId === gpUnion && e.type === 'union')).toBe(true);
  });

  it('A3: first-cousin couple highlights both paths to shared grandparents and marks common ancestors', () => {
    const r = buildTemplate(starterDocument(), { pairs: [{ father: ['male'], mother: ['male'] }] });
    expect(r.ok).toBe(true);
    const graph = r.doc.graph;
    const hl = computeLineageHighlight(graph, ['father', 'mother']);

    expect(hl.mode).toBe('consanguineous');
    expect(hl.pathCount).toBe(1);
    expect(hl.inbreedingF).toBeCloseTo(1 / 16, 6);
    expect(hl.ancestors.size).toBe(2);
    expect(hl.nodes.has('father')).toBe(true);
    expect(hl.nodes.has('mother')).toBe(true);
    // Proband is NOT on the upward ancestor path of father & mother
    expect(hl.nodes.has('proband')).toBe(false);

    // Both the parents' consanguineous union and the shared grandparents' union are highlighted
    const parentsUnion = graph.unions.find((u) => u.partners.includes('father') && u.partners.includes('mother'));
    expect(hl.unionLines.has(parentsUnion.id)).toBe(true);
    const [g1, g2] = [...hl.ancestors];
    const ancUnion = graph.unions.find((u) => u.partners.includes(g1) && u.partners.includes(g2));
    expect(hl.unionLines.has(ancUnion.id)).toBe(true);
  });

  it('A3: double first cousins (two shared-ancestor couples) produces two distinct path indices', () => {
    const r = buildTemplate(starterDocument(), DOUBLE_FIRST_COUSINS[0].spec);
    expect(r.ok).toBe(true);
    const graph = r.doc.graph;
    const hl = computeLineageHighlight(graph, ['father', 'mother']);

    expect(hl.mode).toBe('consanguineous');
    expect(hl.pathCount).toBe(2);
    expect(hl.inbreedingF).toBeCloseTo(1 / 8, 6);
    expect(hl.ancestors.size).toBe(4);
    const pathIndices = new Set([...hl.ancestors].map((id) => hl.pathIndexByNode.get(id)));
    expect(pathIndices).toEqual(new Set([0, 1]));
  });

  it('A3 & Rule 4: reported_unresolved consanguinity without shared ancestors fabricates no ancestor path', () => {
    const S = usePedigreeStore.getState;
    S().resetPedigree();
    const u = S().doc.graph.unions.find((x) => x.partners.includes('father') && x.partners.includes('mother'));
    S().setUnionRelationshipBackground(u.id, 'consanguinity_reported');
    const hl = computeLineageHighlight(S().doc.graph, ['father', 'mother']);

    expect(hl.mode).toBe('unresolved_consanguinity');
    expect(hl.ancestors.size).toBe(0);
    expect([...hl.nodes].sort()).toEqual(['father', 'mother']);
    expect(hl.unionLines.has(u.id)).toBe(true);
    expect(hl.descentUnions.size).toBe(0);
  });

  it('direct ancestor–descendant pair traces the direct genetic chain and generation span', () => {
    const S = usePedigreeStore.getState;
    S().resetPedigree();
    S().addParentsTo('father', {});
    const gp = S().doc.graph.unions.find((u) => S().doc.graph.parentChildRelationships.some((r) => r.unionId === u.id && r.children.includes('father'))).partners[0];
    const hl = computeLineageHighlight(S().doc.graph, [gp, 'proband']);

    expect(hl.mode).toBe('direct_lineage');
    expect(hl.generationSpan).toBe(2);
    expect(hl.ancestors.has(gp)).toBe(true);
    expect(hl.nodes.has('proband')).toBe(true);
    expect(hl.nodes.has('father')).toBe(true);
    expect(hl.nodes.has('mother')).toBe(false);
  });

  it('A9: runs well under 100 ms on a large 263+ person multi-loop pedigree', () => {
    const fixture = JSON.parse(readFileSync(join(process.cwd(), 'src/__tests__/regression/ki3/ki3-p3-263.json'), 'utf8'));
    const graph = fixture.graph || fixture;
    const consUnion = graph.unions.find((u) => u.consanguineous) || graph.unions[0];
    const t0 = performance.now();
    const hl = computeLineageHighlight(graph, consUnion.partners);
    const dt = performance.now() - t0;
    expect(hl).not.toBeNull();
    expect(dt).toBeLessThan(100);
  });
});

describe('Lineage view in the rendered app (screen behaviour, A1–A6)', () => {
  let view;
  const S = () => usePedigreeStore.getState();
  const $ = (sel) => view.container.querySelector(sel);
  const $$ = (sel) => [...view.container.querySelectorAll(sel)];
  const click = (el) => settle(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    sessionStorage.clear();
    localStorage.clear();
    view = mount(createElement(App));
    await settle(() => S().resetPedigree());
  });

  afterEach(() => {
    view.unmount();
    vi.restoreAllMocks();
  });

  it('A1 & A4: defaults to standard view, toggles on/off, remembers in sessionStorage, never alters layout geometry', async () => {
    const toggle = () => $('.zoom-controls .lineage-toggle');
    expect(toggle()).not.toBeNull();
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect($('.lineage-banner')).toBeNull();

    // Snapshot layout coordinates before enabling lineage view
    const beforeNodes = S().pedigreeData.nodes.map((n) => [n.id, n.x, n.y]);
    const beforeEdges = S().pedigreeData.edges.map((e) => [e.type, e.x1, e.y1, e.x2, e.y2]);

    await click(toggle());
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(sessionStorage.getItem('peditree.lineageMode.v1')).toBe('1');
    expect($('.lineage-banner')?.textContent).toContain('Soy yolu açık');

    // A4: layout nodes and edges are identical
    const afterNodes = S().pedigreeData.nodes.map((n) => [n.id, n.x, n.y]);
    const afterEdges = S().pedigreeData.edges.map((e) => [e.type, e.x1, e.y1, e.x2, e.y2]);
    expect(afterNodes).toEqual(beforeNodes);
    expect(afterEdges).toEqual(beforeEdges);

    // Remount remembers session preference
    view.unmount();
    view = mount(createElement(App));
    await settle(() => {});
    expect($('.zoom-controls .lineage-toggle').getAttribute('aria-pressed')).toBe('true');
  });

  it('A3, A5, A6: consanguineous couple highlights ancestor paths and halo on screen, while export stays clean black-and-white', async () => {
    await settle(() => {
      S().newFromTemplate({ pairs: [{ father: ['male'], mother: ['male'] }] });
    });
    const parentsUnion = S().doc.graph.unions.find((u) => u.partners.includes('father') && u.partners.includes('mother'));
    // Click the consanguineous union line
    const hit = $(`.union-hit[data-union="${parentsUnion.id}"]`);
    expect(hit).not.toBeNull();
    await click(hit);

    // Turn on lineage view from the couple card button in the side panel
    const panelBtn = $$('.side-right button').find((b) => b.textContent.includes('Soy yolunu vurgula'));
    expect(panelBtn).not.toBeNull();
    await click(panelBtn);

    expect($('.pedigree-viewport.has-lineage-focus')).not.toBeNull();
    expect($$('.node-group.node-lineage-ancestor').length).toBe(2);
    expect($$('.lineage-ancestor-halo').length).toBe(2);
    expect($$('.edge-stroke.lineage-hl').length).toBeGreaterThan(0);
    expect($$('.node-group.node-lineage-dim').length).toBeGreaterThan(0);
    expect($('.lineage-banner')?.textContent).toContain('1. derece kuzen');
    expect($('.lineage-banner')?.textContent).toContain('Ortak atalar:');

    // A5: standard export strips every lineage class and every .ui-only ancestor halo
    const exported = prepareExportSvg($('#pedigree-svg'));
    expect(exported.querySelector('.has-lineage-focus')).toBeNull();
    expect(exported.querySelector('.lineage-hl')).toBeNull();
    expect(exported.querySelector('.lineage-dim')).toBeNull();
    expect(exported.querySelector('.node-lineage-ancestor')).toBeNull();
    expect(exported.querySelector('.node-lineage-dim')).toBeNull();
    expect(exported.querySelector('.lineage-ancestor-halo')).toBeNull();
  });

  it('A3: unresolved consanguinity shows warning pill and draws zero ancestor halos', async () => {
    const u = S().doc.graph.unions.find((x) => x.partners.includes('father') && x.partners.includes('mother'));
    await settle(() => {
      S().setUnionRelationshipBackground(u.id, 'consanguinity_reported');
      S().selectUnion(u.id);
    });
    await click($('.zoom-controls .lineage-toggle'));

    expect($('.lineage-banner-warn')).not.toBeNull();
    expect($('.lineage-banner')?.textContent).toContain('Ortak atalar çizimde yer almıyor');
    expect($$('.lineage-ancestor-halo').length).toBe(0);
  });
});
