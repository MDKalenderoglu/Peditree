/**
 * conditionKey.js — the pedigree's findings key (legend) and how each finding
 * marks a symbol. NSGC 2022 (Bennett et al., Figure 2 and §4.5): the symbol
 * is divided among what the person has, each part in a fill pattern of its
 * own, defined in the legend (clinician decision 2026-11-16, replacing the
 * fixed quarter per finding of 2026-10-24: with a carrier's half and three or
 * more findings the quarters crowded into slivers no one could read).
 *
 * Model: graph.conditionKey = [{ id, label, fill, variant? }] — one entry per finding
 * that at least one person has (person.conditions[].label, matched without
 * case). The fill is the finding's sign, unique in the key: a new finding
 * gets the next free one, the clinician may choose another; it keeps it while
 * the pedigree is edited. An entry nobody has any more is dropped. An entry
 * from an older file keeps its fill; its quarter (region) is dropped, and of
 * two entries with one fill the later gets the next free one. finalize.js
 * keeps the key in step after every operation.
 */
import { tk } from '../i18n';

export const normLabel = (label) => String(label ?? '').trim().toLocaleLowerCase('tr');

// in the order a new finding is offered them; no plain grey (clinician 2026-11-17: a symbol filled grey
// reads as "affected" without a name — a finding from before in grey is given the next free pattern)
// (clinician 2026-11-18: eight were too few — four more, told apart at a symbol's size)
export const FILLS = ['solid', 'hatch', 'dots', 'grid', 'horiz', 'vert', 'back', 'checker', 'bands', 'zigzag', 'rings', 'plus'];
export const FILL_LABEL = {
  solid: tk('Siyah'), hatch: tk('Tarama'), dots: tk('Noktalı'),
  horiz: tk('Yatay çizgili'), vert: tk('Dikey çizgili'), back: tk('Ters tarama'), checker: tk('Damalı'),
  grid: tk('Kareli'), bands: tk('Kalın tarama'), zigzag: tk('Zikzak'),
  rings: tk('Halkalı'), plus: tk('Artılı'), brick: tk('Tuğla'), tri: tk('Üçgenli'),
};
/**
 * Two patterns no finding can be given, only drawn in: when black is kept for
 * a mark without a name (displayStyles) and all eight fills are in use, the
 * finding stored as black, and "affected" without a name beside a solid
 * carrier half, are drawn in these (clinician report 2026-11-17: with eight
 * findings the carrier's half fell back to hatching).
 */
export const SPARE_FILLS = ['brick', 'tri'];
/**
 * A carrier without a named finding (person.carrier): the left half in a
 * pattern of its own, never a finding's, explained in the key as
 * "Taşıyıcı" (NSGC 2022 §4.5: no carrier dot — a divided symbol, a fill
 * pattern defined in the legend; clinician decision 2026-11-02).
 */
export const CARRIER_FILL = 'cross';
/**
 * How the viewer wants that carrier drawn (Ayarlar → Çizim, a device
 * preference — the file never changes; clinician decisions 2026-11-04 and
 * 2026-11-16, 2026-11-17): 'half' the left half solid as most publications draw
 * a carrier — the default (clinician decision 2026-11-17: a carrier is drawn
 * solid, not patterned) —, 'split' the NSGC 2022 left half above, or 'dot' the
 * classic dot in the middle (NSGC 2008) — each explained in the key. A
 * carried finding with a name keeps its own pattern in all: a dot cannot say
 * which. With 'half' the carrier's half is always solid; what would meet it
 * changes instead (displayStyles).
 */
export const CARRIER_MARKS = [
  { id: 'half', label: tk('Yarısı siyah (klasik)') },
  { id: 'split', label: tk('Bölünmüş (NSGC 2022)') },
  { id: 'dot', label: tk('Ortada nokta') },
];

/**
 * How multiple affected findings on a non-proband person are shown (device
 * preference, Ayarlar → Çizim; clinician decision 2027-01-01):
 *   - 'primary_text': when the primary (solid black) finding is present with
 *     additional finding(s), keep the symbol solid black and write the extra
 *     finding(s) beneath the symbol; people without the primary finding still
 *     use their own distinct pattern.
 *   - 'patterns': split the symbol into fill regions for all findings.
 * The proband always stays solid black with its findings in the top-right key.
 */
