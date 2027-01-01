// @vitest-environment jsdom
/**
 * directLinking.test.js — cross-generation sibling linking, direct parent–child
 * linking, same-person merging, automatic consanguinity double-line derivation,
 * and canvas "Pedigriden kişiyle bağla" picker (clinician request 2026-12-23).
 *
 * Reproduces the real clinical case:
 *   "benim babamın annesi ile annemin babaannesi kardeş"
 *   (father's mother [1 gen above father] is a sibling of mother's paternal
 *    grandmother [2 gens above mother] → parents are 1st cousins once removed,
 *    crossGeneration: true, consanguineous: true, F = 1/32).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  usePedigreeStore,
  computeSiblingCreationPlan,
  computeParentChildLinkPlan,
  computeMergePeoplePlan,
} from '../state/usePedigreeStore';
import { childInbreeding } from '../graph/kinship';
import { mount, settle, createElement } from './support/dom';
import App from '../App';

const S = () => usePedigreeStore.getState();
const person = (id) => S().doc.graph.individuals.find((i) => i.id === id);
const unionById = (id) => S().doc.graph.unions.find((u) => u.id === id);
const parentsOf = (childId) => {
  const g = S().doc.graph;
  const rel = g.parentChildRelationships.find((r) => r.children.includes(childId));
  const u = rel && g.unions.find((x) => x.id === rel.unionId);
  return u ? u.partners.map((pid) => g.individuals.find((i) => i.id === pid)) : [];
};
const parentBySex = (childId, sex) => parentsOf(childId).find((p) => p?.sex === sex);
const errors = () => S().integrityIssues.filter((i) => i.severity === 'error');

/** Climb from default trio to father's mother (patGm) and mother's father's mother (matPGm). */
function buildOnceRemovedBranches() {
  // Starter already has father -> (pat_gf, pat_gm) and mother -> (mat_gf, mat_gm)
  const patGm = parentBySex('father', 'female');
  const matGf = parentBySex('mother', 'male');
  expect(patGm).toBeTruthy();
  expect(matGf).toBeTruthy();
  const r = S().addParentsTo(matGf.id);
  expect(r.ok).toBe(true);
  const matPGm = parentBySex(matGf.id, 'female');
  const matPGf = parentBySex(matGf.id, 'male');
  expect(matPGm).toBeTruthy();
  return { patGm, matGf, matPGm, matPGf };
}

describe('Cross-generation sibling linking & auto consanguinity (clinician 2026-12-23)', () => {
  beforeEach(() => { S().resetPedigree(); });

  it('links "babamın annesi ile annemin babaannesi kardeş" and automatically makes parents cross-generation + consanguineous (F = 1/32)', () => {
    const { patGm, matPGm } = buildOnceRemovedBranches();
    // Before linking: different generations (patGm = 1, matPGm = 0), parents single line
    expect(person(patGm.id).generation).not.toBe(person(matPGm.id).generation);
    expect(unionById('U_PARENTS').consanguineous).toBe(false);
    expect(unionById('U_PARENTS').crossGeneration).toBeUndefined();

    const plan = computeSiblingCreationPlan(S().pedigreeData, patGm.id, matPGm.id);
    expect(plan.ok).toBe(true);
    expect(plan.crossGenerationUnions).toEqual(['U_PARENTS']);

    const res = S().addCustomConsanguinity(patGm.id, matPGm.id);
    expect(res.ok).toBe(true);
    expect(errors()).toEqual([]);

    // Now patGm and matPGm are siblings on the SAME generation
    expect(person(patGm.id).generation).toBe(person(matPGm.id).generation);
    // Father sits 1 generation above mother; proband sits 1 below mother
    expect(person('father').generation).toBe(person('mother').generation - 1);
    expect(person('proband').generation).toBe(person('mother').generation + 1);

    // Parents' union automatically becomes cross-generation AND consanguineous double line
    const up = unionById('U_PARENTS');
    expect(up.crossGeneration).toBe(true);
    expect(up.consanguineous).toBe(true);
    expect(up.consanguinityStatus).toBe('known_supported');
    expect(up.consanguinityDegree).toBe('first_cousin_once_removed');
    expect(up.consanguinityFromStructure).toBe(true);
    expect(childInbreeding(S().doc.graph, 'U_PARENTS')).toBeCloseTo(1 / 32, 10);

    // Drawn layout renders a consanguineous double-line union edge for U_PARENTS
    const upEdges = S().pedigreeData.edges.filter((e) => e.unionId === 'U_PARENTS');
    expect(upEdges.some((e) => e.type === 'consanguineousUnion')).toBe(true);

    // Undo cleanly restores non-consanguineous, non-cross-generation state
    S().undo();
    expect(unionById('U_PARENTS').consanguineous).toBe(false);
    expect(unionById('U_PARENTS').crossGeneration).toBeUndefined();
    expect(errors()).toEqual([]);
  });

  it('never falsely marks unrelated bridge couples crossGeneration when mat_gm also has drawn parents', () => {
    const { patGm, matPGm } = buildOnceRemovedBranches();
    const matGm = parentBySex('mother', 'female');
    expect(S().addParentsTo(matGm.id).ok).toBe(true);

    const res = S().addCustomConsanguinity(patGm.id, matPGm.id);
    expect(res.ok).toBe(true);
    expect(errors()).toEqual([]);

    const crossUnions = S().doc.graph.unions.filter((u) => u.crossGeneration).map((u) => u.id);
    expect(crossUnions).toEqual(['U_PARENTS']);
    expect(unionById('U_MAT_GP').crossGeneration).toBeUndefined();
    expect(person('mat_gf').generation).toBe(person('mat_gm').generation);
  });
});

