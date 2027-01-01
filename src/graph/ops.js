/**
 * ops.js — graph operations on a schema v2 document (pure, atomic).
 *
 * Every operation returns `{ ok: true, doc, created }` with a NEW document,
 * or `{ ok: false, doc, reason }` with the ORIGINAL document untouched and a
 * Turkish reason for the clinician. Operations are atomic: a multi-step
 * change (e.g. "uncle + spouse + two children") is validated once at the
 * end and either applied completely or not at all.
 *
 * Commit pipeline: clone → mutate draft → finalize (birth order,
 * generations, consanguinity — finalize.js) → validate (validate.js);
 * a change that introduces any NEW error is refused.
 *
 * Semantics follow the v1 store actions they replace (usePedigreeStore.js)
 * so behaviour does not change for the clinician; what changes is that the
 * result is stored as graph, not replayed from instructions.
 */
import { cloneGraph, indexGraph, ancestorsOf, displayParentage, makePerson, SOCIAL_LINK_KINDS, PREGNANCY_FIELDS, PREGNANCY_KINDS, PREGNANCY_LABEL, isPregnancy, pregnancyKind, GENETIC_TESTED, SEX_AT_BIRTH, CARRIER_BASES, isGroup, validGroupCount, GROUP_FORBIDDEN, GROUP_MAX, REPRO_ROLES, EGG_SOURCE, CARRIER_ROLES, REPRO_LABEL, ART_DONOR_RELATION, hasClinicalData, sameReproductiveSex } from './model';
import { formatNewGeneticLines } from '../utils/hgvs';
import { allocateEditNumber, retire } from './ids';
import { finalizeGraph, ageOrder } from './finalize';
import { reconcileGenerations } from './reconcileGenerations';
import { normLabel } from './conditionKey';
import { validateDocument, errorsOf } from './validate';
import {
  computeDeletionPlanFor, computeUnionCreationPlan, computeSiblingCreationPlan,
  computeParentChildLinkPlan, computeMergePeoplePlan,
  computeAddParentsPlan, computeAddSiblingPlan,
} from './plans';
import { reconcileOrder, moveChildInOrder } from '../utils/childOrdering';
import { normalizeAge, ageFromBirthDate, AGE_EXAMPLE, parseTypedDate } from '../utils/age';
import { t, tk } from '../i18n';

const issueKey = (i) => `${i.code}|${[...(i.ids || [])].sort().join(',')}`;

/** Thrown inside a mutation to refuse the whole operation. */
export class Blocked extends Error {}
export const block = (reason) => { throw new Blocked(reason); };

/**
 * Run `mutate(draft)` on a copy of `doc`. `mutate` may return extra result
 * fields (e.g. `{ created: { spouseId } }`) or call `block(reason)`.
 */
export function commit(doc, mutate) {
  const before = new Set(errorsOf(validateDocument(doc)).map(issueKey));
  const draft = {
    ...doc,
    graph: cloneGraph(doc.graph),
    ids: { counters: { ...(doc.ids?.counters || {}) }, retired: [...(doc.ids?.retired || [])] },
  };
  let extra;
  try {
    extra = mutate(draft) || {};
  } catch (e) {
    if (e instanceof Blocked) return { ok: false, doc, reason: e.message };
    throw e;
  }
  followAges(doc.graph, draft.graph);
  finalizeGraph(draft.graph, { anchorId: draft.wizardAnchorId });
  // An operation that changed nothing returns the ORIGINAL document, so
  // callers see a no-op (no undo step, no autosave, same object identity).
  const sameAs = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  if (sameAs(draft.graph, cloneGraph(doc.graph)) && sameAs(draft.ids, { counters: { ...(doc.ids?.counters || {}) }, retired: [...(doc.ids?.retired || [])] })
      && sameAs(draft.wizardMeta ?? null, doc.wizardMeta ?? null) && draft.wizardAnchorId === doc.wizardAnchorId) {
    return { ok: true, doc, created: {}, ...extra };
  }
  const introduced = errorsOf(validateDocument(draft)).filter((i) => !before.has(issueKey(i)));
  if (introduced.length) {
    return { ok: false, doc, reason: t('İşlem, pedigriyi tutarsız hâle getireceği için uygulanmadı: {v0}', { v0: introduced[0].message }), issues: introduced };
  }
  return { ok: true, doc: draft, created: {}, ...extra };
}

/**
 * Entering or changing someone's age puts their sibship in age order
 * (clinician request 2026-10-25), also a group that kept the order it was
 * drawn in ('insertion'). In a hand-set order ("Doğum sırası") the latest
 * action wins: the siblings with a known age are sorted among the places
 * they hold, the others stay where the clinician put them.
 */
function followAges(prev, graph) {
  const before = new Map(prev.individuals.map((i) => [i.id, String(i.age ?? '').trim()]));
  const byId = new Map(graph.individuals.map((i) => [i.id, i]));
  for (const p of graph.individuals) {
    if (!before.has(p.id) || before.get(p.id) === String(p.age ?? '').trim()) continue;
    const rel = graph.parentChildRelationships.find((r) => r.children.includes(p.id));
    if (!rel) continue;
    if (rel.birthOrderExplicit) rel.children = ageOrder(rel.children.map((id) => byId.get(id)).filter(Boolean));
    else rel.orderPolicy = 'byAge';
  }
}

// ── draft primitives (used inside commit; never on a stored document) ──

function assertFreshId(draft, id) {
  const taken = draft.graph.individuals.some((i) => i.id === id) || draft.graph.unions.some((u) => u.id === id);
  if (taken || draft.ids.retired.includes(id)) block(t('Bu kimlik zaten kullanılıyor: {id}', { id }));
}

export function draftAddPerson(draft, props) {
  assertFreshId(draft, props.id);
  const person = makePerson(props);
  draft.graph.individuals.push(person);
  return person;
}

export function draftAddUnion(draft, id, a, b, fields = {}) {
  assertFreshId(draft, id);
  const union = {
    id, partners: [a, b],
    consanguineous: false, consanguinityDegree: null, consanguinityStatus: 'none',
    status: 'together', relationshipBackground: 'not_asked',
    ...fields,
  };
  draft.graph.unions.push(union);
  return union;
}

/** Attach `childId` to union `unionId` (biological). Appends to the group. */
export function draftAddChild(draft, unionId, childId, { orderPolicy = 'byAge' } = {}) {
  const idx = indexGraph(draft.graph);
  const existing = idx.bioParentUnion.get(childId);
  if (existing && existing !== unionId) block(t('Bu kişinin annesi ve babası çizimde zaten yer alıyor; bir kişinin yalnızca bir biyolojik anne ve babası olabilir.'));
  if (existing === unionId) return;
  let rel = idx.pcrByUnion.get(unionId);
  if (!rel) {
    rel = { unionId, children: [], orderPolicy };
    draft.graph.parentChildRelationships.push(rel);
  }
  rel.children.push(childId);
}

/**
 * Remove a person. Same clinical rule as v1 (graphDeletion.js, Faz 2a DM-4):
 * children are never removed; a union that still has children and another
 * partner keeps existing with an explicit "unspecified parent" placeholder
 * in the removed partner's slot (its consanguinity claim is dropped); other
 * unions of the person are removed. Removed ids are retired.
 * A child linked to the couple socially (adopted, fostered …) counts as
 * their child, so the link to the remaining parent stays (audit 2026-10-25:
 * it used to be lost) — unless the remaining parent is the child's own
 * biological parent (a step-parent or a stepfamily adoption: that bond was
 * with the removed person).
 */