export const FINDING_MODES = [
  { id: 'primary_text', label: tk('Ana bulgu siyah, altta yazı') },
  { id: 'patterns', label: tk('Desenlerle böl') },
];

const conditionsOf = (p) => (Array.isArray(p.conditions) ? p.conditions : []).filter((c) => c && typeof c.label === 'string' && c.label.trim());
// "affected" set by hand without a finding named: the whole symbol solid, or the right half beside a carrier's (the proband aside)
export const isUnnamedAffected = (p) => !!p.affected && !p.proband && !conditionsOf(p).some((c) => c.status === 'affected');

/**
 * How the drawing shows the key (the stored key never changes). Solid black is
 * kept for what reads as solid without a name where that is drawn: a plain
 * carrier's half with "Yarısı siyah (klasik)" (clinician 2026-11-16: the
 * carrier mark never changes; what would meet it changes instead), and a
 * person marked "affected" without a finding named. A finding whose fill is
 * solid is then shown in the next free fill, in the drawing and the key alike.
 * affectedFill: the fill of "affected" without a name drawn beside a carrier
 * whose half is already solid ("Etkilenmiş" in the key). With all eight
 * fills in use the spare patterns are drawn (SPARE_FILLS), so the carrier's
 * half stays solid whatever the key holds; halfFree stays for callers and is
 * always true.
 */
export function displayStyles(people = [], key = [], carrierMark = 'half') {
  const out = key.map((e) => ({ ...e }));
  const used = () => new Set(out.map((e) => e.fill));
  // in place of black, the boldest pattern first (checkered reads as dark; the two hatchings are kept apart)
  const free = () => ['checker', 'horiz', 'vert', 'dots', 'grid', 'hatch', 'back', 'bands', 'zigzag', 'plus', 'rings', ...SPARE_FILLS].find((f) => !used().has(f));
  // with the solid half, black means carrier wherever a carrier is drawn: a finding in black beside a
  // carrier's patterned half read as a solid carrier half (clinician report 2026-11-17)
  const anyCarrier = people.some((p) => p.carrier || conditionsOf(p).some((c) => c.status === 'carrier'));
  const solid = out.find((e) => e.fill === 'solid');
  // a proband drawn solid (affected, with or without findings named; fillFor): black is the proband's,
  // so a finding the proband does not have is never drawn solid beside them (clinician report
  // 2026-11-18). When the proband has the black (primary) finding alongside others, black stays with
  // that primary finding so relatives sharing it stay solid black too (clinician decision 2027-01-01).
  const probandOwnsBlack = people.some((p) => {
    if (!p.proband || fillFor(p, out, carrierMark).mode !== 'full') return false;
    const own = conditionsOf(p).filter((c) => c.status === 'affected').map((c) => normLabel(c.label));
    return !(solid && own.includes(normLabel(solid.label)));
  });
  const reserve = (carrierMark === 'half' && anyCarrier) || (out.length > 0 && people.some(isUnnamedAffected)) || probandOwnsBlack;
  if (reserve && solid) solid.fill = free();
  const affectedFill = free() || SPARE_FILLS[SPARE_FILLS.length - 1];
  return { key: out, halfFree: true, affectedFill };
}

const validStyle = (e) => FILLS.includes(e.fill);

// one fill per finding: when all are used no new finding can be drawn apart
// from the others; adding one is refused with this message (clinician
// decision 2026-10-25: an explicit warning, the clinician simplifies)
export const KEY_CAPACITY = FILLS.length;
export const KEY_FULL_MESSAGE = tk('12 bulgu sınırına ulaşıldı: her bulgu sembolde kendine ait bir desenle gösterildiğinden kullanılabilecek desen kalmadı. Yeni bir bulgu eklemek için benzer bulgular tek bir ad altında toplanabilir ya da gereksiz bir bulgu kaldırılabilir.');

export function keyFull(key = []) {
  return new Set(key.filter(validStyle).map((e) => e.fill)).size >= KEY_CAPACITY;
}

