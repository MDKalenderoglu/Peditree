/**
 * validate.js — structural invariants of a schema v2 document
 * (docs/PEDITREE_DATA_MODEL_V2.md §2.3). Every graph operation runs this
 * before and after the mutation and refuses any change that introduces a
 * new error, so the stored graph can never become structurally invalid
 * through the editor.
 *
 * Issues: { severity: 'error' | 'warning', code, message (Turkish), ids }
 */
import { auditPedigreeGraph } from '../utils/graphIntegrity';
import { SOCIAL_LINK_KINDS, SEX_AT_BIRTH, CARRIER_BASES, indexGraph, isGroup, validGroupCount, GROUP_FORBIDDEN, GROUP_MAX, isPregnancy, ancestorsOf, PREGNANCY_FIELDS, REPRO_ROLES, EGG_SOURCE, CARRIER_ROLES, ART_DONOR_RELATION, sameReproductiveSex } from './model';

const FLAG_FIELDS = ['affected', 'carrier', 'presymptomatic', 'recordsReviewed', 'deceased', 'proband', 'consultand', 'adoptedOut', 'placeholder', ...PREGNANCY_FIELDS];
const FINDING_STATUSES = ['affected', 'carrier', 'unknown'];
import { multiplesWarnings } from './multiples';
import { t } from '../i18n';