export function draftRemovePerson(draft, id) {
  const g = draft.graph;
  const idx = indexGraph(g);
  const person = idx.byId.get(id);
  if (!person) block(t('Kişi çizimde bulunamadı.'));
  const removedIds = [id];
  const removedUnions = new Set();

  const orphanPlaceholders = [];
  for (const uid of idx.unionsOf.get(id) || []) {
    const u = idx.unionById.get(uid);
    const other = u.partners.find((p) => p !== id);
    const bioParentOf = (child) => (idx.unionById.get(idx.bioParentUnion.get(child))?.partners || []).includes(other);
    const kids = [...idx.childrenOf(uid), ...(g.socialParentLinks || [])
      .filter((l) => l.unionId === uid && !bioParentOf(l.childId))
      .map((l) => l.childId)];
    // with no real partner left (the other slot is already an "unspecified"
    // placeholder) the union goes, as in v1 when both partners were deleted
    const otherIsPlaceholder = !!idx.byId.get(other)?.placeholder;
    if (!other || kids.length === 0 || otherIsPlaceholder) {
      removedUnions.add(uid);
      if (otherIsPlaceholder && (idx.unionsOf.get(other) || []).length === 1) orphanPlaceholders.push(other);
      continue;
    }
    const placeholderId = `${uid}__unspecified`;
    if (!idx.byId.has(placeholderId)) {
      g.individuals.push(makePerson({
        id: placeholderId, sex: 'unknown', generation: person.generation,
        relation: 'unspecified_parent', label: 'Belirtilmemiş ebeveyn', placeholder: true,
      }));
    }
    u.partners = u.partners.map((p) => (p === id ? placeholderId : p));
    Object.assign(u, { consanguineous: false, consanguinityStatus: 'none', consanguinityDegree: null, relationshipBackground: 'not_asked' });
  }

  removedIds.push(...orphanPlaceholders);
  g.individuals = g.individuals.filter((i) => !removedIds.includes(i.id));
  g.unions = g.unions.filter((u) => !removedUnions.has(u.id));
  g.parentChildRelationships = g.parentChildRelationships
    .filter((r) => !removedUnions.has(r.unionId))
    .map((r) => ({ ...r, children: r.children.filter((c) => !removedIds.includes(c)) }))
    .filter((r) => r.children.length > 0);
  g.socialParentLinks = (g.socialParentLinks || []).filter((l) => !removedIds.includes(l.childId) && !removedIds.includes(l.personId) && !removedUnions.has(l.unionId));
  g.reproductiveLinks = (g.reproductiveLinks || []).filter((l) => !removedIds.includes(l.childId) && !removedIds.includes(l.personId));
  draft.ids = retire(draft.ids, [...removedIds, ...removedUnions]);
  return { removedIds, removedUnionIds: [...removedUnions] };
}

function graphView(draftOrDoc) {
  return draftOrDoc.graph;
}

function editNumber(draft) {
  const { n, ids } = allocateEditNumber(draft.ids, draft.graph);
  draft.ids = ids;
  return n;
}

function partnerSexConflict(graph, personId, newSex, allowSameSex = false) {
  const byId = new Map(graph.individuals.map((i) => [i.id, i]));
  for (const u of graph.unions) {
    if (!u.partners.includes(personId)) continue;
    const partner = byId.get(u.partners.find((p) => p !== personId));
    if (!partner || partner.placeholder) continue;
    if (newSex === 'unknown') return t('Bu kişinin bir eşi bulunduğundan cinsiyeti “bilinmiyor” olarak değiştirilemez.');
    if (partner.sex === newSex && !allowSameSex) return t('Bu değişiklik mevcut bir çifti aynı cinsiyetten iki eşe dönüştüreceği için uygulanmadı.');
  }
  return null;
}

// a pregnancy outcome is never a partner or a parent (Codex audit 2026-11-01;
// validate.js PREGNANCY_PARTNER only warns, for older files)
const PREGNANCY_NO_PARTNER = tk('Bir gebelik sonucunun (düşük, ölü doğum, süren gebelik, sonlandırma, dış gebelik) eşi ya da çocuğu bulunamaz.');

// a donor or carrier added for assisted reproduction has no family of their own (clinician decision 2026-11-01)
const DONOR_NO_FAMILY = tk('Donörün ya da taşıyıcının ailesi çizilmez; aile öyküsü not ve bulgu olarak girilebilir.');

const PROTECTED_FIELDS = new Set(['id', 'generation', 'proband', 'consultand', 'adoptedOut', 'placeholder', 'birthDate']);

// ── operations ──

/** Edit a person's fields (clinical data, label, age, sex …). */
const BLANKABLE_TEXT = new Set(['notes', 'causeOfDeath', 'condition', 'displayLabel']);

/** opts.allowSameSex: Ayarlar allows same-sex partners (a sex change may make a couple same-sex). */
export function updatePerson(doc, id, fields, opts = {}) {
  return commit(doc, (d) => {
    const p = d.graph.individuals.find((i) => i.id === id);
    if (!p) block(t('Kişi çizimde bulunamadı.'));
    if (isGroup(p) && Object.entries(fields).some(([k, v]) => (GROUP_FORBIDDEN.includes(k) || k === 'conditions') && v && !(Array.isArray(v) && !v.length))) block(GROUP_ONE_BY_ONE);
    if (PREGNANCY_FIELDS.some((f) => fields[f] === true) && (indexGraph(d.graph).unionsOf.get(id) || []).length) block(PREGNANCY_NO_PARTNER);
    if (Object.prototype.hasOwnProperty.call(fields, 'sex')) {
      const conflict = partnerSexConflict(d.graph, id, fields.sex, opts.allowSameSex);
      if (conflict) block(conflict);
    }
    if (Object.prototype.hasOwnProperty.call(fields, 'age') && p.birthDate && fields.age !== p.age) {
      block(t('Bu kişinin yaşı doğum tarihinden hesaplanmaktadır; değiştirmek için üst çubuktaki doğum tarihini düzeltin ya da silin.'));
    }
    for (const [k, v] of Object.entries(fields)) {
      if (PROTECTED_FIELDS.has(k)) continue;
      if (k === 'geneticTest') {
        if (v && v !== GENETIC_TESTED) block(t('Genetik test “+” (yapıldı) ya da “−” (yapılmadı) olarak işaretlenmelidir.'));
        // "−": no test, so nothing written for it stays
        if (v) p.geneticTest = v; else { delete p.geneticTest; delete p.geneticNote; }
        continue;
      }
      if (k === 'geneticNote') {
        // a line the clinician writes as the nomenclature writes it ("fbn1" → "FBN1"; utils/hgvs.js,
        // clinician request 2026-11-17); lines already there stay as they are
        p.geneticNote = typeof v === 'string' ? formatNewGeneticLines(v, p.geneticNote) : v;
        continue;
      }
      if (k === 'carrierBasis') {
        // what the carrier status rests on (model.js CARRIER_BASES; clinician decision 2026-11-17)
        if (v && !CARRIER_BASES.includes(v)) block(t('Taşıyıcılığın dayanağı genetik test ya da beyana dayalı olarak seçilmelidir.'));
        if (v && !(fields.carrier === true || (p.carrier && fields.carrier !== false))) block(t('Dayanak yalnızca taşıyıcı olarak işaretlenen kişiye girilir.'));
        if (v) {
          p.carrierBasis = v;
          if (v === 'test' && !p.geneticTest) p.geneticTest = GENETIC_TESTED; // a test was done: "+"
        } else delete p.carrierBasis;
        continue;
      }
      if (k === 'sexAtBirth') {
        if (v && !SEX_AT_BIRTH.includes(v)) block(t('Doğumda atanan cinsiyet AMAB, AFAB ya da UAAB olarak girilmelidir.'));
        if (v) p.sexAtBirth = v; else delete p.sexAtBirth;
        continue;
      }
      if (k === 'presymptomatic') {
        if (v && (fields.affected ?? p.affected)) block(t('Etkilenmiş bir kişi presemptomatik olarak işaretlenemez; önce “Etkilenmiş” işaretinin kaldırılması gerekir.'));
        if (v) p.presymptomatic = true; else delete p.presymptomatic;
        continue;
      }
      if (k === 'recordsReviewed') {
        if (v === true) p.recordsReviewed = true; else delete p.recordsReviewed;
        continue;
      }
      if (k === 'lmp') {
        // the last menstrual period of an ongoing pregnancy (NSGC: "LMP" under the P)
        const raw = String(v ?? '').trim();
        if (!raw) { delete p.lmp; continue; }
        if (pregnancyKind(p) !== 'ongoing') block(t('Son adet tarihi yalnızca süren gebelik için girilir.'));
        const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : parseTypedDate(raw);
        if (!iso || ageFromBirthDate(iso) === null) block(t('Son adet tarihi okunamadı ya da bugünden sonraki bir tarih: “{v}” (örneğin 3.5.26).', { v: raw }));
        p.lmp = iso;
        continue;
      }
      if (k === 'age' || k === 'ageAtDeath') {
        const age = normalizeAge(v);
        if (age === null) block(t('Yaş okunamadı: “{v}” ({AGE_EXAMPLE}).', { v, AGE_EXAMPLE }));
        p[k] = age;
        continue;
      }
      // a text with nothing but spaces or empty lines is no text: it made a
      // note number [1] with nothing to read (clinician report 2026-11-05)
      if (BLANKABLE_TEXT.has(k) && typeof v === 'string' && !v.trim()) { p[k] = ''; continue; }
      p[k] = v;
    }
    // "affected" set by hand is the clinician's own; findings no longer clear it
    if (Object.prototype.hasOwnProperty.call(fields, 'affected')) delete p.affectedByFindings;
    // symptoms now: no longer a presymptomatic carrier (the line goes, visibly)
    if (fields.affected === true) delete p.presymptomatic;
    // no longer a carrier: nothing it rested on stays
    if (fields.carrier === false) delete p.carrierBasis;
  });
}

/**
 * A person's birth date ('YYYY-MM-DD', the proband's from the top bar;
 * clinician decision 2026-10-25): their age follows it, as of `today`. An
 * empty date removes it and leaves the age as it was.
 */