describe('Direct parent–child linking (linkParentChild)', () => {
  beforeEach(() => { S().resetPedigree(); });

  it('links an existing great-grandparent as parent of mat_p_gm across generations and auto-derives consanguinity', () => {
    const { patGm, matPGm } = buildOnceRemovedBranches();
    expect(S().addParentsTo(patGm.id).ok).toBe(true);
    const patGGf = parentBySex(patGm.id, 'male');
    expect(patGGf).toBeTruthy();

    const plan = computeParentChildLinkPlan(S().pedigreeData, patGGf.id, matPGm.id);
    expect(plan.ok).toBe(true);
    expect(plan.action).toBe('attach');
    expect(plan.crossGenerationUnions).toEqual(['U_PARENTS']);

    const res = S().linkParentChild(patGGf.id, matPGm.id);
    expect(res.ok).toBe(true);
    expect(errors()).toEqual([]);
    expect(unionById('U_PARENTS').crossGeneration).toBe(true);
    expect(unionById('U_PARENTS').consanguineous).toBe(true);
    expect(unionById('U_PARENTS').consanguinityDegree).toBe('first_cousin_once_removed');
    expect(childInbreeding(S().doc.graph, 'U_PARENTS')).toBeCloseTo(1 / 32, 10);
  });

  it('creates a partner + union atomically when the chosen parent has no partner yet', () => {
    // Add an unpartnered maternal uncle, and an unparented person (proband's spouse)
    S().updateRelativeCount('maternalRelatives', 'uncles', 1);
    S().addSpouseTo('proband', 'female');
    const spouseId = S().lastCreated.spouseId;

    const plan = computeParentChildLinkPlan(S().pedigreeData, 'mat_uncle_0', spouseId);
    expect(plan.ok).toBe(true);
    expect(plan.action).toBe('create_union_and_attach');

    const res = S().linkParentChild('mat_uncle_0', spouseId);
    expect(res.ok).toBe(true);
    expect(errors()).toEqual([]);
    // Proband is now married to his maternal first cousin → automatic double line!
    const probandUnion = S().doc.graph.unions.find((u) => u.partners.includes('proband') && u.partners.includes(spouseId));
    expect(probandUnion.consanguineous).toBe(true);
    expect(probandUnion.consanguinityDegree).toBe('first_cousin');
  });

  it('asks which partner when parent has 2+ unions and attaches when unionId is specified', () => {
    S().addSpouseTo('mat_gf', 'female');
    const secondUnionId = S().lastCreated.unionId;
    S().addSpouseTo('father', 'female');
    const unparentedId = S().lastCreated.spouseId;

    const plan = computeParentChildLinkPlan(S().pedigreeData, 'mat_gf', unparentedId);
    expect(plan.ok).toBe(false);
    expect(plan.needsUnionChoice).toBe(true);
    expect(plan.unionIds).toContain(secondUnionId);

    const res = S().linkParentChild('mat_gf', unparentedId, { unionId: secondUnionId });
    expect(res.ok).toBe(true);
    expect(errors()).toEqual([]);
    expect(S().doc.graph.parentChildRelationships.find((r) => r.unionId === secondUnionId).children).toContain(unparentedId);
  });

  it('fills an unspecified-parent placeholder on the child’s existing parent union', () => {
    // Delete pat_gf so father's parent union has pat_gm + placeholder
    S().deleteIndividual('pat_gf');
    const placeholder = parentsOf('father').find((p) => p?.placeholder);
    expect(placeholder).toBeTruthy();

    // Add a standalone male (e.g. a spouse of mat_gm) and link him as father's missing parent
    S().addSpouseTo('mat_gm', 'male');
    const candidateMale = S().lastCreated.spouseId;
    const plan = computeParentChildLinkPlan(S().pedigreeData, candidateMale, 'father');
    expect(plan.ok).toBe(true);
    expect(plan.action).toBe('fill_placeholder');

    const res = S().linkParentChild(candidateMale, 'father');
    expect(res.ok).toBe(true);
    expect(errors()).toEqual([]);
    expect(person(placeholder.id)).toBeUndefined();
    expect(parentsOf('father').map((p) => p.id)).toContain(candidateMale);
  });

  it('refuses child who already has 2 real biological parents, ancestry cycles, and partner links', () => {
    // proband already has father + mother
    S().updateRelativeCount('maternalRelatives', 'uncles', 1);
    expect(S().linkParentChild('mat_uncle_0', 'proband').ok).toBe(false);
    // cycle: proband cannot be parent of mat_gf
    expect(S().linkParentChild('proband', 'mat_gf').ok).toBe(false);
    // partners cannot be parent-child
    expect(S().linkParentChild('father', 'mother').ok).toBe(false);
  });
});

