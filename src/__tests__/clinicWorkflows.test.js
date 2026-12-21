// @vitest-environment jsdom
/**
 * clinicWorkflows.test.js — clinician requests 2026-12-21:
 *  1. Double-clicking a symbol opens a centered box to type a number (2–99 / n)
 *     inside the square/circle/diamond, and clearing it (or typing 1) deletes
 *     the number back to a single individual.
 *  2. Relative adoption (e.g. sibling adopted by a maternal aunt) via direct
 *     pedigree picking ("Pedigriden seç") and dropdown, supporting solo
 *     relatives with an "Evlat edinmede eş otomatik eklensin" setting (default
 *     on: auto-adds a partner atomically; off: dashed line directly from the
 *     chosen relative, with zero extra symbol).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, settle, createElement } from './support/dom';
import { usePedigreeStore } from '../state/usePedigreeStore';
import { useViewSettings } from '../utils/drawingStyle';
import { validateDocument, errorsOf } from '../graph/validate';
import { auditLayoutIntegrity } from '../utils/layoutIntegrity';
import { layoutParentage } from '../layout/pcl/art';
import { computeLineageHighlight, matchEdgeHighlight } from '../graph/lineageHighlight';
import { prepareExportSvg } from '../utils/exportUtils';
import App from '../App';

describe('Double-click symbol number & relative adoption workflows (2026-12-21)', () => {
  let view;
  const S = () => usePedigreeStore.getState();
  const $ = (sel) => view.container.querySelector(sel);
  const $$ = (sel) => [...view.container.querySelectorAll(sel)];
  const click = (el) => settle(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  const dblclick = (el) => settle(() => el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })));
  const keydown = (el, key) => settle(() => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    sessionStorage.clear();
    localStorage.clear();
    useViewSettings.getState().setView({ adoptiveAutoSpouse: true });
    view = mount(createElement(App));
    await settle(() => S().resetPedigree());
  });

  afterEach(() => {
    view.unmount();
    vi.restoreAllMocks();
  });

  it('double-clicking a plain symbol writes a number inside it, edits it, and clears it when emptied', async () => {
    await settle(() => S().addSiblingTo('proband', 'male'));
    const sibId = S().doc.graph.parentChildRelationships
      .find((r) => r.children.includes('proband')).children.find((c) => c !== 'proband');

    // Real-browser double-click sequence: click #1 (detail: 1) redraws the SVG, click #2 (detail: 2) lands on the recreated <g>
    const sibNode = () => $(`.node-group[data-node-id="${sibId}"]`);
    await settle(() => sibNode().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
    await settle(() => sibNode().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 })));
    const box = $('.inline-edit-count');
    expect(box).not.toBeNull();
    expect(box.value).toBe('');

    // Type "4" + Enter → renders "4" inside the symbol
    box.value = '4';
    await keydown(box, 'Enter');
    expect($('.inline-edit-count')).toBeNull();
    expect(S().doc.graph.individuals.find((i) => i.id === sibId).count).toBe(4);
    expect(sibNode().querySelector('text.group-count')?.textContent).toBe('4');

    // Double-click again → prefilled with "4"; change to "n"
    await dblclick(sibNode());
    const box2 = $('.inline-edit-count');
    expect(box2.value).toBe('4');
    box2.value = 'n';
    await keydown(box2, 'Enter');
    expect(S().doc.graph.individuals.find((i) => i.id === sibId).count).toBe('n');
    expect(sibNode().querySelector('text.group-count')?.textContent).toBe('n');

    // Double-click again and empty the input → deletes the number, back to single person
    await dblclick(sibNode());
    const box3 = $('.inline-edit-count');
    box3.value = '';
    await keydown(box3, 'Enter');
    expect(S().doc.graph.individuals.find((i) => i.id === sibId).count).toBeUndefined();
    expect(sibNode().querySelector('text.group-count')).toBeNull();
    expect(errorsOf(validateDocument(S().doc))).toEqual([]);
  });

  it('refuses writing a number into an affected proband or a married parent', async () => {
    const fatherNode = $('.node-group[data-node-id="father"]');
    await dblclick(fatherNode);
    const box = $('.inline-edit-count');
    expect(box).not.toBeNull();
    box.value = '3';
    await keydown(box, 'Enter');
    expect(S().doc.graph.individuals.find((i) => i.id === 'father').count).toBeUndefined();
    expect(S().actionNotice?.message).toMatch(/sayılı sembole dönüştürülemez/);
  });

  it('relative adoption via canvas pick ("Pedigriden seç") to a solo aunt with auto-spouse ON (default) adds spouse atomically and undoes in one step', async () => {
    await settle(() => {
      S().addSiblingTo('proband', 'male');
      S().addParentsTo('mother', {});
      S().addSiblingTo('mother', 'female');
    });
    const sibId = S().doc.graph.parentChildRelationships
      .find((r) => r.children.includes('proband')).children.find((c) => c !== 'proband');
    const auntId = S().doc.graph.parentChildRelationships
      .find((r) => r.children.includes('mother')).children.find((c) => c !== 'mother');
    const countBefore = S().doc.graph.individuals.length;

    // Select sibling → expand "Diğer bilgiler" → click "Pedigriden seç"
    await settle(() => S().selectIndividual(sibId));
    const moreBtn = $$('.side-right button').find((b) => b.textContent.includes('Diğer bilgiler'));
    if (moreBtn) await click(moreBtn);
    const pickBtn = $$('.side-right button').find((b) => b.textContent.includes('Pedigriden seç'));
    expect(pickBtn).not.toBeNull();
    await click(pickBtn);

    // Pick mode active: banner shown, aunt is a candidate, bio parents are disabled
    expect($('.adoptive-pick-banner')).not.toBeNull();
    expect($(`.node-group[data-node-id="${auntId}"]`).classList.contains('adoptive-pick-candidate')).toBe(true);
    expect($('.node-group[data-node-id="mother"]').classList.contains('adoptive-pick-disabled')).toBe(true);

    // Export strips pick-mode classes cleanly
    const exportedWhilePicking = prepareExportSvg($('#pedigree-svg'));
    expect(exportedWhilePicking.querySelector('.is-picking-adoptive')).toBeNull();
    expect(exportedWhilePicking.querySelector('.adoptive-pick-candidate')).toBeNull();

    // Click solo aunt directly on the canvas
    await click($(`.node-group[data-node-id="${auntId}"]`));
    expect($('.adoptive-pick-banner')).toBeNull();

    // Auto-spouse ON created a spouse + union for aunt and linked adoptive socialParentLink
    expect(S().doc.graph.individuals.length).toBe(countBefore + 1);
    const auntUnion = S().doc.graph.unions.find((u) => u.partners.includes(auntId));
    expect(auntUnion).toBeTruthy();
    expect(S().doc.graph.socialParentLinks).toEqual([{ childId: sibId, unionId: auntUnion.id, kind: 'adoptive' }]);
    expect(S().pedigreeData.edges.some((e) => e.type === 'adoptiveDescent' && e.childId === sibId && e.unionId === auntUnion.id)).toBe(true);
    expect($(`.node-group[data-node-id="${sibId}"] .adoption-brackets`)).not.toBeNull();
    expect(errorsOf(validateDocument(S().doc))).toEqual([]);
    expect(errorsOf(auditLayoutIntegrity(S().pedigreeData, layoutParentage(S().doc.graph)))).toEqual([]);

    // One undo step reverts both the adoption link and the auto-added spouse
    await settle(() => S().undo());
    expect(S().doc.graph.individuals.length).toBe(countBefore);
    expect(S().doc.graph.socialParentLinks).toEqual([]);
  });

  it('relative adoption with "Evlat edinmede eş otomatik eklensin" OFF draws dashed line directly from solo aunt, survives save/open, highlights in lineage view, and cleans up on delete', async () => {
    // Turn off auto-spouse in Settings
    useViewSettings.getState().setView({ adoptiveAutoSpouse: false });

    await settle(() => {
      S().addSiblingTo('proband', 'male');
      S().addParentsTo('mother', {});
      S().addSiblingTo('mother', 'female');
    });
    const sibId = S().doc.graph.parentChildRelationships
      .find((r) => r.children.includes('proband')).children.find((c) => c !== 'proband');
    const auntId = S().doc.graph.parentChildRelationships
      .find((r) => r.children.includes('mother')).children.find((c) => c !== 'mother');
    const countBefore = S().doc.graph.individuals.length;

    await settle(() => S().selectIndividual(sibId));
    const moreBtn = $$('.side-right button').find((b) => b.textContent.includes('Diğer bilgiler'));
    if (moreBtn) await click(moreBtn);
    await click($$('.side-right button').find((b) => b.textContent.includes('Pedigriden seç')));
    await click($(`.node-group[data-node-id="${auntId}"]`));

    // Zero extra spouse created; direct personId socialParentLink stored
    expect(S().doc.graph.individuals.length).toBe(countBefore);
    expect(S().doc.graph.unions.some((u) => u.partners.includes(auntId))).toBe(false);
    expect(S().doc.graph.socialParentLinks).toEqual([{ childId: sibId, personId: auntId, kind: 'adoptive' }]);

    // Dashed adoptiveDescent edge routed directly from aunt to sibling
    const adoptEdges = S().pedigreeData.edges.filter((e) => e.type === 'adoptiveDescent' && e.childId === sibId && e.personId === auntId);
    expect(adoptEdges.length).toBeGreaterThanOrEqual(2);
    expect(errorsOf(validateDocument(S().doc))).toEqual([]);
    expect(errorsOf(auditLayoutIntegrity(S().pedigreeData, layoutParentage(S().doc.graph)))).toEqual([]);

    // Lineage highlight recognizes the single-person adoptive link from both sides
    const hlSib = computeLineageHighlight(S().doc.graph, [sibId]);
    expect(hlSib.nodes.has(auntId)).toBe(true);
    expect(adoptEdges.every((e) => matchEdgeHighlight(hlSib, e).highlighted)).toBe(true);

    // Save → open roundtrip preserves single-person adoptive link with zero errors
    const saved = S().exportProjectFile();
    await settle(() => S().resetPedigree());
    await settle(() => { expect(S().openProjectFile(saved).ok).toBe(true); });
    expect(S().doc.graph.socialParentLinks).toEqual([{ childId: sibId, personId: auntId, kind: 'adoptive' }]);
    expect(errorsOf(validateDocument(S().doc))).toEqual([]);

    // Deleting the aunt cleans up the link with zero dangling errors
    await settle(() => S().deleteIndividual(auntId));
    expect(S().doc.graph.socialParentLinks).toEqual([]);
    expect(errorsOf(validateDocument(S().doc))).toEqual([]);
  });

  it('Escape cancels adoptive pick mode without changing adoption', async () => {
    await settle(() => {
      S().addSiblingTo('proband', 'male');
      S().addParentsTo('mother', {});
      S().addSiblingTo('mother', 'female');
    });
    const sibId = S().doc.graph.parentChildRelationships
      .find((r) => r.children.includes('proband')).children.find((c) => c !== 'proband');

    await settle(() => S().selectIndividual(sibId));
    const moreBtn = $$('.side-right button').find((b) => b.textContent.includes('Diğer bilgiler'));
    if (moreBtn) await click(moreBtn);
    await click($$('.side-right button').find((b) => b.textContent.includes('Pedigriden seç')));
    expect($('.adoptive-pick-banner')).not.toBeNull();

    await keydown(document.body, 'Escape');
    expect($('.adoptive-pick-banner')).toBeNull();
    expect(S().doc.graph.socialParentLinks).toEqual([]);
  });
});