export function setBirthDate(doc, id, iso, today = new Date()) {
  return commit(doc, (d) => {
    const p = d.graph.individuals.find((i) => i.id === id);
    if (!p) block(t('Kişi çizimde bulunamadı.'));
    if (!iso) { delete p.birthDate; return; }
    const age = ageFromBirthDate(iso, today);
    if (age === null) {
      block(/^\d{4}-\d{2}-\d{2}$/.test(iso) && ageFromBirthDate(iso, new Date(9999, 0, 1)) !== null
        ? t('Doğum tarihi bugünden sonraki bir tarih olamaz.') : t('Doğum tarihi okunamadı: “{iso}” (örneğin 3.5.25 ya da 03.05.2025).', { iso }));
    }
    if (Number(iso.slice(0, 4)) < 1900) block(t('Doğum tarihi 1900 yılından önce olamaz.'));
    p.birthDate = iso;
    p.age = age;
  });
}

/** Ages that follow a birth date, brought up to date (a file opened later). */
export function refreshBirthDateAges(doc, today = new Date()) {
  return commit(doc, (d) => {
    for (const p of d.graph.individuals) {
      const age = p.birthDate ? ageFromBirthDate(p.birthDate, today) : null;
      if (age !== null) p.age = age;
    }
  });
}

/**
 * Exactly one proband (or none, an explicit mid-edit state). The wizard
 * works relative to the proband, so its anchor follows (clearing keeps it).
 */
export function setProband(doc, id) {
  return commit(doc, (d) => {
    if (id !== null && !d.graph.individuals.some((i) => i.id === id)) block(t('Kişi çizimde bulunamadı.'));
    if (id !== null && isGroup(d.graph.individuals.find((i) => i.id === id))) block(GROUP_ONE_BY_ONE);
    for (const p of d.graph.individuals) p.proband = p.id === id;
    if (id !== null) d.wizardAnchorId = id;
  });
}

/**
 * The consultand (model.js isConsultand): at most one; null clears. Moves
 * the mark when someone else already has it.
 */
export function setConsultand(doc, id) {
  return commit(doc, (d) => {
    const p = id === null ? null : d.graph.individuals.find((i) => i.id === id);
    if (id !== null && !p) block(t('Kişi çizimde bulunamadı.'));
    if (p && isGroup(p)) block(GROUP_ONE_BY_ONE);
    if (p && (p.placeholder || isPregnancy(p))) block(t('Danışan bir gebelik ya da belirtilmemiş ebeveyn olamaz.'));
    for (const x of d.graph.individuals) {
      if (x.id === id) x.consultand = true;
      else delete x.consultand;
    }
  });
}

/** Add a new partner (spouse) to an existing person. */
export function addPartner(doc, personId, opts = {}) {
  return commit(doc, (d) => {
    const target = d.graph.individuals.find((i) => i.id === personId);
    if (!target) block(t('Kişi çizimde bulunamadı.'));
    if (isGroup(target)) block(GROUP_ONE_BY_ONE);
    if (isPregnancy(target)) block(PREGNANCY_NO_PARTNER);
    if (target.relation === ART_DONOR_RELATION) block(DONOR_NO_FAMILY);
    const sex = opts.sex || 'unknown';
    if (target.sex === 'unknown') block(t('Eş eklemek için önce kişinin cinsiyeti seçilmelidir (kişinin çevresindeki Durum düğmesi → Erkek ya da Kadın).'));
    if (sex === 'unknown') block(t('Eşin cinsiyetini seçin.'));
    // same-sex partners only when Ayarlar allows them (opts.allowSameSex; clinician decision 2026-11-10)
    if (sex === target.sex && !opts.allowSameSex) block(t('Şu anki ayarlarla eşler yalnızca bir kadın ve bir erkek olabilir. Aynı cinsiyetten eşlere Ayarlar → Çizim bölümünden izin verilebilir.'));
    let spouseId = opts.spouseId;
    let unionId = opts.unionId;
    if (!spouseId || !unionId) {
      const n = editNumber(d);
      spouseId = spouseId || `de_sp_${n}`;
      unionId = unionId || `U_DE_${n}`;
    }
    draftAddPerson(d, {
      id: spouseId, sex, generation: target.generation,
      relation: opts.relation || 'spouse_direct',
      label: opts.label ?? (sex === 'male' ? 'Es (E)' : 'Es (K)'),
    });
    draftAddUnion(d, unionId, personId, spouseId, { status: opts.status || 'together' });
    return { created: { spouseId, unionId } };
  });
}

/** Make two existing people partners (v1 "make partners"). */
export function linkPartners(doc, a, b, opts = {}) {
  const plan = computeUnionCreationPlan(graphView(doc), a, b, { allowSameSex: opts.allowSameSex });
  // siblings are never partners, consanguinity flag or not (Codex audit 2026-11-01)
  if (!plan.ok) return { ok: false, doc, reason: plan.reason };
  if ([a, b].some((id) => isPregnancy(doc.graph.individuals.find((i) => i.id === id)))) return { ok: false, doc, reason: PREGNANCY_NO_PARTNER };
  if ([a, b].some((id) => doc.graph.individuals.find((i) => i.id === id)?.relation === ART_DONOR_RELATION)) return { ok: false, doc, reason: DONOR_NO_FAMILY };
  return commit(doc, (d) => {
    const unionId = opts.unionId || `U_DE_LINK_${editNumber(d)}`;
    draftAddUnion(d, unionId, a, b, {
      status: opts.status || 'together',
      consanguineous: !!opts.markConsanguineous,
      ...(plan.crossGeneration ? { crossGeneration: true } : {}),
    });
    return { created: { unionId } };
  });
}

/** Add a child to an existing union. */
export function addChild(doc, unionId, opts = {}) {
  return commit(doc, (d) => {
    const union = d.graph.unions.find((u) => u.id === unionId);
    if (!union) block(t('Çift çizimde bulunamadı.'));
    if (union.partners.some((id) => isPregnancy(d.graph.individuals.find((i) => i.id === id)))) block(PREGNANCY_NO_PARTNER);
    const parent = d.graph.individuals.find((i) => i.id === union.partners[0]);
    const sex = opts.sex || 'unknown';
    const childId = opts.childId || `de_ch_${editNumber(d)}`;
    if (opts.count !== undefined && !validGroupCount(opts.count)) block(GROUP_COUNT_HINT);
    draftAddPerson(d, {
      id: childId, sex,
      generation: parent ? parent.generation + 1 : 3,
      relation: opts.relation || 'child_direct',
      label: opts.label ?? (pregnancyKind(opts) ? PREGNANCY_LABEL[pregnancyKind(opts)]
        : opts.count !== undefined ? GROUP_LABEL[sex] || GROUP_LABEL.unknown
        : sex === 'male' ? 'Cocuk (E)' : sex === 'female' ? 'Cocuk (K)' : 'Cocuk'),
      ...pregnancyFlags(pregnancyKind(opts)),
      ...(opts.count !== undefined ? { count: opts.count } : {}),
    });
    if (opts.reproRole !== undefined && (opts.adopted || opts.count !== undefined)) block(t('Yardımcı üremeyle doğan çocuk aynı anda evlat edinilmiş ya da sayılı sembol olarak eklenemez.'));
    // an adopted-in child (clinician decisions 2026-11-01): the adoptive link only, no biological one
    if (opts.adopted) {
      if (pregnancyKind(opts) || opts.count !== undefined) block(t('Evlat edinilen çocuk bir gebelik ya da sayılı sembol olamaz.'));
      d.graph.socialParentLinks = [...(d.graph.socialParentLinks || []), { childId, unionId, kind: 'adoptive' }];
    } else {
      draftAddChild(d, unionId, childId, { orderPolicy: opts.orderPolicy || 'byAge' });
    }
    // with a donor or carrier at once (the ring's "Yardımcı üreme ile" row): one step, one undo
    const reproId = opts.reproRole ? draftAddReproductiveLink(d, childId, opts.reproRole) : undefined;
    return { created: { childId, ...(reproId ? { personId: reproId } : {}) } };
  });
}

/** Add a child to a person, creating a spouse + union first if they have none. */
export function addChildToPerson(doc, personId, opts = {}) {
  const idx = indexGraph(doc.graph);
  const own = idx.unionsOf.get(personId) || [];
  // with several partners the clinician names the other parent (Codex audit 2026-11-01)
  if (own.length > 1) return { ok: false, doc, reason: t('Bu kişinin birden çok eşi var; çocuğun hangi eşten olduğunu seçin.') };
  if (doc.graph.individuals.find((i) => i.id === personId)?.relation === ART_DONOR_RELATION) return { ok: false, doc, reason: DONOR_NO_FAMILY };
  if (own.length === 1) return addChild(doc, own[0], opts);
  const target = idx.byId.get(personId);
  if (!target) return { ok: false, doc, reason: t('Kişi çizimde bulunamadı.') };
  const spouseSex = target.sex === 'male' ? 'female' : target.sex === 'female' ? 'male' : 'unknown';
  const r1 = addPartner(doc, personId, { sex: spouseSex });
  if (!r1.ok) return r1;
  const r2 = addChild(r1.doc, r1.created.unionId, opts);
  if (!r2.ok) return { ...r2, doc };
  return { ...r2, created: { ...r1.created, ...r2.created } };
}