describe('Same-person merging (mergePeople)', () => {
  beforeEach(() => { S().resetPedigree(); });

  it('merges duplicate ancestors drawn on both branches, collapses duplicate unions, and derives consanguinity', () => {
    const { patGm, matPGm } = buildOnceRemovedBranches();
    expect(S().addParentsTo(patGm.id).ok).toBe(true);
    expect(S().addParentsTo(matPGm.id).ok).toBe(true);
    const ggm1 = parentBySex(patGm.id, 'female');
    const ggf1 = parentBySex(patGm.id, 'male');
    const ggm2 = parentBySex(matPGm.id, 'female');
    const ggf2 = parentBySex(matPGm.id, 'male');
    S().updateIndividual(ggm2.id, { notes: 'DM tip 2', deceased: true });

    // Merge the two grandmothers first → half-first-cousins once removed (F = 1/64)
    const r1 = S().mergePeople(ggm1.id, ggm2.id);
    expect(r1.ok).toBe(true);
    expect(errors()).toEqual([]);
    expect(person(r1.created.keptId).notes).toBe('DM tip 2');
    expect(person(r1.created.keptId).deceased).toBe(true);
    expect(person(r1.created.retiredId)).toBeUndefined();
    expect(unionById('U_PARENTS').crossGeneration).toBe(true);
    expect(unionById('U_PARENTS').consanguineous).toBe(true);
    expect(childInbreeding(S().doc.graph, 'U_PARENTS')).toBeCloseTo(1 / 64, 10);

    // Then merge the two grandfathers → duplicate unions collapse into ONE union, full F = 1/32!
    const r2 = S().mergePeople(ggf1.id, ggf2.id);
    expect(r2.ok).toBe(true);
    expect(errors()).toEqual([]);
    expect(childInbreeding(S().doc.graph, 'U_PARENTS')).toBeCloseTo(1 / 32, 10);
    expect(unionById('U_PARENTS').consanguinityDegree).toBe('first_cousin_once_removed');
  });

  it('refuses merging people with different sexes or conflicting clinical names/ages', () => {
    const { patGm, matPGm, matPGf } = buildOnceRemovedBranches();
    expect(computeMergePeoplePlan(S().pedigreeData, patGm.id, matPGf.id).ok).toBe(false);

    S().updateIndividual(patGm.id, { displayLabel: 'Fatma' });
    S().updateIndividual(matPGm.id, { displayLabel: 'Ayşe' });
    const conflict = computeMergePeoplePlan(S().pedigreeData, patGm.id, matPGm.id);
    expect(conflict.ok).toBe(false);
    expect(conflict.reason).toMatch(/farklı/);
  });

  it('preserves consultand when merging a proband with a consultand', () => {
    const aunt = S().addSiblingTo('mother', 'female');
    expect(aunt.ok).toBe(true);
    const auntSp = S().addSpouseTo(aunt.created.childId, 'male');
    expect(auntSp.ok).toBe(true);
    const cousin = S().addChildToUnion(auntSp.created.unionId, 'female');
    expect(cousin.ok).toBe(true);
    const cousinSp = S().addSpouseTo(cousin.created.childId, 'male');
    expect(cousinSp.ok).toBe(true);
    const otherId = cousinSp.created.spouseId;
    expect(S().setConsultand(otherId).ok).toBe(true);
    expect(person('proband').proband).toBe(true);
    expect(person(otherId).consultand).toBe(true);

    const r = S().mergePeople('proband', otherId);
    expect(r.ok).toBe(true);
    expect(errors()).toEqual([]);
    expect(r.created.keptId).toBe('proband');
    expect(person('proband').proband).toBe(true);
    expect(person('proband').consultand).toBe(true);
  });

  it('refuses conflicting geneticTest values and preserves a single-sided geneticTest', () => {
    const { patGm, matPGm } = buildOnceRemovedBranches();
    expect(S().updateIndividual(matPGm.id, { geneticTest: 'tested', geneticNote: 'FBN1' }).ok).toBe(true);
    const r = S().mergePeople(patGm.id, matPGm.id);
    expect(r.ok).toBe(true);
    expect(person(r.created.keptId).geneticTest).toBe('tested');
    expect(person(r.created.keptId).geneticNote).toBe('FBN1');

    // Reset and test conflicting unnormalized/distinct geneticTest values
    S().resetPedigree();
    const b2 = buildOnceRemovedBranches();
    const raw = structuredClone(S().pedigreeData);
    raw.individuals.find((i) => i.id === b2.patGm.id).geneticTest = 'positive';
    raw.individuals.find((i) => i.id === b2.matPGm.id).geneticTest = 'negative';
    const conflict = computeMergePeoplePlan(raw, b2.patGm.id, b2.matPGm.id);
    expect(conflict.ok).toBe(false);
    expect(conflict.reason).toMatch(/genetik test/);

    // Through the store, both 'tested' with distinct notes keep both notes
    expect(S().updateIndividual(b2.patGm.id, { geneticTest: 'tested', geneticNote: 'pozitif' }).ok).toBe(true);
    expect(S().updateIndividual(b2.matPGm.id, { geneticTest: 'tested', geneticNote: 'negatif' }).ok).toBe(true);
    const r2 = S().mergePeople(b2.patGm.id, b2.matPGm.id);
    expect(r2.ok).toBe(true);
    expect(person(r2.created.keptId).geneticTest).toBe('tested');
    expect(person(r2.created.keptId).geneticNote).toBe('pozitif\nnegatif');
  });
});