export function validateGraphStructure(graph, { retired = [] } = {}) {
  const out = [];
  const err = (code, message, ids = []) => out.push({ severity: 'error', code, message, ids });
  const idx = indexGraph(graph);
  const retiredSet = new Set(retired);

  for (const ind of graph.individuals) {
    if (retiredSet.has(ind.id)) err('RETIRED_ID_REUSED', t('Daha önce kullanılmış ve kaldırılmış bir kimlik yeniden kullanılmış: {id}', { id: ind.id }), [ind.id]);
  }

  const pairKeys = new Set();
  for (const u of graph.unions) {
    const [a, b] = u.partners || [];
    const key = [a, b].sort().join('|');
    if (a && b && a !== b && pairKeys.has(key)) err('DUPLICATE_PARTNERSHIP', t('Aynı iki kişi için ikinci bir çift kaydı bulunuyor ({id}).', { id: u.id }), [u.id]);
    pairKeys.add(key);
    for (const p of [a, b]) {
      if (p && idx.bioParentUnion.get(p) === u.id) err('CHILD_IS_OWN_PARENT', t('Bir kişi kendi ebeveynlerinin oluşturduğu çiftin eşi olamaz ({p}).', { p }), [p, u.id]);
    }
  }

  // Codex audit 2026-11-01: rules that only the menus enforced
  // — siblings are never partners (CLAUDE.md rule 3), whatever flag is set
  for (const u of graph.unions) {
    const [a, b] = u.partners || [];
    const pa = idx.bioParentUnion.get(a);
    if (pa && pa === idx.bioParentUnion.get(b)) err('SIBLING_PARTNERS', t('Kardeşler eş olamaz.'), [a, b, u.id]);
  }
  // — a pregnancy outcome is never a partner or a parent: the operations
  //   refuse it (ops.js); an older file that has one opens with a warning
  //   (an early version's stress pedigrees do), so nothing is lost
  for (const ind of graph.individuals) {
    if (isPregnancy(ind) && (idx.unionsOf.get(ind.id) || []).length) out.push({ severity: 'warning', code: 'PREGNANCY_PARTNER', message: t('Bir gebelik sonucu (düşük, ölü doğum, süren gebelik, sonlandırma, dış gebelik) için eş ya da çocuk çizilmiş; bu kaydın türünün ya da ilişkisinin kontrol edilmesi gerekir.'), ids: [ind.id] });
  }
  // — clinical fields hold only what they mean
  for (const ind of graph.individuals) {
    if (!['male', 'female', 'unknown'].includes(ind.sex)) err('FIELD_SEX', t('Bir kişinin cinsiyeti okunamadı (“{v0}”).', { v0: String(ind.sex) }), [ind.id]);
    const notFlag = FLAG_FIELDS.filter((f) => ind[f] !== undefined && ind[f] !== null && typeof ind[f] !== 'boolean');
    if (notFlag.length) err('FIELD_FLAG', t('Bir kişinin “{v0}” alanı evet ya da hayır olarak girilmemiş.', { v0: notFlag[0] }), [ind.id]);
    if (PREGNANCY_FIELDS.filter((f) => ind[f] === true).length > 1) err('PREGNANCY_KIND_MULTIPLE', t('Bir gebelik sonucu aynı anda iki türde işaretlenmiş (örneğin hem düşük hem ölü doğum).'), [ind.id]);
    if (ind.sexAtBirth !== undefined && !SEX_AT_BIRTH.includes(ind.sexAtBirth)) err('FIELD_SEX_AT_BIRTH', t('Bir kişinin doğumda atanan cinsiyeti okunamadı (“{v0}”).', { v0: String(ind.sexAtBirth) }), [ind.id]);
    if (ind.carrierBasis !== undefined && !CARRIER_BASES.includes(ind.carrierBasis)) err('FIELD_CARRIER_BASIS', t('Bir kişinin taşıyıcılık dayanağı okunamadı (“{v0}”).', { v0: String(ind.carrierBasis) }), [ind.id]);
    if (ind.lmp !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(ind.lmp))) err('FIELD_LMP', t('Bir gebeliğin son adet tarihi okunamadı (“{v0}”).', { v0: String(ind.lmp) }), [ind.id]);
    if (ind.presymptomatic && ind.affected) out.push({ severity: 'warning', code: 'PRESYMPTOMATIC_AFFECTED', message: t('Bir kişi hem etkilenmiş hem de presemptomatik olarak işaretlenmiş; işaretlerden birinin kaldırılması gerekir.'), ids: [ind.id] });
    if (ind.conditions !== undefined && !Array.isArray(ind.conditions)) err('FIELD_CONDITIONS', t('Bir kişinin bulgu kaydı geçerli bir liste değil.'), [ind.id]);
    for (const c of Array.isArray(ind.conditions) ? ind.conditions : []) {
      // a finding without a status comes from an older record and is kept as it is
      if (c && c.basis !== undefined && !CARRIER_BASES.includes(c.basis)) err('FIELD_CARRIER_BASIS', t('Bir kişinin taşıyıcılık dayanağı okunamadı (“{v0}”).', { v0: String(c.basis) }), [ind.id]);
      if (!c || typeof c.label !== 'string' || !c.label.trim() || (c.status !== undefined && !FINDING_STATUSES.includes(c.status))) {
        err('FIELD_FINDING', t('Bir kişinin bulgusu okunamadı ({name}, durum “{status}”).', { name: c && typeof c.label === 'string' ? `"${c.label}"` : t('adsız'), status: c && String(c.status) }), [ind.id]);
      }
    }
  }

  // Ancestry cycle: following biological parent links upward must never
  // return to the start (DM-10).
  const state = new Map(); // id -> 1 visiting, 2 done
  const parentsOf = (id) => {
    const uid = idx.bioParentUnion.get(id);
    return uid ? (idx.unionById.get(uid)?.partners || []) : [];
  };
  const visit = (id, path) => {
    state.set(id, 1);
    for (const p of parentsOf(id)) {
      if (state.get(p) === 1) {
        err('ANCESTRY_CYCLE', t('Soy döngüsü: bir kişi kendi atası olamaz ({v0}).', { v0: [...path, p].join(' → ') }), [id, p]);
        continue;
      }
      if (!state.has(p)) visit(p, [...path, p]);
    }
    state.set(id, 2);
  };
  for (const ind of graph.individuals) if (!state.has(ind.id)) visit(ind.id, [ind.id]);

  // several people in one symbol (model.js isGroup): a number and a sex only
  for (const ind of graph.individuals) {
    if (!isGroup(ind)) continue;
    if (!validGroupCount(ind.count)) err('GROUP_COUNT', t('Sembol içindeki sayı 2 ile {GROUP_MAX} arasında bir tam sayı ya da “n” olmalıdır ({id}).', { GROUP_MAX, id: ind.id }), [ind.id]);
    if (idx.unionsOf.get(ind.id)?.length) err('GROUP_PARTNER', t('Birden çok kişiyi gösteren bir sembol eş olamaz; önce kişilerin “Tek tek ayır” ile ayrılması gerekir.'), [ind.id]);
    const marked = GROUP_FORBIDDEN.filter((f) => ind[f]);
    if (marked.length || (ind.conditions || []).length) err('GROUP_CLINICAL', t('Birden çok kişiyi gösteren bir sembolde bulgu, taşıyıcılık, ölüm, genetik test, proband ya da danışan işareti bulunamaz; kişiler “Tek tek ayır” ile ayrı ayrı çizilmelidir.'), [ind.id]);
  }
  // adoption (model.js adoptionOf): one adoptive family; "adopted out" needs drawn parents and no adoptive family
  const adoptive = new Map();
  for (const l of graph.socialParentLinks || []) {
    if (l.kind !== 'adoptive') continue;
    const targetId = l.unionId || l.personId;
    if (adoptive.has(l.childId)) err('ADOPTION_MULTIPLE', t('Bir kişinin en fazla bir evlat edinen ailesi olabilir.'), [l.childId]);
    adoptive.set(l.childId, targetId);
    const parents = l.unionId ? (idx.unionById.get(l.unionId)?.partners || []) : (l.personId ? [l.personId] : []);
    if (parents.some((p) => ancestorsOf(graph, p, idx).has(l.childId))) err('ADOPTION_BY_DESCENDANT', t('Bir kişi kendi soyundan gelen biri tarafından evlat edinilemez.'), [l.childId, targetId]);
    const child = idx.byId.get(l.childId);
    if (child && (isPregnancy(child) || child.placeholder)) err('ADOPTION_KIND', t('Gebelik ya da belirtilmemiş ebeveyn evlat edinilmiş olarak işaretlenemez.'), [l.childId]);
  }
  for (const ind of graph.individuals) {
    if (!ind.adoptedOut) continue;
    if (!idx.bioParentUnion.has(ind.id)) err('ADOPTED_OUT_NO_PARENTS', t('Evlat verilen kişinin biyolojik ebeveynlerinin çizimde yer alması gerekir.'), [ind.id]);
    if (adoptive.has(ind.id)) err('ADOPTED_OUT_AND_IN', t('Evlat verilen kişinin evlat edinen ailesi çizimde yer alıyorsa “Evlat verildi” yerine bu aile seçilmelidir.'), [ind.id]);
    if (isPregnancy(ind) || ind.placeholder) err('ADOPTION_KIND', t('Gebelik ya da belirtilmemiş ebeveyn evlat edinilmiş olarak işaretlenemez.'), [ind.id]);
  }

  // the biological child of two partners of the same reproductive sex (clinician decision 2026-11-10;
  // NSGC 2022): the missing gamete comes from a donor — a sperm donor for two women, an egg donor or a
  // surrogate for two men; otherwise the child is adopted (a social link, not checked here). Partners whose
  // sex assigned at birth differs (AMAB / AFAB) can be the biological parents themselves. A pregnancy
  // outcome is not asked for its donor.
  for (const rel of graph.parentChildRelationships || []) {
    const u = idx.unionById.get(rel.unionId);
    if (!u) continue;
    const both = sameReproductiveSex(idx.byId.get(u.partners[0]), idx.byId.get(u.partners[1]));
    if (!both) continue;
    for (const c of rel.children) {
      const child = idx.byId.get(c);
      if (!child || isPregnancy(child)) continue;
      const roles = (graph.reproductiveLinks || []).filter((l) => l.childId === c).map((l) => l.role);
      const ok = both === 'female' ? roles.includes('sperm_donor') : roles.some((r) => EGG_SOURCE.includes(r));
      if (!ok) err('SAME_SEX_CHILD_DONOR', both === 'female'
        ? t('İki kadın eşin biyolojik çocuğu için bir sperm donörü gerekir; çocuk evlat edinilmiş olarak da eklenebilir.')
        : t('İki erkek eşin biyolojik çocuğu için bir yumurta donörü ya da taşıyıcı anne gerekir; çocuk evlat edinilmiş olarak da eklenebilir.'), [c, u.id]);
    }
  }

  // assisted reproduction (model.js REPRO_ROLES; NSGC 2022/2025 Figure 5)
  const repro = graph.reproductiveLinks || [];
  const seenRepro = new Set();
  for (const l of repro) {
    const ids = [l.childId, l.personId];
    const child = idx.byId.get(l.childId), person = idx.byId.get(l.personId);
    if (!child || !person) { err('REPRO_MISSING', t('Yardımcı üreme kaydındaki çocuk ya da kişi çizimde bulunamadı.'), ids); continue; }
    if (!REPRO_ROLES.includes(l.role)) { err('REPRO_ROLE', t('Bilinmeyen yardımcı üreme rolü: {role}.', { role: l.role }), ids); continue; }
    const key = `${l.childId}|${l.personId}`;
    if (seenRepro.has(key)) err('REPRO_DUPLICATE', t('Aynı kişi aynı çocuk için iki kez kaydedilmiş.'), ids);
    seenRepro.add(key);
    const uid = idx.bioParentUnion.get(l.childId);
    if (!uid) err('REPRO_NO_PARENTS', t('Yardımcı üremeyle doğan çocuğun anne ve babasının (ya da tek ebeveyninin) çizimde yer alması gerekir.'), ids);
    else if ((idx.unionById.get(uid)?.partners || []).includes(l.personId)) err('REPRO_IS_PARENT', t('Donör ya da taşıyıcı, çocuğun çizilmiş ebeveynlerinden biri olamaz.'), ids);
    if (l.personId === l.childId || ancestorsOf(graph, l.personId, idx).has(l.childId)) err('REPRO_DESCENDANT', t('Bir kişi kendi soyundan gelen birinin donörü ya da taşıyıcısı olamaz.'), ids);
    const wants = l.role === 'sperm_donor' ? 'male' : 'female';
    if (person.sex !== wants) err('REPRO_SEX', l.role === 'sperm_donor' ? t('Sperm donörü erkek olmalıdır.') : t('Yumurta donörü, gestasyonel taşıyıcı ve taşıyıcı anne kadın olmalıdır.'), ids);
    if (isPregnancy(person) || person.placeholder || isGroup(person)) err('REPRO_KIND', t('Gebelik, belirtilmemiş ebeveyn ya da sayılı sembol donör veya taşıyıcı olamaz.'), ids);
    if (isGroup(child)) err('REPRO_KIND', t('Sayılı bir sembol için yardımcı üreme işaretlenemez; önce kişilerin “Tek tek ayır” ile ayrılması gerekir.'), ids);
  }
  const byChild = new Map();
  for (const l of repro) { if (!byChild.has(l.childId)) byChild.set(l.childId, []); byChild.get(l.childId).push(l.role); }
  for (const [childId, roles] of byChild) {
    const n = (list) => roles.filter((r) => list.includes(r)).length;
    if (n(['sperm_donor']) > 1) err('REPRO_SLOT', t('Bir çocuğun en fazla bir sperm donörü olabilir.'), [childId]);
    if (n(EGG_SOURCE) > 1) err('REPRO_SLOT', t('Bir çocuğun yumurtası tek bir kişiden gelir: yumurta donörü ya da taşıyıcı anne; ikisi birden olamaz.'), [childId]);
    if (n(CARRIER_ROLES) > 1) err('REPRO_SLOT', t('Bir gebeliği tek bir kişi taşır: gestasyonel taşıyıcı ya da taşıyıcı anne; ikisi birden olamaz.'), [childId]);
  }
  // twins (multiples.js): one pregnancy has one carrier; identical (MZ) twins share their genetic parents too
  const rolesOf = (id, list) => repro.filter((l) => l.childId === id && list.includes(l.role)).map((l) => `${l.role}:${l.personId}`).sort().join(',');
  for (const rel of graph.parentChildRelationships) {
    for (const m of rel.multiples || []) {
      const [first, ...rest] = m.children;
      const shared = m.zygosity === 'monozygotic' ? ['sperm_donor', ...EGG_SOURCE, ...CARRIER_ROLES] : CARRIER_ROLES;
      if (rest.some((c) => rolesOf(c, shared) !== rolesOf(first, shared))) {
        err('REPRO_TWINS', m.zygosity === 'monozygotic'
          ? t('Tek yumurta ikizlerinin donörleri ve taşıyıcısı aynı olmalıdır.')
          : t('Aynı gebelikten doğan ikizler aynı kişi tarafından taşınır.'), m.children);
      }
    }
  }

  // a donor or carrier added through the panel has no family of their own (clinician decision 2026-11-01)
  for (const ind of graph.individuals) {
    if (ind.relation !== ART_DONOR_RELATION) continue;
    if (idx.bioParentUnion.has(ind.id) || (idx.unionsOf.get(ind.id) || []).length) err('REPRO_DONOR_FAMILY', t('Donörün ya da taşıyıcının ailesi çizilmez; aile öyküsü not ve bulgu olarak girilebilir.'), [ind.id]);
  }

  // the consultand (model.js): at most one, a born person
  const consultands = graph.individuals.filter((i) => i.consultand);
  if (consultands.length > 1) err('CONSULTAND_MULTIPLE', t('Pedigride birden fazla danışan işaretlenmiş; bir pedigride en fazla bir danışan bulunabilir.'), consultands.map((i) => i.id));
  for (const c of consultands) {
    if (c.placeholder || isPregnancy(c)) err('CONSULTAND_KIND', t('Danışan bir gebelik ya da belirtilmemiş ebeveyn olamaz.'), [c.id]);
  }
  for (const rel of graph.parentChildRelationships) {
    for (const m of rel.multiples || []) {
      if (m.children.some((c) => isGroup(idx.byId.get(c)))) err('GROUP_MULTIPLE', t('Birden çok kişiyi gösteren bir sembol ikiz ya da üçüz grubunda yer alamaz.'), m.children);
    }
  }

  const seenLink = new Set();
  for (const l of graph.socialParentLinks || []) {
    const targetId = l.unionId || l.personId;
    const ids = [l.childId, targetId].filter(Boolean);
    if (!idx.byId.has(l.childId)) err('SOCIAL_LINK_MISSING_CHILD', t('Sosyal ebeveynlik kaydındaki çocuk çizimde bulunamadı ({childId}).', { childId: l.childId }), ids);
    if (!SOCIAL_LINK_KINDS.includes(l.kind)) err('SOCIAL_LINK_KIND', t('Bilinmeyen sosyal ebeveynlik türü: {kind}.', { kind: l.kind }), ids);
    if (l.unionId) {
      if (!idx.unionById.has(l.unionId)) err('SOCIAL_LINK_MISSING_UNION', t('Sosyal ebeveynlik kaydındaki çift çizimde bulunamadı ({unionId}).', { unionId: l.unionId }), ids);
      if (idx.bioParentUnion.get(l.childId) === l.unionId) err('SOCIAL_LINK_DUPLICATES_BIOLOGICAL', t('Aynı çift hem biyolojik hem de sosyal ebeveyn olarak bağlanmış.'), ids);
      if ((idx.unionById.get(l.unionId)?.partners || []).includes(l.childId)) err('CHILD_IS_OWN_PARENT', t('Bir kişi kendi sosyal ebeveynlerinin oluşturduğu çiftin eşi olamaz ({childId}).', { childId: l.childId }), ids);
    } else if (l.personId) {
      const parent = idx.byId.get(l.personId);
      if (!parent) err('SOCIAL_LINK_MISSING_PERSON', t('Sosyal ebeveynlik kaydındaki kişi çizimde bulunamadı ({personId}).', { personId: l.personId }), ids);
      else if (parent.placeholder || isPregnancy(parent) || isGroup(parent)) err('ADOPTION_KIND', t('Gebelik, belirtilmemiş ebeveyn ya da sayılı sembol evlat edinen olarak seçilemez.'), ids);
      if (l.personId === l.childId) err('CHILD_IS_OWN_PARENT', t('Bir kişi kendisini evlat edinemez.'), ids);
      const bioUid = idx.bioParentUnion.get(l.childId);
      if (bioUid && (idx.unionById.get(bioUid)?.partners || []).includes(l.personId)) {
        err('SOCIAL_LINK_DUPLICATES_BIOLOGICAL', t('Evlat edinen kişi, çocuğun kendi biyolojik ebeveyni olamaz.'), ids);
      }
      if (!bioUid) err('ADOPTED_SINGLE_NO_PARENTS', t('Tek kişiye evlat verilme için çocuğun biyolojik ebeveynlerinin çizimde yer alması gerekir.'), ids);
    } else {
      err('SOCIAL_LINK_MISSING_UNION', t('Sosyal ebeveynlik kaydındaki çift çizimde bulunamadı ({unionId}).', { unionId: String(l.unionId) }), ids);
    }
    const key = l.unionId ? `${l.childId}|${l.unionId}` : `${l.childId}|p:${l.personId}`;
    if (seenLink.has(key)) err('SOCIAL_LINK_DUPLICATE', t('Aynı sosyal ebeveynlik kaydı iki kez girilmiş.'), ids);
    seenLink.add(key);
  }
  return out;
}

/** Structural invariants + the existing semantic graph audit. */
export function validateDocument(doc) {
  const g = doc.graph;
  return [
    ...validateGraphStructure(g, { retired: doc.ids?.retired || [] }),
    ...auditPedigreeGraph(g),
    ...multiplesWarnings(g),
  ];
}

export const errorsOf = (issues) => issues.filter((i) => i.severity === 'error');