/** Add mother + father (or one of them with an unspecified co-parent). */
export function addParents(doc, childId, opts = {}) {
  if (doc.graph.individuals.find((i) => i.id === childId)?.relation === ART_DONOR_RELATION) return { ok: false, doc, reason: DONOR_NO_FAMILY };
  const plan = computeAddParentsPlan(graphView(doc), childId);
  if (!plan.ok) return { ok: false, doc, reason: plan.reason };
  return commit(doc, (d) => {
    const target = d.graph.individuals.find((i) => i.id === childId);
    const n = editNumber(d);
    const parent1Id = `de_par_${n}_1`;
    const parent2Id = `de_par_${n}_2`;
    const unionId = `U_DE_PARENTS_${n}`;
    let s1 = 'female', s2 = 'male', placeholder2 = false;
    if (opts.onlyMother) { s2 = 'unknown'; placeholder2 = true; }
    if (opts.onlyFather) { s1 = 'male'; s2 = 'unknown'; placeholder2 = true; }
    const gen = target.generation - 1;
    draftAddPerson(d, { id: parent1Id, sex: s1, generation: gen, relation: 'added_parent', label: s1 === 'male' ? 'Baba' : 'Anne' });
    draftAddPerson(d, {
      id: parent2Id, sex: s2, generation: gen, relation: 'added_parent',
      label: placeholder2 ? 'Diğer Ebeveyn (belirtilmedi)' : (s2 === 'male' ? 'Baba' : 'Anne'),
    });
    draftAddUnion(d, unionId, parent1Id, parent2Id);
    draftAddChild(d, unionId, childId, { orderPolicy: 'insertion' });
    return { created: { parent1Id, parent2Id, unionId } };
  });
}

/**
 * Add a sibling (a new child of the person's parent union). With
 * `createParents`, a person without drawn parents first gets a mother and a
 * father — one operation, one undo step.
 */
export function addSibling(doc, personId, opts = {}) {
  const { createParents, biologicalSibling, ...childOpts } = opts;
  if (doc.graph.individuals.find((i) => i.id === personId)?.relation === ART_DONOR_RELATION) return { ok: false, doc, reason: DONOR_NO_FAMILY };
  const plan = computeAddSiblingPlan(graphView(doc), personId);
  if (plan.ok) return addChild(doc, plan.unionId, childOpts);
  if (!createParents || computeAddParentsPlan(graphView(doc), personId).ok !== true) return { ok: false, doc, reason: plan.reason };
  // an adopted person's biological parents are drawn only when the clinician
  // says the new sibling is a biological one (Codex audit 2026-11-01)
  if (!biologicalSibling && (doc.graph.socialParentLinks || []).some((l) => l.childId === personId)) {
    return { ok: false, doc, reason: t('Bu kişi evlat edinilmiştir; yeni kardeşin evlat edinen ailenin çocuğu mu yoksa biyolojik kardeşi mi olduğunu seçin.') };
  }
  const r1 = addParents(doc, personId, {});
  if (!r1.ok) return r1;
  const r2 = addChild(r1.doc, r1.created.unionId, childOpts);
  if (!r2.ok) return { ...r2, doc };
  return { ...r2, created: { ...r1.created, ...r2.created } };
}

/** "Make siblings": attach to an existing parent union or create shared parents, reconciling cross-generation cycles if needed. */
export function makeSiblings(doc, a, b) {
  const plan = computeSiblingCreationPlan(graphView(doc), a, b);
  if (!plan.ok) return { ok: false, doc, reason: plan.reason };
  if (plan.action === 'noop') return { ok: true, doc, created: {} };
  return commit(doc, (d) => {
    const idx = indexGraph(d.graph);
    const ua = idx.bioParentUnion.get(a), ub = idx.bioParentUnion.get(b);
    let created;
    if (ua && !ub) {
      draftAddChild(d, ua, b);
      created = { unionId: ua };
    } else if (ub && !ua) {
      draftAddChild(d, ub, a);
      created = { unionId: ub };
    } else {
      const n = editNumber(d);
      const gen = Math.min(idx.byId.get(a).generation, idx.byId.get(b).generation) - 1;
      draftAddPerson(d, { id: `cc_${n}_f`, sex: 'male', generation: gen, relation: 'cc_parent', label: 'Ortak Baba' });
      draftAddPerson(d, { id: `cc_${n}_m`, sex: 'female', generation: gen, relation: 'cc_parent', label: 'Ortak Anne' });
      draftAddUnion(d, `U_CC_${n}`, `cc_${n}_f`, `cc_${n}_m`);
      draftAddChild(d, `U_CC_${n}`, a, { orderPolicy: 'insertion' });
      draftAddChild(d, `U_CC_${n}`, b);
      created = { unionId: `U_CC_${n}` };
    }
    const rec = reconcileGenerations(d.graph, { anchorId: d.wizardAnchorId, apply: true });
    if (!rec.ok) block(t('Bu iki kişi kardeş yapıldığında kuşak tutarsızlığı oluşuyor ve çözülemiyor.'));
    if (rec.markedUnionIds.length) created.crossGenerationUnions = rec.markedUnionIds;
    return { created };
  });
}

/**
 * Connect an existing person `parentId` as a biological parent of another
 * existing person `childId` (clinician request 2026-12-23). Reconciles
 * cross-generation cycles and lets finalizeGraph auto-derive consanguinity.
 */
export function linkParentChild(doc, parentId, childId, opts = {}) {
  const plan = computeParentChildLinkPlan(graphView(doc), parentId, childId, opts);
  if (!plan.ok) return { ok: false, doc, reason: plan.reason };
  if (plan.action === 'noop') return { ok: true, doc, created: {} };
  return commit(doc, (d) => {
    const created = {};
    if (plan.action === 'fill_placeholder') {
      const u = d.graph.unions.find((x) => x.id === plan.unionId);
      if (!u) block(t('Çift çizimde bulunamadı.'));
      u.partners = u.partners.map((p) => (p === plan.placeholderId ? parentId : p));
      if (u.leftPartner === plan.placeholderId) u.leftPartner = parentId;
      d.graph.individuals = d.graph.individuals.filter((i) => i.id !== plan.placeholderId);
      d.ids = retire(d.ids, [plan.placeholderId]);
      created.unionId = u.id;
    } else if (plan.action === 'attach') {
      draftAddChild(d, plan.unionId, childId, { orderPolicy: 'byAge' });
      created.unionId = plan.unionId;
    } else {
      const parent = d.graph.individuals.find((i) => i.id === parentId);
      const n = editNumber(d);
      const spouseId = `de_sp_${n}`;
      const unionId = `U_DE_${n}`;
      const spouseSex = parent.sex === 'male' ? 'female' : 'male';
      draftAddPerson(d, {
        id: spouseId, sex: spouseSex, generation: parent.generation,
        relation: 'spouse_direct',
        label: spouseSex === 'male' ? 'Es (E)' : 'Es (K)',
      });
      draftAddUnion(d, unionId, parentId, spouseId, { status: 'together' });
      draftAddChild(d, unionId, childId, { orderPolicy: 'byAge' });
      created.spouseId = spouseId;
      created.unionId = unionId;
    }
    const rec = reconcileGenerations(d.graph, { anchorId: d.wizardAnchorId, apply: true });
    if (!rec.ok) block(t('Bu ebeveyn–çocuk bağı kurulduğunda kuşak tutarsızlığı oluşuyor ve çözülemiyor.'));
    if (rec.markedUnionIds.length) created.crossGenerationUnions = rec.markedUnionIds;
    return { created };
  });
}

/**
 * Merge two drawn individuals representing the same real person (clinician
 * request 2026-12-23): keeps one permanent ID, retires the other, combines
 * non-conflicting clinical data, redirects all unions/parentage/links,
 * collapses duplicate unions, and reconciles cross-generation cycles.
 */