/**
 * The fill to offer a new finding given to `ids` (the panel, the bulk editor):
 * the next free one, skipping black when the drawing would not show it black
 * (displayStyles — the proband's black, a carrier's solid half), so what is
 * offered is what is drawn. Black still, when nothing else is free.
 */
export function suggestNewStyle(people = [], key = [], carrierMark = 'half', ids = []) {
  const first = suggestStyle(key);
  if (!first || first.fill !== 'solid') return first;
  const label = '\u0000new';
  const them = new Set(ids);
  const after = people.map((p) => (them.has(p.id) ? { ...p, conditions: [...conditionsOf(p), { label, status: 'affected' }] } : p));
  const shown = displayStyles(after, [...key, { id: 'new', label, fill: 'solid' }], carrierMark).key.find((e) => e.id === 'new');
  if (shown.fill === 'solid') return first;
  return suggestStyle([...key, { label, fill: 'solid' }]) || first;
}

/** The next free fill, in the order of FILLS; null when all are used. */
export function suggestStyle(key = []) {
  const taken = new Set(key.filter(validStyle).map((e) => e.fill));
  const fill = FILLS.find((f) => !taken.has(f));
  return fill ? { fill } : null;
}

export function styleTaken(key, { fill }, exceptLabel) {
  return (key || []).some((e) => e.fill === fill && normLabel(e.label) !== normLabel(exceptLabel));
}

// only for a file from elsewhere with more findings than fills (the editor
// refuses one more): it is still drawn, sharing the first fill
const FALLBACK_STYLE = { fill: 'solid' };

/** Bring graph.conditionKey in step with the people's findings (in place). */
export function deriveConditionKey(graph) {
  const used = new Map(); // norm → first label seen
  for (const p of graph.individuals) {
    for (const c of conditionsOf(p)) if (!used.has(normLabel(c.label))) used.set(normLabel(c.label), c.label.trim());
  }
  const key = [];
  for (const e of graph.conditionKey || []) {
    if (!used.has(normLabel(e.label))) continue;
    // an entry with no fill, or one another entry already has, gets the next free fill; a quarter from before is dropped
    const fill = validStyle(e) && !styleTaken(key, e) ? e.fill : (suggestStyle(key) || FALLBACK_STYLE).fill;
    // the finding's shared variant (findings.setFindingVariant) stays with it
    const variant = typeof e.variant === 'string' && e.variant.trim() ? e.variant.trim() : null;
    key.push({ id: e.id, label: e.label, fill, ...(variant ? { variant } : {}) });
  }
  const have = new Set(key.map((e) => normLabel(e.label)));
  let n = Math.max(0, ...key.map((e) => Number(String(e.id).replace(/^k/, '')) || 0));
  for (const [norm, label] of used) {
    if (have.has(norm)) continue;
    key.push({ id: `k${++n}`, label, ...(suggestStyle(key) || FALLBACK_STYLE) });
    have.add(norm);
  }
  graph.conditionKey = key;
  return graph;
}

/** The key entry for a label, or undefined. */
export function keyEntry(key, label) {
  const n = normLabel(label);
  return (key || []).find((e) => normLabel(e.label) === n);
}

/** Index of the key entry for a label, or -1. */
export function keyIndex(key, label) {
  const n = normLabel(label);
  return (key || []).findIndex((e) => normLabel(e.label) === n);
}

/**
 * How a person's symbol is marked:
 *   { mode: 'none' }   — empty
 *   { mode: 'full' }   — solid: affected with no finding named; the proband
 *                        with findings (written beside the symbol in the key,
 *                        clinician decision 2026-10-25)
 *   { mode: 'regions', parts: [{ fill, a0, a1, carrier, label?, plain?, unnamed? }] }
 *                        angles in degrees, 0 = east, clockwise; a part of
 *                        360 degrees is the whole symbol
 * NSGC 2022: the symbol is divided among what the person has, in equal parts,
 * each in its own fill, in the order of the key, starting at the top and going
 * clockwise; one finding fills the whole symbol. A carrier is drawn on the
 * LEFT half (the carried finding's fill, several sharing the half from the
 * top; without a name CARRIER_FILL, or solid with 'half') and the findings
 * share the RIGHT half; "affected" without a name fills the right half
 * (solid, or styles.affectedFill when the carrier's half is solid). With
 * carrierMark 'dot' a plain carrier is drawn as the rest of the symbol plus
 * { dot: true } — a dot in the middle (CARRIER_MARKS).
 */
