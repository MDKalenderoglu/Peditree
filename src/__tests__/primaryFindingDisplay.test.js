// @vitest-environment jsdom
/**
 * primaryFindingDisplay.test.js — clinician decision 2027-01-01:
 *  - Proband always stays solid black with NO extra finding label underneath
 *    (all proband findings appear in the top-right legend header).
 *  - Primary (solid black) finding stays solid black when the proband has it
 *    alongside extra findings (e.g. Boy kısalığı + Miyop).
 *  - Ayarlar → Çizim → Çoklu bulgu gösterimi:
 *      * 'primary_text' (default — "Ana bulgu siyah, altta yazı"): relatives
 *        with the primary finding + extra finding(s) (e.g. uncle with
 *        Boy kısalığı + Sağırlık) stay solid black with "Sağırlık" written
 *        under their symbol; relatives with ONLY an extra finding (e.g. aunt
 *        with Sağırlık) are drawn in that finding's distinct pattern.
 *      * 'patterns' ("Desenlerle böl"): non-proband people with multiple
 *        findings split inside the symbol with no extra finding label below.
 *  - Legend omits unused affected pattern swatches when a finding only appears
 *    as text under a symbol (and shows it as soon as someone renders its fill).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, settle, createElement } from './support/dom';
import { usePedigreeStore } from '../state/usePedigreeStore';
import { useViewSettings, exportSpec } from '../utils/drawingStyle';
import { displayStyles, fillFor, extraFindingLabels } from '../graph/conditionKey';
import { textBox, TEXT, setFindingMode, setCarrierMark } from '../utils/symbolText';
import { prepareExportSvg } from '../utils/exportUtils';
import App from '../App';

describe('Multiple findings display modes (clinician 2027-01-01)', () => {
  let view;
  const S = () => usePedigreeStore.getState();
  const $ = (sel) => view.container.querySelector(sel);
  const $$ = (sel) => [...view.container.querySelectorAll(sel)];
  const click = (el) => settle(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  const nodeG = (id) => $(`[data-node-id="${id}"]`);
  const extraTexts = (id) => [...(nodeG(id)?.querySelectorAll('.extra-finding-label') || [])].map((el) => el.textContent);
  const legendText = () => $('.condition-legend')?.textContent || '';

  function buildClinicCase({ withAunt = true } = {}) {
    S().resetPedigree();
    S().addSiblingTo('proband', 'female');
    const sisterId = S().lastCreated.childId;
    S().updateRelativeCount('paternalRelatives', 'uncles', 1);
    const uncleId = 'pat_uncle_0';
    let auntId = null;
    if (withAunt) {
      S().updateRelativeCount('maternalRelatives', 'aunts', 1);
      auntId = 'mat_aunt_0';
    }
    // Proband: Boy kısalığı (solid) + Miyop (pattern)
    S().addFinding('proband', 'Boy kısalığı');
    S().addFinding('proband', 'Miyop');
    // Sister: Boy kısalığı only
    S().setFindingStatus(sisterId, 'Boy kısalığı', 'affected');
    // Uncle: Boy kısalığı + Sağırlık
    S().setFindingStatus(uncleId, 'Boy kısalığı', 'affected');
    S().addFinding(uncleId, 'Sağırlık');
    // Aunt: Sağırlık only (no primary finding)
    if (auntId) S().setFindingStatus(auntId, 'Sağırlık', 'affected');
    return { sisterId, uncleId, auntId };
  }

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    sessionStorage.clear();
    localStorage.clear();
    useViewSettings.getState().setView({ findingMode: 'primary_text', carrierMark: 'half' });
    view = mount(createElement(App));
    await settle(() => S().resetPedigree());
  });

  afterEach(() => {
    view.unmount();
    useViewSettings.getState().setView({ findingMode: 'primary_text', carrierMark: 'half' });
    setFindingMode('primary_text');
    setCarrierMark('half');
    vi.restoreAllMocks();
  });

  it('primary_text (default): proband stays solid with no label below, primary stays solid for sister & uncle, extra written under uncle, aunt keeps distinct pattern', async () => {
    let ids;
    await settle(() => { ids = buildClinicCase({ withAunt: true }); });
    const { sisterId, uncleId, auntId } = ids;
    const g = S().doc.graph;
    const st = displayStyles(g.individuals, g.conditionKey, 'half');
    const byId = (id) => g.individuals.find((i) => i.id === id);

    // Primary finding ("Boy kısalığı") stayed solid black despite proband having Miyop too
    expect(st.key.find((e) => e.label === 'Boy kısalığı').fill).toBe('solid');
    expect(st.key.find((e) => e.label === 'Miyop').fill).not.toBe('solid');
    expect(st.key.find((e) => e.label === 'Sağırlık').fill).not.toBe('solid');

    // Proband: solid full fill, NO extra-finding label below, legend header shows both findings
    expect(fillFor(byId('proband'), st.key, 'half', st, 'primary_text')).toEqual({ mode: 'full' });
    expect(extraTexts('proband')).toEqual([]);
    expect(extraFindingLabels(byId('proband'), st.key, 'primary_text')).toEqual([]);
    expect(legendText()).toContain('Boy kısalığı');
    expect(legendText()).toContain('Miyop');

    // Sister (primary only): solid full region, NO extra label
    const sisterFill = fillFor(byId(sisterId), st.key, 'half', st, 'primary_text');
    expect(sisterFill.parts.map((p) => p.fill)).toEqual(['solid']);
    expect(extraTexts(sisterId)).toEqual([]);

    // Uncle (primary + Sağırlık): solid full region, "Sağırlık" written below symbol
    const uncleFill = fillFor(byId(uncleId), st.key, 'half', st, 'primary_text');
    expect(uncleFill.parts.map((p) => p.fill)).toEqual(['solid']);
    expect(extraTexts(uncleId)).toEqual(['Sağırlık']);

    // Aunt (Sağırlık only, NO primary): distinct pattern (NOT empty, NOT solid), NO extra label below
    const auntFill = fillFor(byId(auntId), st.key, 'half', st, 'primary_text');
    expect(auntFill.mode).toBe('regions');
    expect(auntFill.parts).toHaveLength(1);
    expect(auntFill.parts[0].fill).not.toBe('solid');
    expect(extraTexts(auntId)).toEqual([]);
    expect(nodeG(auntId).querySelector('.condition-regions')).toBeTruthy();

    // Legend shows "Boy kısalığı" (solid) and "Sağırlık" (used as pattern by aunt)
    expect(legendText()).toContain('Sağırlık');

    // Layout textBox allocates room for uncle's extra finding text, 0 layout/graph errors
    const bare = textBox(byId(uncleId), { extraFindings: [] });
    const withExtra = textBox(byId(uncleId), { extraFindings: ['Sağırlık'] });
    expect(withExtra.depth).toBeGreaterThan(bare.depth);
    expect(bare.depth).toBe(TEXT.HALF);
    expect(S().integrityIssues.filter((i) => i.severity === 'error')).toEqual([]);

    // Export keeps the extra-finding label (data-node-id is stripped on export) and respects findingMode
    const svgClone = prepareExportSvg($('#pedigree-svg'), { spec: exportSpec(useViewSettings.getState().view) });
    expect([...svgClone.querySelectorAll('.extra-finding-label')].map((el) => el.textContent)).toEqual(['Sağırlık']);
  });

  it('omits unused pattern swatch from legend when a secondary finding only appears as text under a symbol', async () => {
    await settle(() => { buildClinicCase({ withAunt: false }); });
    // Legend rows (excluding proband header): only "Boy kısalığı" is drawn as a swatch;
    // "Sağırlık" appears only as text beneath the uncle, so no unused swatch row is added.
    const rowTexts = [...view.container.querySelectorAll('.condition-legend > text')]
      .filter((el) => !el.classList.contains('patient-header'))
      .map((el) => el.textContent);
    expect(rowTexts.some((t) => t === 'Boy kısalığı')).toBe(true);
    expect(rowTexts.some((t) => t === 'Sağırlık')).toBe(false);
    expect(extraTexts('pat_uncle_0')).toEqual(['Sağırlık']);
  });

  it('switching Ayarlar → Çizim → Çoklu bulgu gösterimi to "Desenlerle böl" splits uncle into 2 regions and removes extra text below', async () => {
    let ids;
    await settle(() => { ids = buildClinicCase({ withAunt: true }); });
    const { uncleId } = ids;
    expect(extraTexts(uncleId)).toEqual(['Sağırlık']);

    // Open Settings → Çizim → click "Desenlerle böl"
    const settingsBtn = $$('button').find((b) => (b.textContent || '').trim() === 'Ayarlar' || b.getAttribute('aria-label') === 'Ayarlar');
    expect(settingsBtn).toBeTruthy();
    await click(settingsBtn);
    const drawTab = [...document.querySelectorAll('.settings-dialog button')].find((b) => (b.textContent || '').trim() === 'Çizim');
    expect(drawTab).toBeTruthy();
    await click(drawTab);
    const patternsBtn = [...document.querySelectorAll('.settings-dialog button')].find((b) => (b.textContent || '').trim() === 'Desenlerle böl');
    expect(patternsBtn).toBeTruthy();
    await click(patternsBtn);

    expect(useViewSettings.getState().view.findingMode).toBe('patterns');
    // Proband still solid black with no label below
    expect(extraTexts('proband')).toEqual([]);
    expect(nodeG('proband').querySelector('.condition-regions')).toBeNull();
    // Uncle now splits into 2 regions (solid + pattern) with NO extra-finding label below
    expect(extraTexts(uncleId)).toEqual([]);
    expect(nodeG(uncleId).querySelectorAll('.condition-region')).toHaveLength(2);
    // Legend includes both "Boy kısalığı" and "Sağırlık"
    expect(legendText()).toContain('Boy kısalığı');
    expect(legendText()).toContain('Sağırlık');
  });
});

describe('Age at diagnosis (tanı yaşı) reminder & auto-focus (clinician 2027-01-01)', () => {
  let view;
  const S = () => usePedigreeStore.getState();
  const $ = (sel) => view.container.querySelector(sel);
  const $$ = (sel) => [...view.container.querySelectorAll(sel)];
  const click = (el) => settle(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  const type = (el, val) => settle(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const enter = (el) => settle(() => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  const openBulgu = async (nodeId) => {
    await settle(() => S().selectIndividual(nodeId));
    const bulguBtn = $$('.radial-menu button, .radial-ring button').find((b) => (b.textContent || '').trim() === 'Bulgu');
    expect(bulguBtn, 'Bulgu ring button').toBeTruthy();
    await click(bulguBtn);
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

  it('auto-focuses "Tanı yaşı" when adding a new finding, marks it empty until filled, and clears the empty class once saved', async () => {
    await openBulgu('proband');
    const newInput = $('input[aria-label="Yeni bulgunun adı"]');
    expect(newInput).toBeTruthy();
    await type(newInput, 'Miyop');
    await enter(newInput);

    const onsetInput = $('input[aria-label="Tanı yaşı"]');
    expect(onsetInput).toBeTruthy();
    expect(document.activeElement).toBe(onsetInput);
    expect(onsetInput.closest('.finding-onset')?.classList.contains('finding-onset-empty')).toBe(true);

    // Fill age "4" and press Enter → saved on person and empty highlight clears
    await type(onsetInput, '4');
    await enter(onsetInput);
    expect(onsetInput.closest('.finding-onset')?.classList.contains('finding-onset-empty')).toBe(false);
    const saved = S().doc.graph.individuals.find((i) => i.id === 'proband').conditions.find((c) => c.label === 'Miyop');
    expect(saved.onsetAge).toBe('4');
  });

  it('auto-focuses "Tanı yaşı" on clicking "Var" for an existing finding, and does NOT auto-focus or highlight empty on "Taşıyıcı"', async () => {
    await settle(() => S().addFinding('proband', 'FMF'));

    // Father: click "Var" on FMF → onset auto-focused and highlighted empty
    await openBulgu('father');
    const varBtn = $$('.finding-state button').find((b) => (b.textContent || '').trim() === 'Var');
    expect(varBtn).toBeTruthy();
    await click(varBtn);
    const fatherOnset = $('input[aria-label="Tanı yaşı"]');
    expect(fatherOnset).toBeTruthy();
    expect(document.activeElement).toBe(fatherOnset);
    expect(fatherOnset.closest('.finding-onset')?.classList.contains('finding-onset-empty')).toBe(true);

    // Mother: clear selection first so the ring opens fresh on mother, then click "Taşıyıcı"
    await settle(() => S().clearSelection());
    await openBulgu('mother');
    const carrierBtn = $$('.finding-state button').find((b) => (b.textContent || '').trim() === 'Taşıyıcı');
    expect(carrierBtn).toBeTruthy();
    await click(carrierBtn);
    expect(document.activeElement?.getAttribute('aria-label')).not.toBe('Tanı yaşı');
    expect($('.finding-onset-empty')).toBeNull();
  });
});