export function mergePeople(doc, id1, id2) {
  const plan = computeMergePeoplePlan(graphView(doc), id1, id2);
  if (!plan.ok) return { ok: false, doc, reason: plan.reason };
  return commit(doc, (d) => {
    const g = d.graph;
    const keep = g.individuals.find((i) => i.id === plan.keepId);
    const drop = g.individuals.find((i) => i.id === plan.dropId);
    if (!keep || !drop) block(t('Kişilerden biri çizimde bulunamadı.'));

    // Preserve non-conflicting clinical fields from drop onto keep
    if (keep.sex === 'unknown' && drop.sex !== 'unknown') keep.sex = drop.sex;
    for (const f of ['displayLabel', 'age', 'birthDate', 'ageAtDeath', 'causeOfDeath', 'sexAtBirth', 'gestationWeeks']) {
      if (!String(keep[f] ?? '').trim() && String(drop[f] ?? '').trim()) keep[f] = drop[f];
    }
    const notes = [keep.notes, drop.notes].map((s) => String(s || '').trim()).filter(Boolean);
    if (notes.length === 2 && notes[0] !== notes[1]) keep.notes = notes.join('\n');
    else if (notes.length) keep.notes = notes[0];
    if (drop.affected) { keep.affected = true; delete keep.presymptomatic; }
    if (drop.presymptomatic && !keep.affected) keep.presymptomatic = true;
    if (drop.carrier) {
      keep.carrier = true;
      if (!keep.carrierBasis && drop.carrierBasis) keep.carrierBasis = drop.carrierBasis;
    }
    if (drop.deceased) keep.deceased = true;
    if (drop.consultand) keep.consultand = true;
    if (drop.recordsReviewed) keep.recordsReviewed = true;
    if (!keep.geneticTest && drop.geneticTest) keep.geneticTest = drop.geneticTest;
    if (drop.geneticNote && String(drop.geneticNote).trim()) {
      const kLines = String(keep.geneticNote || '').trim();
      const dLines = String(drop.geneticNote).trim();
      keep.geneticNote = !kLines ? dLines : kLines === dLines ? kLines : `${kLines}\n${dLines}`;
    }
    if (Array.isArray(drop.conditions) && drop.conditions.length) {
      const existing = Array.isArray(keep.conditions) ? [...keep.conditions] : [];
      const seen = new Set(existing.map((c) => normLabel(c?.label || '')));
      for (const c of drop.conditions) {
        const key = normLabel(c?.label || '');
        if (key && !seen.has(key)) { existing.push({ ...c }); seen.add(key); }
      }
      keep.conditions = existing;
    }
    if (drop.adoptedOut && !keep.adoptedOut) keep.adoptedOut = true;
    if (d.wizardAnchorId === plan.dropId) d.wizardAnchorId = plan.keepId;

    const redirect = (x) => (x === plan.dropId ? plan.keepId : x);
    const byPair = new Map();
    const droppedUnionToKept = new Map();
    const keptUnions = [];
    for (const u of g.unions) {
      u.partners = u.partners.map(redirect);
      if (u.leftPartner === plan.dropId) u.leftPartner = plan.keepId;
      const key = [...u.partners].sort().join('|');
      if (byPair.has(key)) {
        const main = byPair.get(key);
        if (u.consanguineous && !main.consanguineous) main.consanguineous = true;
        if (u.status && u.status !== 'together' && main.status === 'together') main.status = u.status;
        droppedUnionToKept.set(u.id, main.id);
      } else {
        byPair.set(key, u);
        keptUnions.push(u);
      }
    }
    g.unions = keptUnions;

    const pcrByU = new Map();
    for (const rel of g.parentChildRelationships) {
      const uid = droppedUnionToKept.get(rel.unionId) || rel.unionId;
      const kids = rel.children.map(redirect);
      const multiples = (rel.multiples || []).map((m) => ({ ...m, children: [...new Set(m.children.map(redirect))] })).filter((m) => m.children.length >= 2);
      const ownGamete = (rel.ownGamete || []).map((e) => ({ childId: redirect(e.childId), partnerId: redirect(e.partnerId) }));
      if (!pcrByU.has(uid)) {
        pcrByU.set(uid, {
          ...rel,
          unionId: uid,
          children: [...new Set(kids)],
          ...(multiples.length ? { multiples } : {}),
          ...(ownGamete.length ? { ownGamete } : {}),
        });
      } else {
        const target = pcrByU.get(uid);
        for (const c of kids) if (!target.children.includes(c)) target.children.push(c);
        if (multiples.length) target.multiples = [...(target.multiples || []), ...multiples];
        if (ownGamete.length) target.ownGamete = [...(target.ownGamete || []), ...ownGamete];
      }
    }
    g.parentChildRelationships = [...pcrByU.values()];

    if (g.socialParentLinks?.length) {
      const seenSocial = new Set();
      const nextSocial = [];
      for (const l of g.socialParentLinks) {
        const nl = {
          ...l,
          childId: redirect(l.childId),
          ...(l.unionId ? { unionId: droppedUnionToKept.get(l.unionId) || l.unionId } : {}),
          ...(l.personId ? { personId: redirect(l.personId) } : {}),
        };
        const sk = nl.unionId ? `${nl.childId}|${nl.unionId}` : `${nl.childId}|p:${nl.personId}`;
        if (!seenSocial.has(sk)) { seenSocial.add(sk); nextSocial.push(nl); }
      }
      g.socialParentLinks = nextSocial;
    }
    if (g.reproductiveLinks?.length) {
      const seenRepro = new Set();
      const nextRepro = [];
      for (const l of g.reproductiveLinks) {
        const nl = { ...l, childId: redirect(l.childId), personId: redirect(l.personId) };
        const rk = `${nl.childId}|${nl.personId}`;
        if (!seenRepro.has(rk)) { seenRepro.add(rk); nextRepro.push(nl); }
      }
      g.reproductiveLinks = nextRepro;
    }

    g.individuals = g.individuals.filter((i) => i.id !== plan.dropId);
    d.ids = retire(d.ids, [plan.dropId, ...droppedUnionToKept.keys()]);

    const rec = reconcileGenerations(g, { anchorId: d.wizardAnchorId, apply: true });
    if (!rec.ok) block(t('Bu iki kişi birleştirildiğinde kuşak tutarsızlığı oluşuyor ve çözülemiyor.'));
    return {
      created: {
        keptId: plan.keepId,
        retiredId: plan.dropId,
        ...(rec.markedUnionIds.length ? { crossGenerationUnions: rec.markedUnionIds } : {}),
      },
    };
  });
}

/** Remove a person (blocked for the proband and for placeholders). */
export function removePerson(doc, id) {
  const plan = computeDeletionPlanFor(graphView(doc), id);
  if (!plan.ok) return { ok: false, doc, reason: plan.reason };
  return commit(doc, (d) => ({ created: draftRemovePerson(d, id) }));
}

/** Union status (together / separated / divorced / unknown). */
export function setUnionStatus(doc, unionId, status) {
  return commit(doc, (d) => {
    const u = d.graph.unions.find((x) => x.id === unionId);
    if (!u) block(t('Çift çizimde bulunamadı.'));
    u.status = status;
  });
}

const CONSANGUINITY_BACKGROUNDS = new Set(['consanguinity_reported', 'consanguinity_structurally_supported']);
const SAME_VILLAGE = 'same_village_or_same_origin';
export const LINE_NOTE_MAX = 40;

/**
 * The words written on a couple's relationship line while "Aynı köy" is
 * chosen (clinician request 2026-11-05): "Aynı köy" until the clinician writes
 * their own ("yakın köy", "uzak akraba" …), never translated. Empty brings the
 * default back. Words only: the line stays single, nothing about consanguinity changes.
 */
export function setLineNote(doc, unionId, text) {
  return commit(doc, (d) => {
    const u = d.graph.unions.find((x) => x.id === unionId);
    if (!u) block(t('Çift çizimde bulunamadı.'));
    if (u.relationshipBackground !== SAME_VILLAGE) block(t('Çizginin üzerine yalnızca “Aynı köy” seçiliyken not yazılabilir.'));
    const v = String(text || '').replace(/\s+/g, ' ').trim().slice(0, LINE_NOTE_MAX);
    if (v) u.lineNote = v; else delete u.lineNote;
  });
}

/**
 * Relationship background (relationshipBackground.js). Declaring
 * 'consanguinity_reported' marks the union consanguineous; whether it is
 * drawn as structurally supported is derived from real shared ancestors.
 */
export function setRelationshipBackground(doc, unionId, value) {
  return commit(doc, (d) => {
    const u = d.graph.unions.find((x) => x.id === unionId);
    if (!u) block(t('Çift çizimde bulunamadı.'));
    delete u.consanguinityFromStructure; // the clinician's own statement
    // the words on the line belong to "Aynı köy" only: no text left behind unseen
    if (value !== SAME_VILLAGE) delete u.lineNote;
    if (CONSANGUINITY_BACKGROUNDS.has(value)) {
      u.consanguineous = true;
    } else {
      u.consanguineous = false;
      u.consanguinityStatus = 'none';
      u.relationshipBackground = value;
    }
  });
}