describe('Screen UI — canvas "Pedigriden kişiyle bağla" & direct two-person linking', () => {
  let view;
  const $ = (sel) => view.container.querySelector(sel);
  const $$ = (sel) => [...view.container.querySelectorAll(sel)];
  const click = (el) => settle(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  const clickNode = (id) => {
    const el = $(`[data-node-id="${id}"]`);
    expect(el, `node ${id}`).toBeTruthy();
    return click(el);
  };
  const clickBtn = (re) => {
    const btn = $$('button').find((b) => re.test((b.textContent || '').trim()));
    expect(btn, `button matching ${re}`).toBeTruthy();
    return click(btn);
  };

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

  it('picks a second person directly from the canvas and links cross-generation siblings into an automatic double line', async () => {
    let branches;
    await settle(() => { branches = buildOnceRemovedBranches(); });
    const { patGm, matPGm } = branches;

    // 1. Select patGm on the drawing
    await clickNode(patGm.id);
    // 2. Click "Pedigriden kişiyle bağla (eş, kardeş, ebeveyn…)"
    await clickBtn(/Pedigriden kişiyle bağla/);
    expect(view.container.textContent).toContain('Bağlantı seçimi');

    // 3. Click matPGm on the pedigree SVG
    await clickNode(matPGm.id);
    // Both people are now selected and all direct link buttons are shown
    expect(S().selectedIds).toEqual([patGm.id, matPGm.id]);
    expect(view.container.textContent).toContain('Ebeveyn – çocuk yap');
    expect(view.container.textContent).toContain('Aynı kişi olarak birleştir');

    // 4. Click "Kardeş yap"
    await clickBtn(/^Kardeş yap$/);
    expect(errors()).toEqual([]);
    expect(unionById('U_PARENTS').crossGeneration).toBe(true);
    expect(unionById('U_PARENTS').consanguineous).toBe(true);
    expect(unionById('U_PARENTS').consanguinityDegree).toBe('first_cousin_once_removed');
  });

  it('links parent–child directly from the TwoPersonActions panel', async () => {
    let branches;
    await settle(() => { branches = buildOnceRemovedBranches(); });
    const { patGm, matPGm } = branches;
    await settle(() => S().addParentsTo(patGm.id));
    const patGGf = parentBySex(patGm.id, 'male');

    await clickNode(patGGf.id);
    await clickBtn(/Pedigriden kişiyle bağla/);
    await clickNode(matPGm.id);

    // Both patGGf and matPGm are founders, so both parent-child directions are
    // biologically valid; buttons[0] is patGGf -> matPGm (first -> second selected).
    const buttons = $$('button').filter(
      (b) => !b.disabled && /ebeveyni yap/.test(b.textContent || ''),
    );
    expect(buttons.length).toBe(2);
    await click(buttons[0]);

    expect(errors()).toEqual([]);
    expect(unionById('U_PARENTS').consanguineous).toBe(true);
    expect(unionById('U_PARENTS').crossGeneration).toBe(true);
  });
});