export function fillFor(person, key = [], carrierMark = 'half', styles = {}, findingMode = 'primary_text') {
  if (carrierMark === 'dot' && person.carrier) {
    // the dot: the rest of the symbol as for a non-carrier; a carried finding with a name keeps its half
    const f = regionsFor(person, key, false, styles, carrierMark, findingMode);
    return f.parts?.some((p) => p.carrier) ? f : { ...f, dot: true };
  }
  return regionsFor(person, key, !!person.carrier, styles, carrierMark, findingMode);
}

/**
 * Extra affected finding labels to write beneath a non-proband person's symbol
 * in 'primary_text' mode: when the person has the solid (primary) finding plus
 * additional affected finding(s), returns the additional labels in key order.
 */
export function extraFindingLabels(person, shownKey = [], findingMode = 'primary_text') {
  if (!person || person.proband || findingMode !== 'primary_text') return [];
  const marks = [];
  for (const c of conditionsOf(person)) {
    if (c.status !== 'affected') continue;
    const e = keyEntry(shownKey, c.label);
    if (!e || !(validStyle(e) || SPARE_FILLS.includes(e.fill)) || marks.some((m) => m.label === e.label)) continue;
    marks.push({ label: e.label, fill: e.fill, at: keyIndex(shownKey, e.label) });
  }
  if (marks.length <= 1 || !marks.some((m) => m.fill === 'solid')) return [];
  marks.sort((a, b) => a.at - b.at);
  return marks.filter((m) => m.fill !== 'solid').map((m) => m.label);
}

function regionsFor(person, key, plainCarrierHalf, styles, carrierMark, findingMode = 'primary_text') {
  const marks = [];
  for (const c of conditionsOf(person)) {
    if (c.status !== 'affected' && c.status !== 'carrier') continue;
    const e = keyEntry(key, c.label);
    // a spare pattern is one the drawing put in place of black (displayStyles): drawn like any other
    if (!e || !(validStyle(e) || SPARE_FILLS.includes(e.fill)) || marks.some((m) => m.label === e.label)) continue;
    marks.push({ label: e.label, fill: e.fill, carrier: c.status === 'carrier', at: keyIndex(key, e.label) });
  }
  const byKey = (a, b) => a.at - b.at;
  const affected = marks.filter((m) => !m.carrier).sort(byKey);
  const carried = marks.filter((m) => m.carrier).sort(byKey);
  if (person.proband && affected.length) return { mode: 'full' };
  const primary = findingMode === 'primary_text' ? affected.find((m) => m.fill === 'solid') : null;
  const drawnAffected = primary && affected.length > 1 ? [primary] : affected;
  const share = (list, from, span) => list.map((m, k) => ({
    label: m.label, fill: m.fill, carrier: m.carrier,
    a0: from + (k * span) / list.length, a1: from + ((k + 1) * span) / list.length,
  }));
  if (!carried.length && !plainCarrierHalf) {
    if (drawnAffected.length) return { mode: 'regions', parts: share(drawnAffected, 270, 360) };
    return { mode: person.affected ? 'full' : 'none' };
  }
  // the left half: what the person carries, from the top down
  const plainSolid = carrierMark === 'half' && styles.halfFree !== false;
  const left = carried.length
    ? share(carried, 270, -180).map((p) => ({ ...p, a0: p.a1, a1: p.a0 }))
    : [{ fill: plainSolid ? 'solid' : CARRIER_FILL, carrier: true, plain: plainSolid || undefined, a0: 90, a1: 270 }];
  const parts = [...left];
  if (drawnAffected.length) parts.push(...share(drawnAffected, 270, 180));
  else if (person.affected) {
    const leftSolid = left.some((p) => p.fill === 'solid');
    parts.push({ fill: leftSolid ? (styles.affectedFill || 'bands') : 'solid', carrier: false, unnamed: true, a0: 270, a1: 450 });
  }
  return { mode: 'regions', parts };
}