/** Legacy boolean consanguinity flag (v1 markUnionConsanguineous). */
export function setUnionConsanguineous(doc, unionId, value, extra = {}) {
  return commit(doc, (d) => {
    const u = d.graph.unions.find((x) => x.id === unionId);
    if (!u) block(t('Çift çizimde bulunamadı.'));
    delete u.consanguinityFromStructure; // the clinician's own statement
    u.consanguineous = !!value;
    Object.assign(u, extra);
    if (!value) {
      u.consanguinityStatus = 'none';
      if (CONSANGUINITY_BACKGROUNDS.has(u.relationshipBackground)) u.relationshipBackground = 'not_asked';
    }
  });
}

/** The model flags of a pregnancy outcome (one kind at a time; a stillbirth is also deceased). */
function pregnancyFlags(kind) {
  if (!kind) return {};
  return { [PREGNANCY_KINDS[kind]]: true, ...(kind === 'stillbirth' ? { deceased: true } : {}) };
}

/**
 * Change what a pregnancy outcome is (SAB, SB, P, TOP, ECT), or ''
 * for "born" (an ongoing pregnancy that was born becomes a person; its
 * gestationWeeks is kept as the week of birth, shown in the notes).
 */
export function setPregnancyKind(doc, id, kind) {
  return commit(doc, (d) => {
    const p = d.graph.individuals.find((i) => i.id === id);
    if (!p) block(t('Kişi çizimde bulunamadı.'));
    if (kind && !PREGNANCY_KINDS[kind]) block(t('Bilinmeyen gebelik sonucu.'));
    if (!isPregnancy(p) && kind) block(t('Bu kişi bir gebelik sonucu değil.'));
    const wasStillbirth = !!p.stillbirth;
    for (const f of PREGNANCY_FIELDS) p[f] = false;
    Object.assign(p, pregnancyFlags(kind));
    if (wasStillbirth && kind !== 'stillbirth') p.deceased = false;
    // born: the week stays as the week of birth (clinician decision 2026-10-25)
    if (Object.values(PREGNANCY_LABEL).includes(p.label) || /^(Düşük|Ölü Doğum)$/.test(p.label)) {
      p.label = kind ? PREGNANCY_LABEL[kind] : (p.sex === 'male' ? 'Cocuk (E)' : p.sex === 'female' ? 'Cocuk (K)' : 'Cocuk');
    }
  });
}

/** Gestational week of a pregnancy outcome ('' removes it). */
export function setGestationWeeks(doc, id, weeks) {
  return commit(doc, (d) => {
    const p = d.graph.individuals.find((i) => i.id === id);
    if (!p) block(t('Kişi çizimde bulunamadı.'));
    const w = String(weeks ?? '').trim();
    if (!w) { delete p.gestationWeeks; return; }
    const n = Number(w.replace(',', '.'));
    if (!Number.isFinite(n) || n <= 0 || n > 45) block(t('Gebelik haftası okunamadı: “{w}” (1 ile 45 arasında bir sayı olmalıdır).', { w }));
    p.gestationWeeks = String(n).replace('.', ',');
  });
}

/** A couple without children: 'by_choice' (one bar, NSGC) or 'infertile' (two bars), with the reason written below. */
export function setChildlessness(doc, unionId, kind, reason) {
  return commit(doc, (d) => {
    const u = d.graph.unions.find((x) => x.id === unionId);
    if (!u) block(t('Çift çizimde bulunamadı.'));
    if (kind && !['by_choice', 'infertile'].includes(kind)) block(t('Bilinmeyen çocuksuzluk türü.'));
    if (kind !== undefined) { if (kind) u.childless = kind; else delete u.childless; }
    if (reason !== undefined) {
      const r = String(reason || '').trim();
      if (r) u.childlessReason = r; else delete u.childlessReason;
    }
  });
}

/**
 * Which partner of a couple is drawn on the left (the clinician moved one to
 * the other side). Placement only: the layout keeps it, no meaning changes.
 */
export function setLeftPartner(doc, unionId, personId) {
  return commit(doc, (d) => {
    const u = d.graph.unions.find((x) => x.id === unionId);
    if (!u) block(t('Çift çizimde bulunamadı.'));
    if (!u.partners.includes(personId)) block(t('Bu kişi bu çiftin eşlerinden biri değil.'));
    u.leftPartner = personId;
  });
}

/** Explicit birth order for one sibship (NSGC: oldest → youngest, left → right). */
export function setChildOrder(doc, unionId, order) {
  return commit(doc, (d) => {
    const rel = d.graph.parentChildRelationships.find((r) => r.unionId === unionId);
    if (!rel) block(t('Bu birlikteliğin çocuğu yok.'));
    rel.children = reconcileOrder(order, rel.children);
    rel.birthOrderExplicit = true;
  });
}

export function clearChildOrder(doc, unionId) {
  return commit(doc, (d) => {
    const rel = d.graph.parentChildRelationships.find((r) => r.unionId === unionId);
    if (!rel) return;
    delete rel.birthOrderExplicit;
  });
}

/**
 * Move a child one place left / right in the birth order. Twins / a
 * multiple birth count as one unit (they always stand together): a sibling
 * next to the group moves past the whole group; a twin moves within the
 * group, and at the group's edge the whole group moves.
 */
export function moveChild(doc, unionId, childId, direction) {
  const rel = doc.graph.parentChildRelationships.find((r) => r.unionId === unionId);
  // the sibship as drawn: an adopted-in child stands among the biological ones (displayParentage)
  const drawn = displayParentage(doc.graph).graph.parentChildRelationships.find((r) => r.unionId === unionId);
  if (!drawn || !drawn.children.includes(childId)) return { ok: false, doc, reason: t('Bu birlikteliğin çocuğu yok.') };
  const bio = rel ? rel.children : [];
  if (drawn.children.length !== bio.length) return moveDrawnChild(doc, unionId, drawn.children, childId, direction);
  const groups = rel.multiples || [];
  if (!groups.length) return setChildOrder(doc, unionId, moveChildInOrder([...rel.children], childId, direction));
  const next = movedOrder(rel.children, groups, childId, direction);
  return next ? setChildOrder(doc, unionId, next) : { ok: true, doc, created: {} };
}

// One step of a child in an order, twins counted as one unit (members in order); null: no move.
function movedOrder(order, groups, childId, direction) {
  const units = [];
  for (const c of order) {
    const g = groups.find((m) => m.children.includes(c));
    if (g && units.some((u) => u.group === g)) continue;
    units.push(g ? { group: g, ids: order.filter((x) => g.children.includes(x)) } : { ids: [c] });
  }
  const step = direction === 'left' ? -1 : 1;
  const ui = units.findIndex((u) => u.ids.includes(childId));
  const unit = units[ui];
  const within = unit.ids.indexOf(childId);
  if (unit.ids.length > 1 && within + step >= 0 && within + step < unit.ids.length) {
    [unit.ids[within], unit.ids[within + step]] = [unit.ids[within + step], unit.ids[within]];
  } else {
    const to = ui + step;
    if (to < 0 || to >= units.length) return null;
    [units[ui], units[to]] = [units[to], units[ui]];
  }
  return units.flatMap((u) => u.ids);
}

/**
 * A sibship with adopted-in children (clinician request 2026-11-07: an adopted child could not be
 * moved among its siblings): the move works on the drawn order. The biological children keep
 * their order unless one of them passes another (then the birth order is explicit, as with
 * moveChild); each adopted-in child keeps its place in the drawing (socialParentLinks[].slot).
 */
function moveDrawnChild(doc, unionId, order, childId, direction) {
  const rel = doc.graph.parentChildRelationships.find((r) => r.unionId === unionId);
  const next = movedOrder(order, (rel && rel.multiples) || [], childId, direction);
  if (!next) return { ok: true, doc, created: {} };
  return commit(doc, (d) => {
    const r = d.graph.parentChildRelationships.find((x) => x.unionId === unionId);
    if (r) {
      const bioOrder = next.filter((c) => r.children.includes(c));
      if (bioOrder.join('|') !== r.children.join('|')) {
        r.children = reconcileOrder(bioOrder, r.children);
        r.birthOrderExplicit = true;
      }
    }
    const bio = new Set(r ? r.children : []);
    d.graph.socialParentLinks = (d.graph.socialParentLinks || []).map((l) => (
      l.unionId === unionId && !bio.has(l.childId) && next.includes(l.childId) ? { ...l, slot: next.indexOf(l.childId) } : l));
  });
}

/** Social (non-biological) parenthood: adoptive, foster, step, guardian. */
export function addSocialParentLink(doc, childId, unionId, kind) {
  if (!SOCIAL_LINK_KINDS.includes(kind)) return { ok: false, doc, reason: t('Bilinmeyen sosyal ebeveynlik türü: {kind}', { kind }) };
  return commit(doc, (d) => {
    if (!d.graph.individuals.some((i) => i.id === childId)) block(t('Kişi çizimde bulunamadı.'));
    if (!d.graph.unions.some((u) => u.id === unionId)) block(t('Çift çizimde bulunamadı.'));
    if ((d.graph.socialParentLinks || []).some((l) => l.childId === childId && l.unionId === unionId)) block(t('Bu sosyal ebeveynlik bağı zaten var.'));
    d.graph.socialParentLinks = [...(d.graph.socialParentLinks || []), { childId, unionId, kind }];
  });
}

/**
 * Adoption of one person (model.js adoptionOf): null clears it, 'out' marks
 * "adopted out" (biological parents drawn, adoptive family not), a union id
 * names the drawn adoptive couple ("in" or "by a relative"), or `{ personId }`
 * names a drawn person (clinician 2026-12-21):
 *  - if that person has 1 union → adopts into that union;
 *  - if 0 unions and `opts.autoSpouse !== false` (and sex is male/female) →
 *    atomically creates a partner + union and adopts into that couple;
 *  - if 0 unions and `opts.autoSpouse === false` (or sex unknown) → links
 *    directly to `{ childId, personId, kind: 'adoptive' }` (dashed line straight
 *    from that person, no extra spouse symbol).
 * One adoptive family at a time; foster / step / guardian links stay as they are.
 */
export function setAdoption(doc, id, to, opts = {}) {
  return commit(doc, (d) => {
    const g = d.graph;
    const p = g.individuals.find((i) => i.id === id);
    if (!p) block(t('Kişi çizimde bulunamadı.'));
    if (isGroup(p)) block(GROUP_ONE_BY_ONE);
    const idx = indexGraph(g);
    const bio = idx.bioParentUnion.has(id);
    const others = (g.socialParentLinks || []).filter((l) => !(l.childId === id && l.kind === 'adoptive'));
    if (to === null) {
      if (!bio && (g.socialParentLinks || []).some((l) => l.childId === id && l.kind === 'adoptive')) {
        block(t('Bu kişinin biyolojik ebeveynleri çizimde yer almıyor; evlat edinme kaydını kaldırmak için önce biyolojik ebeveynlerinin eklenmesi gerekir.'));
      }
      delete p.adoptedOut;
      g.socialParentLinks = others;
      return undefined;
    }
    if (to === 'out') {
      if (!bio) block(t('“Evlat verildi” işareti için kişinin biyolojik ebeveynlerinin çizimde yer alması gerekir.'));
      p.adoptedOut = true;
      g.socialParentLinks = others;
      return undefined;
    }
    if (to && typeof to === 'object' && to.personId) {
      const target = idx.byId.get(to.personId);
      if (!target) block(t('Kişi çizimde bulunamadı.'));
      if (target.id === id) block(t('Bir kişi kendisini evlat edinemez.'));
      if (target.placeholder || isPregnancy(target) || isGroup(target)) block(t('Gebelik, belirtilmemiş ebeveyn ya da sayılı sembol evlat edinen olarak seçilemez.'));
      if (target.relation === ART_DONOR_RELATION) block(DONOR_NO_FAMILY);
      const bioUid = idx.bioParentUnion.get(id);
      if (bioUid && (idx.unionById.get(bioUid)?.partners || []).includes(target.id)) {
        block(t('Evlat edinen kişi, çocuğun kendi biyolojik ebeveyni olamaz.'));
      }
      if (ancestorsOf(g, target.id, idx).has(id)) block(t('Bir kişi kendi soyundan gelen biri tarafından evlat edinilemez.'));
      const ownUnions = idx.unionsOf.get(target.id) || [];
      if (ownUnions.length > 1) {
        block(t('Bu kişinin birden çok eşi var; evlat edinen çiftin çizgisine tıklayın ya da listeden çifti seçin.'));
      }
      if (ownUnions.length === 1) {
        const uid = ownUnions[0];
        if (bioUid === uid) block(t('Evlat edinen aile, kişinin kendi biyolojik ebeveynleri olamaz.'));
        if (idx.unionById.get(uid).partners.includes(id)) block(t('Bir kişi kendisini evlat edinemez.'));
        delete p.adoptedOut;
        g.socialParentLinks = [...others, { childId: id, unionId: uid, kind: 'adoptive' }];
        return undefined;
      }
      // Single person with no drawn partner: auto-add a partner when setting is on (default), else direct dashed line
      if (opts.autoSpouse !== false && (target.sex === 'male' || target.sex === 'female')) {
        const n = editNumber(d);
        const spouseId = `de_sp_${n}`;
        const unionId = `U_DE_${n}`;
        const spouseSex = target.sex === 'male' ? 'female' : 'male';
        draftAddPerson(d, {
          id: spouseId, sex: spouseSex, generation: target.generation,
          relation: 'spouse_direct',
          label: spouseSex === 'male' ? 'Es (E)' : 'Es (K)',
        });
        draftAddUnion(d, unionId, target.id, spouseId, { status: 'together' });
        delete p.adoptedOut;
        g.socialParentLinks = [...others, { childId: id, unionId, kind: 'adoptive' }];
        return { created: { spouseId, unionId } };
      }
      if (!bio) block(t('Tek kişiye evlat verilme için çocuğun biyolojik ebeveynlerinin çizimde yer alması gerekir.'));
      delete p.adoptedOut;
      g.socialParentLinks = [...others, { childId: id, personId: target.id, kind: 'adoptive' }];
      return undefined;
    }
    if (!idx.unionById.has(to)) block(t('Çift çizimde bulunamadı.'));
    if (idx.bioParentUnion.get(id) === to) block(t('Evlat edinen aile, kişinin kendi biyolojik ebeveynleri olamaz.'));
    if (idx.unionById.get(to).partners.includes(id)) block(t('Bir kişi kendisini evlat edinemez.'));
    delete p.adoptedOut;
    g.socialParentLinks = [...others, { childId: id, unionId: to, kind: 'adoptive' }];
    return undefined;
  });
}

/**
 * Assisted reproduction (model.js REPRO_ROLES): a donor or carrier for a
 * child. Without `opts.personId` a new person is drawn beside the parents
 * (relation 'art_donor': no family of their own, notes and findings only);
 * with it, someone already in the pedigree (e.g. a sister as the carrier).
 */
export function addReproductiveLink(doc, childId, role, opts = {}) {
  return commit(doc, (d) => ({ created: { personId: draftAddReproductiveLink(d, childId, role, opts.personId) } }));
}

/** The draft part of addReproductiveLink (also used by addChild's `reproRole`): returns the donor's / carrier's id. */
function draftAddReproductiveLink(d, childId, role, existingId) {
  const g = d.graph;
  const child = g.individuals.find((i) => i.id === childId);
  if (!child) block(t('Kişi çizimde bulunamadı.'));
  if (!REPRO_ROLES.includes(role)) block(t('Bilinmeyen yardımcı üreme rolü.'));
  const links = g.reproductiveLinks || [];
  const taken = (list) => links.some((l) => l.childId === childId && list.includes(l.role));
  if (role === 'sperm_donor' && taken(['sperm_donor'])) block(t('Bu çocuğun sperm donörü çizimde zaten yer alıyor.'));
  if (EGG_SOURCE.includes(role) && taken(EGG_SOURCE)) block(t('Bu çocuğun yumurtası zaten bir donörden ya da taşıyıcı anneden geliyor.'));
  if (CARRIER_ROLES.includes(role) && taken(CARRIER_ROLES)) block(t('Bu gebeliği taşıyan kişi çizimde zaten yer alıyor.'));
  let personId = existingId;
  if (!personId) {
    personId = `de_art_${editNumber(d)}`;
    draftAddPerson(d, {
      id: personId, sex: role === 'sperm_donor' ? 'male' : 'female',
      generation: (child.generation ?? 3) - 1, relation: ART_DONOR_RELATION, label: REPRO_LABEL[role],
    });
  }
  // twins: the co-twins of one pregnancy share its carrier; identical twins share their donors too
  const rel = g.parentChildRelationships.find((r) => r.children.includes(childId));
  const group = (rel?.multiples || []).find((m) => m.children.includes(childId));
  const shares = group && (CARRIER_ROLES.includes(role) || group.zygosity === 'monozygotic');
  const children = shares ? group.children : [childId];
  g.reproductiveLinks = [...links, ...children.map((c) => ({ childId: c, personId, role }))];
  return personId;
}

/**
 * For a child of two partners of the same reproductive sex: which partner's own egg (two women) or sperm
 * (two men) made the child (clinician decision 2026-11-10); null: not known. Kinship and F follow it
 * (model.js geneticParents). Identical twins share it (finalize.js keepOwnGamete).
 */
export function setOwnGamete(doc, childId, partnerId) {
  return commit(doc, (d) => {
    const g = d.graph;
    const rel = g.parentChildRelationships.find((r) => r.children.includes(childId));
    if (!rel) block(t('Bu kişinin anne ve babası çizimde yer almıyor.'));
    const u = g.unions.find((x) => x.id === rel.unionId);
    const byId = (id) => g.individuals.find((i) => i.id === id);
    if (!u || !sameReproductiveSex(byId(u.partners[0]), byId(u.partners[1]))) block(t('Bu seçim yalnızca aynı cinsiyetten iki eşin çocuğu için yapılabilir.'));
    if (partnerId && !u.partners.includes(partnerId)) block(t('Seçilen kişi bu çocuğun çizili ebeveynlerinden biri değil.'));
    const rest = (rel.ownGamete || []).filter((e) => e.childId !== childId);
    rel.ownGamete = partnerId ? [...rest, { childId, partnerId }] : rest;
    // an identical co-twin's own entry goes too: finalize gives them this one
    const group = (rel.multiples || []).find((m) => m.zygosity === 'monozygotic' && m.children.includes(childId));
    if (group) rel.ownGamete = rel.ownGamete.filter((e) => e.childId === childId || !group.children.includes(e.childId));
    if (!rel.ownGamete.length) delete rel.ownGamete;
  });
}

/** Take a donor or carrier away from a child; a person added only for it goes too, unless something was written about them. */
export function removeReproductiveLink(doc, childId, personId) {
  return commit(doc, (d) => {
    const g = d.graph;
    // twins sharing the link lose it together (the rule in validate.js REPRO_TWINS)
    const rel = g.parentChildRelationships.find((r) => r.children.includes(childId));
    const group = (rel?.multiples || []).find((m) => m.children.includes(childId));
    const together = new Set(group ? group.children : [childId]);
    g.reproductiveLinks = (g.reproductiveLinks || []).filter((l) => !(together.has(l.childId) && l.personId === personId));
    const p = g.individuals.find((i) => i.id === personId);
    const stillLinked = g.reproductiveLinks.some((l) => l.personId === personId);
    if (p && p.relation === ART_DONOR_RELATION && !stillLinked && !hasClinicalData(p)) draftRemovePerson(d, personId);
  });
}

export function removeSocialParentLink(doc, childId, unionId) {
  return commit(doc, (d) => {
    d.graph.socialParentLinks = (d.graph.socialParentLinks || []).filter((l) => !(l.childId === childId && l.unionId === unionId));
  });
}

// ── several people in one symbol (model.js isGroup; clinician decisions 2026-11-01) ──

const GROUP_ONE_BY_ONE = tk('Bu sembol birden çok kişiyi gösterir; bulgu, eş, çocuk ya da proband bilgisi girmek için kişiler önce “Tek tek ayır” ile ayrı ayrı çizilmelidir.');
const GROUP_COUNT_HINT = t('Kişi sayısı 2 ile {GROUP_MAX} arasında olmalıdır; sayı bilinmiyorsa “n” yazılabilir.', { GROUP_MAX });
const GROUP_LABEL = { male: tk('Erkek kardeşler'), female: tk('Kız kardeşler'), unknown: tk('Kardeşler') };

/** "3", " 12 ", "n", "N" → 3, 12, 'n'; anything else → null. */
export function parseGroupCount(text) {
  const s = String(text ?? '').trim().toLocaleLowerCase('tr');
  if (s === 'n') return 'n';
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  return validGroupCount(n) ? n : null;
}

/** The number in a group's symbol; 1, null or '' makes it one person again. */
export function setGroupCount(doc, id, count) {
  return commit(doc, (d) => {
    const p = d.graph.individuals.find((i) => i.id === id);
    if (!p) block(t('Kişi çizimde bulunamadı.'));
    if (count === 1 || count === null || count === '') { delete p.count; return undefined; }
    if (!validGroupCount(count)) block(GROUP_COUNT_HINT);
    const g = d.graph;
    const hasSocial = (g.socialParentLinks || []).some((l) => l.childId === id || l.personId === id);
    const hasRepro = (g.reproductiveLinks || []).some((l) => l.childId === id || l.personId === id);
    if (p.placeholder || hasSocial || hasRepro || (indexGraph(g).unionsOf.get(id) || []).length || GROUP_FORBIDDEN.some((f) => p[f]) || (p.conditions || []).length) {
      block(t('Eşi, çocuğu, bulgusu ya da herhangi bir işareti bulunan kişi sayılı sembole dönüştürülemez.'));
    }
    p.count = count;
  });
}

/**
 * "Tek tek ayır": a group of a known number becomes that many people of its
 * sex, in its place among the siblings; the group keeps its id as the first
 * of them (ids are never moved to someone else, never reused).
 */
export function splitGroup(doc, id) {
  return commit(doc, (d) => {
    const p = d.graph.individuals.find((i) => i.id === id);
    if (!p || !isGroup(p)) block(t('Bu sembol birden çok kişiyi göstermiyor.'));
    if (p.count === 'n') block(t('Kişi sayısı bilinmiyor (“n”); kişileri ayırmak için önce sayının girilmesi gerekir.'));
    const n = p.count;
    delete p.count;
    p.label = p.sex === 'male' ? 'Cocuk (E)' : p.sex === 'female' ? 'Cocuk (K)' : 'Cocuk';
    const rel = d.graph.parentChildRelationships.find((r) => r.children.includes(id));
    const created = [];
    for (let k = 1; k < n; k++) {
      const childId = `de_ch_${editNumber(d)}`;
      draftAddPerson(d, { id: childId, sex: p.sex, generation: p.generation, relation: p.relation, label: p.label });
      created.push(childId);
    }
    if (rel) {
      const at = rel.children.indexOf(id);
      rel.children.splice(at + 1, 0, ...created);
    }
    return { created: { childIds: [id, ...created] } };
  });
}

/**
 * "Tek sembolde birleştir" — the reverse of "Tek tek ayır": siblings of the
 * same parents, with no partner, finding, mark, age or name, become one
 * symbol with their number inside (a known number + "n" is "n"; mixed sex is
 * a diamond). The first of them in birth order keeps its id and place; the
 * others' ids are retired. Notes are kept, one under another.
 */
export function mergeIntoGroup(doc, ids) {
  return commit(doc, (d) => {
    const g = d.graph;
    const idx = indexGraph(g);
    const people = [...new Set(ids)].map((id) => idx.byId.get(id));
    if (people.length < 2 || people.some((p) => !p)) block(t('Birleştirmek için en az iki kardeş seçilmelidir.'));
    const parents = new Set(people.map((p) => idx.bioParentUnion.get(p.id)));
    if (parents.size !== 1 || parents.has(undefined)) block(t('Yalnızca aynı anne-babanın çocukları tek sembolde birleştirilebilir.'));
    const rel = g.parentChildRelationships.find((r) => r.unionId === [...parents][0]);
    for (const p of people) {
      if (p.placeholder || (idx.unionsOf.get(p.id) || []).length) block(t('Eşi ya da çocuğu bulunan kişi birleştirilemez.'));
      if (GROUP_FORBIDDEN.some((f) => p[f]) || (p.conditions || []).length) block(t('Bulgu, taşıyıcılık, ölüm, genetik test, proband ya da danışan işareti bulunan kişi birleştirilemez.'));
      if (MERGE_LOSES.some((f) => p[f] !== undefined && p[f] !== null && p[f] !== '')) block(t('Yaşı, doğum tarihi ya da adı girilmiş kişi birleştirilemez; bu bilgiler tek bir sembolde gösterilemez.'));
      if ((rel.multiples || []).some((m) => m.children.includes(p.id))) block(t('İkiz ya da üçüz grubundaki bir kişi birleştirilemez.'));
      if ((g.socialParentLinks || []).some((l) => l.childId === p.id)) block(t('Evlat edinilmiş ya da koruyucu aile yanında yaşayan kişi birleştirilemez.'));
    }
    const order = new Map(rel.children.map((c, k) => [c, k]));
    people.sort((a, b) => order.get(a.id) - order.get(b.id));
    const counts = people.map((p) => (isGroup(p) ? p.count : 1));
    const count = counts.includes('n') ? 'n' : counts.reduce((a, b) => a + b, 0);
    if (!validGroupCount(count)) block(GROUP_COUNT_HINT);
    const sexes = new Set(people.map((p) => p.sex || 'unknown'));
    const sex = sexes.size === 1 ? [...sexes][0] : 'unknown';
    const [kept, ...rest] = people;
    const notes = people.map((p) => (p.notes || '').trim()).filter(Boolean);
    for (const p of rest) draftRemovePerson(d, p.id);
    Object.assign(kept, { count, sex, label: GROUP_LABEL[sex] });
    if (notes.length) kept.notes = notes.join('\n');
    return { created: { groupId: kept.id } };
  });
}
const MERGE_LOSES = ['age', 'birthDate', 'displayLabel', 'ageAtDeath', 'causeOfDeath', 'geneticNote', 'gestationWeeks', 'lmp'];
