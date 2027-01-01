/**
 * plans.js — pure, read-only feasibility checks for relationship mutations
 * ("can this person be deleted / partnered / given parents / a sibling?").
 * Shared by the store (v1) and the graph operations (src/graph/ops.js).
 * Moved verbatim from usePedigreeStore.js (which re-exports them) so graph
 * code can use them without instantiating the store.
 */
import { isPregnancy, isGroup, cloneGraph, indexGraph, ancestorsOf, ART_DONOR_RELATION, sameReproductiveSex, EGG_SOURCE } from './model';
import { reconcileGenerations } from './reconcileGenerations';
import { t, tk } from '../i18n';

/**
 * Pure, read-only check for whether `targetId` can be safely deleted via
 * direct graph edits, and (if so) the full transitive cascade of graphEdits
 * entries + individual IDs that removal must take with it.
 *
 * Only individuals that originated from a direct graph edit (an addSpouse's
 * `spouseId`, or an addChild's `childId`) can be deleted at all in v0.3a.1.
 * This app's wizard-driven core individuals (mother, father, siblings,
 * proband, collateral relatives, ...) are derived from wizard *counts*, not
 * freestanding graph nodes — there is no safe single-node "delete" for them
 * without the wizard/graph dependency inversion CLAUDE.md already flags as
 * future work. Attempting to delete one would either silently resurrect on
 * the next rebuild (the wizard count that produced it is unchanged) or
 * require mutating wizard counts as a side effect of "delete", which is a
 * confusing, easy-to-get-wrong UX this hotfix deliberately does not attempt.
 *
 * Exported for direct unit testing.
 *
 * @returns {{ ok: boolean, reason?: string, cascadeIndividualIds?: string[], cascadeUnionIds?: string[], cascadeEditIndices?: number[] }}
 */
export function computeDeletionPlan(wizardData, pedigreeData, targetId) {
  return computeDeletionPlanFor(pedigreeData, targetId);
}

export function computeDeletionPlanFor(pedigreeData, targetId) {
  const individuals = pedigreeData.individuals || [];
  const unions = pedigreeData.unions || [];
  const pcrs = pedigreeData.parentChildRelationships || [];

  const targetInd = individuals.find(i => i.id === targetId);
  if (!targetInd) {
    return { ok: false, reason: t('Kişi çizimde bulunamadı.') };
  }

  // v0.3a.2: deletion is no longer restricted to direct-edit individuals —
  // per spec, the user must be able to correct any mistake they made,
  // including a wizard-derived individual, once they've explicitly selected
  // and confirmed it. The one deliberate remaining restriction is the
  // proband: rather than silently leaving the pedigree with zero probands
  // as a side effect of an unrelated delete, this blocks and asks the user
  // to reassign proband first — the safer of the two choices the spec
  // explicitly allows, and consistent with how setProband/clearProband
  // already treat "no proband" as an action the user takes deliberately,
  // not a side effect.
  if (targetInd.proband) {
    return {
      ok: false,
      reason: t('Proband silinemez. Önce başka bir kişinin proband olarak işaretlenmesi gerekir.'),
    };
  }
  if (targetInd.placeholder) {
    return {
      ok: false,
      reason: t('Belirtilmemiş ebeveyn tek başına silinemez; diğer ebeveyn silindiğinde bu çift de kaldırılır.'),
    };
  }

  // Preview data for the confirmation dialog: which unions this person is a
  // partner in, and which children are affected. Children are never
  // deleted; while a union still has children and another partner it is
  // kept with an "unspecified parent" placeholder in the deleted person's
  // slot, so the children stay linked to the surviving parent (v0.5 Faz 2a,
  // DM-4 — see graphDeletion.js).
  const affectedUnionIds = unions.filter(u => (u.partners || []).includes(targetId)).map(u => u.id);
  const affectedChildIds = [...new Set(
    pcrs
      .filter(rel => affectedUnionIds.includes(rel.unionId))
      .flatMap(rel => rel.children)
      .filter(cid => cid !== targetId)
  )];

  return {
    ok: true,
    targetId,
    affectedUnionIds,
    affectedChildIds,
  };
}

/**
 * Pure, read-only check for whether two individuals can safely become
 * partners via a new union (v0.3a.1 multi-select "make partners" action).
 * Exported for direct unit testing.
 *
 * @returns {{ ok: boolean, reason?: string, crossGeneration?: boolean }}
 */
export function computeUnionCreationPlan(pedigreeData, id1, id2, opts = {}) {
  const individuals = pedigreeData.individuals || [];
  const unions = pedigreeData.unions || [];
  const pcrs = pedigreeData.parentChildRelationships || [];

  if (!id1 || !id2 || id1 === id2) {
    return { ok: false, reason: t('Bir kişi kendisiyle eşleştirilemez.') };
  }
  const ind1 = individuals.find(i => i.id === id1);
  const ind2 = individuals.find(i => i.id === id2);
  if (!ind1 || !ind2) {
    return { ok: false, reason: t('Kişilerden biri çizimde bulunamadı.') };
  }
  // a pregnancy outcome can have parents and siblings (a fetus may be the
  // proband), never a partner or children (clinician 2026-10-25)
  if (isPregnancy(ind1) || isPregnancy(ind2)) {
    return { ok: false, reason: t('Bir gebelik sonucu (düşük, ölü doğum gibi) bir kişiyle eş yapılamaz.') };
  }
  if (isGroup(ind1) || isGroup(ind2)) {
    return { ok: false, reason: t('Birden çok kişiyi gösteren bir sembol eş olamaz; önce kişilerin “Tek tek ayır” ile ayrılması gerekir.') };
  }

  // v0.5 Step 5A: a union/eş ilişkisi yalnızca kadın+erkek (karşı cinsiyet)
  // arasında kurulabilir. Cinsiyeti "bilinmiyor" olan bir birey union'a
  // sessizce sokulmaz — açık bir red (explicit validation failure) döner,
  // ta ki birey için cinsiyet netleştirilene kadar. Bu, aynı-cinsiyet
  // ve belirsiz-cinsiyet union'ların manuel QA'da tespit edilen klinik
  // olarak yanıltıcı çizimlerini (P0) önler.
  if (ind1.sex === 'unknown' || ind2.sex === 'unknown') {
    return {
      ok: false,
      reason: t('Cinsiyeti bilinmeyen bir kişi eş olarak bağlanamaz; ') +
        t('önce kişinin cinsiyetinin belirlenmesi gerekir.'),
    };
  }
  // same-sex partners: only when Ayarlar allows them (opts.allowSameSex; clinician decision 2026-11-10)
  if (ind1.sex === ind2.sex && !opts.allowSameSex) {
    return {
      ok: false,
      reason: t('Bu iki kişi aynı cinsiyettendir. Aynı cinsiyetten eşlere Ayarlar → Çizim → “Aynı cinsiyetten eşler” seçeneğiyle izin verilebilir.'),
    };
  }

  // v0.5 Step 5A: explicit parent-child union block. Doğrudan ebeveyn-çocuk
  // ilişkisi olan iki birey (biri diğerinin ebeveyn birliğinde partner)
  // hiçbir koşulda eş/union yapılamaz. Bu, cross-generation kontrolünün
  // (aşağıda) örtük olarak yakaladığı durumu da açıkça ve kendi mesajıyla
  // ifade eder.
  const isParentOf = (parentId, childId) => pcrs.some(rel =>
    rel.children.includes(childId) &&
    unions.find(u => u.id === rel.unionId)?.partners.includes(parentId)
  );
  if (isParentOf(id1, id2) || isParentOf(id2, id1)) {
    return {
      ok: false,
      reason: t('Aralarında doğrudan ebeveyn–çocuk ilişkisi bulunan kişiler eş yapılamaz.'),
    };
  }

  // Partners from different generations (e.g. uncle and niece, great-uncle
  // and great-niece) are allowed (clinician decisions 2026-10-24, and
  // 2026-11-11: any number of generations apart): each stays on their own
  // generation row and the relationship line steps down between the rows,
  // through a place kept free on every row in between. Never between an
  // ancestor and a descendant.
  let crossGeneration = false;
  if (typeof ind1.generation === 'number' && typeof ind2.generation === 'number' &&
      ind1.generation !== ind2.generation) {
    const ancestors = (id) => {
      const out = new Set();
      const stack = [id];
      while (stack.length) {
        const cur = stack.pop();
        const rel = pcrs.find(r => r.children.includes(cur));
        const u = rel && unions.find(x => x.id === rel.unionId);
        for (const p of (u ? u.partners : [])) if (!out.has(p)) { out.add(p); stack.push(p); }
      }
      return out;
    };
    if (ancestors(id1).has(id2) || ancestors(id2).has(id1)) {
      return { ok: false, reason: t('Bu iki kişi arasında doğrudan soy bağı bulunduğundan (örneğin dede ile torun) eş yapılamazlar.') };
    }
    crossGeneration = true;
  }

  const alreadyPartnered = unions.some(u => u.partners.includes(id1) && u.partners.includes(id2));
  if (alreadyPartnered) {
    return { ok: false, reason: t('Bu iki kişi zaten eştir.') };
  }

  const childToUnion = {};
  pcrs.forEach(rel => rel.children.forEach(cid => { childToUnion[cid] = rel.unionId; }));
  const sameParentUnion = childToUnion[id1] && childToUnion[id1] === childToUnion[id2];
  if (sameParentUnion) {
    return {
      ok: false,
      reason: t('Bu iki kişi kardeştir; kardeşler eş yapılamaz.'),
    };
  }

  return crossGeneration ? { ok: true, crossGeneration } : { ok: true };
}

/**
 * Pure, read-only check for whether two individuals can safely become
 * siblings via `addCustomConsanguinity` (v0.3a.1 "make siblings" action —
 * this store action name predates this hotfix and is legacy naming, but
 * the operation it performs is a genuine biological parent-child link, not
 * a consanguinity-flag shortcut; see the docblock on `addCustomConsanguinity`
 * below and `pedigreeBuilderFromWizard.js` stage 10a).
 *
 * Mirrors the exact cases `pedigreeBuilderFromWizard.js` stage 10a handles:
 *   - already siblings (same parent union)      → ok, no-op
 *   - exactly one has an existing parent union   → ok, attaches the other
 *   - neither has a parent union                 → ok, fabricates one shared
 *                                                    parent union (two new
 *                                                    "Ortak Baba/Anne" nodes)
 *   - BOTH already have DIFFERENT parent unions   → NOT SAFE. The builder
 *     cannot merge two existing parent unions without breaking the
 *     single-parent-union invariant (`childToUnionMap`), so stage 10a
 *     silently does nothing in this case today. Silently doing nothing is
 *     itself a hazard (the clinician clicks "Kardeş Yap," sees no error,
 *     and may believe it worked) — this plan surfaces that case as
 *     `ok: false` so the UI can disable/explain it instead of silently
 *     no-op'ing.
 *
 * Exported for direct unit testing.
 *
 * @returns {{ ok: boolean, reason?: string }}
 */
export function computeSiblingCreationPlan(pedigreeData, id1, id2) {
  const individuals = pedigreeData.individuals || [];
  const unions = pedigreeData.unions || [];

  if (!id1 || !id2 || id1 === id2) {
    return { ok: false, reason: t('Bir kişi kendisiyle kardeş yapılamaz.') };
  }
  const ind1 = individuals.find(i => i.id === id1);
  const ind2 = individuals.find(i => i.id === id2);
  if (!ind1 || !ind2) {
    return { ok: false, reason: t('Kişilerden biri çizimde bulunamadı.') };
  }
  if (ind1.placeholder || ind2.placeholder) {
    return { ok: false, reason: t('Belirtilmemiş ebeveyn kardeş olarak bağlanamaz.') };
  }
  if (ind1.relation === ART_DONOR_RELATION || ind2.relation === ART_DONOR_RELATION) {
    return { ok: false, reason: t('Donörün ya da taşıyıcının ailesi çizilmez; aile öyküsü not ve bulgu olarak girilebilir.') };
  }

  const alreadyPartnered = unions.some(u => u.partners.includes(id1) && u.partners.includes(id2));
  if (alreadyPartnered) {
    return { ok: false, reason: t('Bu iki kişi eştir; aynı zamanda kardeş yapılamazlar.') };
  }

  const idx = indexGraph(pedigreeData);
  if (ancestorsOf(pedigreeData, id1, idx).has(id2) || ancestorsOf(pedigreeData, id2, idx).has(id1)) {
    return { ok: false, reason: t('Bu iki kişi arasında doğrudan soy bağı bulunduğundan kardeş yapılamazlar.') };
  }

  const p1Union = idx.bioParentUnion.get(id1);
  const p2Union = idx.bioParentUnion.get(id2);

  if (p1Union && p2Union && p1Union === p2Union) {
    return { ok: true, action: 'noop', reason: t('Bu iki kişi zaten kardeştir.') };
  }
  if (p1Union && p2Union && p1Union !== p2Union) {
    // Two distinct existing biological parent unions cannot be merged without
    // violating the single-biological-parent-union invariant.
    return {
      ok: false,
      reason: t('İki kişinin de anne ve babası ayrı ayrı çizilmiş; bir kişinin yalnızca bir biyolojik anne ve babası olabilir. ') +
        t('Kardeşlerse, birinin çizili anne ve babası silindikten sonra kardeş yapılabilirler.'),
    };
  }

  // If attaching one person to the other's parent union, make sure that parent
  // union does not contain a descendant of the newly attached child (cycle),
  // nor violate the same-sex couple biological child donor rule.
  const targetUnionId = p1Union || p2Union;
  const joiningId = p1Union ? id2 : (p2Union ? id1 : null);
  if (targetUnionId && joiningId) {
    const targetUnion = idx.unionById.get(targetUnionId);
    const joining = idx.byId.get(joiningId);
    for (const pid of (targetUnion?.partners || [])) {
      if (pid === joiningId || ancestorsOf(pedigreeData, pid, idx).has(joiningId)) {
        return { ok: false, reason: t('Soy döngüsü: bir kişi kendi soyundan gelen birinin çocuğu olamaz.') };
      }
    }
    if ((pedigreeData.socialParentLinks || []).some(l => l.childId === joiningId && l.unionId === targetUnionId)) {
      return { ok: false, reason: t('Aynı çift hem biyolojik hem de sosyal ebeveyn olarak bağlanamaz.') };
    }
    const sameSex = targetUnion && sameReproductiveSex(idx.byId.get(targetUnion.partners[0]), idx.byId.get(targetUnion.partners[1]));
    if (sameSex && joining && !isPregnancy(joining)) {
      const roles = (pedigreeData.reproductiveLinks || []).filter(l => l.childId === joiningId).map(l => l.role);
      const hasDonor = sameSex === 'female' ? roles.includes('sperm_donor') : roles.some(r => EGG_SOURCE.includes(r));
      if (!hasDonor) {
        return {
          ok: false,
          reason: sameSex === 'female'
            ? t('İki kadın eşin biyolojik çocuğu için bir sperm donörü gerekir; çocuk evlat edinilmiş olarak da eklenebilir.')
            : t('İki erkek eşin biyolojik çocuğu için bir yumurta donörü ya da taşıyıcı anne gerekir; çocuk evlat edinilmiş olarak da eklenebilir.'),
        };
      }
    }
  }

  // Simulate the sibling link and check generation consistency. When the two
  // currently sit on different rows only because a connecting couple is a
  // cross-generation marriage (e.g. once-removed cousins), reconcileGenerations
  // resolves the cycle cleanly (clinician request 2026-12-23).
  const sim = cloneGraph(pedigreeData);
  if (targetUnionId && joiningId) {
    let rel = sim.parentChildRelationships.find(r => r.unionId === targetUnionId);
    if (!rel) { rel = { unionId: targetUnionId, children: [], orderPolicy: 'byAge' }; sim.parentChildRelationships.push(rel); }
    rel.children.push(joiningId);
  } else {
    const gen = Math.min(ind1.generation ?? 3, ind2.generation ?? 3) - 1;
    sim.individuals.push(
      { id: '__sim_cc_f', sex: 'male', generation: gen },
      { id: '__sim_cc_m', sex: 'female', generation: gen },
    );
    sim.unions.push({ id: '__sim_U_CC', partners: ['__sim_cc_f', '__sim_cc_m'] });
    sim.parentChildRelationships.push({ unionId: '__sim_U_CC', children: [id1, id2], orderPolicy: 'insertion' });
  }
  const rec = reconcileGenerations(sim, { apply: false });
  if (!rec.ok) {
    return {
      ok: false,
      reason: t('Bu iki kişi kardeş yapıldığında kuşak tutarsızlığı oluşuyor ve çözülemiyor.'),
    };
  }

  return {
    ok: true,
    action: targetUnionId ? 'attach' : 'fabricate',
    ...(rec.markedUnionIds.length ? { crossGenerationUnions: rec.markedUnionIds } : {}),
  };
}

/**
 * Pure, read-only check for linking an existing person `parentId` as a
 * biological parent of another existing person `childId` (clinician request
 * 2026-12-23). Supports attaching to `parentId`'s union, creating a partner +
 * union if `parentId` has none, or filling an unspecified-parent placeholder
 * on `childId`'s existing parent union, with cross-generation reconciliation.
 *
 * @returns {{ ok: boolean, reason?: string, action?: string, unionId?: string, placeholderId?: string, needsUnionChoice?: boolean, unionIds?: string[], crossGenerationUnions?: string[] }}
 */
export function computeParentChildLinkPlan(pedigreeData, parentId, childId, opts = {}) {
  const individuals = pedigreeData.individuals || [];
  const unions = pedigreeData.unions || [];

  if (!parentId || !childId || parentId === childId) {
    return { ok: false, reason: t('Bir kişi kendisinin ebeveyni olamaz.') };
  }
  const parent = individuals.find(i => i.id === parentId);
  const child = individuals.find(i => i.id === childId);
  if (!parent || !child) {
    return { ok: false, reason: t('Kişilerden biri çizimde bulunamadı.') };
  }
  if (parent.placeholder) {
    return { ok: false, reason: t('Belirtilmemiş ebeveyn doğrudan bağlanamaz.') };
  }
  if (isPregnancy(parent)) {
    return { ok: false, reason: t('Bir gebelik sonucunun (düşük, ölü doğum, süren gebelik, sonlandırma, dış gebelik) eşi ya da çocuğu bulunamaz.') };
  }
  if (isGroup(parent)) {
    return { ok: false, reason: t('Bu sembol birden çok kişiyi gösterir; bulgu, eş, çocuk ya da proband bilgisi girmek için kişiler önce “Tek tek ayır” ile ayrı ayrı çizilmelidir.') };
  }
  if (parent.relation === ART_DONOR_RELATION || child.relation === ART_DONOR_RELATION) {
    return { ok: false, reason: t('Donörün ya da taşıyıcının ailesi çizilmez; aile öyküsü not ve bulgu olarak girilebilir.') };
  }
  if (child.placeholder) {
    return { ok: false, reason: t('Belirtilmemiş ebeveyn çocuk olarak bağlanamaz.') };
  }

  const idx = indexGraph(pedigreeData);
  const childBioUid = idx.bioParentUnion.get(childId);
  const childBioUnion = childBioUid ? idx.unionById.get(childBioUid) : null;
  if (childBioUnion && childBioUnion.partners.includes(parentId)) {
    return { ok: true, action: 'noop', reason: t('Bu kişi zaten çocuğun biyolojik ebeveynidir.') };
  }
  if (unions.some(u => u.partners.includes(parentId) && u.partners.includes(childId))) {
    return { ok: false, reason: t('Eş olan iki kişi arasında ebeveyn–çocuk bağı kurulamaz.') };
  }
  if (ancestorsOf(pedigreeData, parentId, idx).has(childId)) {
    return { ok: false, reason: t('Soy döngüsü: bir kişi kendi soyundan gelen birinin çocuğu olamaz.') };
  }
  if (ancestorsOf(pedigreeData, childId, idx).has(parentId)) {
    return { ok: false, reason: t('Bu kişi zaten çocuğun atasıdır.') };
  }

  const sim = cloneGraph(pedigreeData);
  let action;
  let unionId;
  let placeholderId;

  if (childBioUnion) {
    // Child already has a biological parent union — only allowed if one slot
    // is an unspecified-parent placeholder that `parentId` can legitimately fill.
    const phId = childBioUnion.partners.find(pid => idx.byId.get(pid)?.placeholder);
    if (!phId) {
      return {
        ok: false,
        reason: t('Bu kişinin biyolojik anne ve babası çizimde zaten yer alıyor; bir kişinin yalnızca bir biyolojik anne ve babası olabilir.'),
      };
    }
    const coId = childBioUnion.partners.find(pid => pid !== phId);
    const co = coId ? idx.byId.get(coId) : null;
    if (!co || coId === parentId) {
      return { ok: false, reason: t('Bu kişi bu ebeveyn çiftine bağlanamaz.') };
    }
    if (parent.sex === 'unknown') {
      return { ok: false, reason: t('Cinsiyeti bilinmeyen bir kişi eş olarak bağlanamaz; önce kişinin cinsiyetinin belirlenmesi gerekir.') };
    }
    if (co.sex !== 'unknown' && co.sex === parent.sex && !opts.allowSameSex) {
      return { ok: false, reason: t('Bu iki kişi aynı cinsiyettendir. Aynı cinsiyetten eşlere Ayarlar → Çizim → “Aynı cinsiyetten eşler” seçeneğiyle izin verilebilir.') };
    }
    if (unions.some(u => u.id !== childBioUnion.id && u.partners.includes(parentId) && u.partners.includes(coId))) {
      return { ok: false, reason: t('Bu kişi çocuğun diğer ebeveyniyle zaten başka bir çiftte yer alıyor.') };
    }
    const pBio = idx.bioParentUnion.get(parentId);
    if (pBio && pBio === idx.bioParentUnion.get(coId)) {
      return { ok: false, reason: t('Kardeşler eş olamaz.') };
    }
    if (ancestorsOf(pedigreeData, parentId, idx).has(coId) || ancestorsOf(pedigreeData, coId, idx).has(parentId)) {
      return { ok: false, reason: t('Bu kişi çocuğun diğer ebeveyniyle doğrudan soy bağı taşıdığından eş olarak bağlanamaz.') };
    }
    // Check same-sex biological child donor rule for all children of that union
    const sameSex = sameReproductiveSex(parent, co);
    if (sameSex) {
      const kids = idx.childrenOf(childBioUnion.id);
      for (const cid of kids) {
        const k = idx.byId.get(cid);
        if (!k || isPregnancy(k)) continue;
        const roles = (pedigreeData.reproductiveLinks || []).filter(l => l.childId === cid).map(l => l.role);
        const hasDonor = sameSex === 'female' ? roles.includes('sperm_donor') : roles.some(r => EGG_SOURCE.includes(r));
        if (!hasDonor) {
          return {
            ok: false,
            reason: sameSex === 'female'
              ? t('İki kadın eşin biyolojik çocuğu için bir sperm donörü gerekir; çocuk evlat edinilmiş olarak da eklenebilir.')
              : t('İki erkek eşin biyolojik çocuğu için bir yumurta donörü ya da taşıyıcı anne gerekir; çocuk evlat edinilmiş olarak da eklenebilir.'),
          };
        }
      }
    }
    action = 'fill_placeholder';
    unionId = childBioUnion.id;
    placeholderId = phId;
    const simU = sim.unions.find(u => u.id === childBioUnion.id);
    simU.partners = simU.partners.map(p => (p === phId ? parentId : p));
    sim.individuals = sim.individuals.filter(i => i.id !== phId);
  } else {
    const ownUnions = idx.unionsOf.get(parentId) || [];
    let targetUnion = null;
    if (opts.unionId) {
      targetUnion = idx.unionById.get(opts.unionId);
      if (!targetUnion || !targetUnion.partners.includes(parentId)) {
        return { ok: false, reason: t('Seçilen çift bu ebeveyne ait değil.') };
      }
    } else if (ownUnions.length > 1) {
      return {
        ok: false,
        needsUnionChoice: true,
        unionIds: ownUnions,
        reason: t('Bu kişinin birden çok eşi var; çocuğun hangi eşten olduğunu seçin.'),
      };
    } else if (ownUnions.length === 1) {
      targetUnion = idx.unionById.get(ownUnions[0]);
    }

    if (targetUnion) {
      const coId = targetUnion.partners.find(p => p !== parentId);
      if (coId === childId || ancestorsOf(pedigreeData, coId, idx).has(childId)) {
        return { ok: false, reason: t('Soy döngüsü: bu çiftin diğer eşi çocuğun soyundan geliyor.') };
      }
      if ((pedigreeData.socialParentLinks || []).some(l => l.childId === childId && l.unionId === targetUnion.id)) {
        return { ok: false, reason: t('Aynı çift hem biyolojik hem de sosyal ebeveyn olarak bağlanamaz.') };
      }
      const sameSex = sameReproductiveSex(idx.byId.get(targetUnion.partners[0]), idx.byId.get(targetUnion.partners[1]));
      if (sameSex && !isPregnancy(child)) {
        const roles = (pedigreeData.reproductiveLinks || []).filter(l => l.childId === childId).map(l => l.role);
        const hasDonor = sameSex === 'female' ? roles.includes('sperm_donor') : roles.some(r => EGG_SOURCE.includes(r));
        if (!hasDonor) {
          return {
            ok: false,
            reason: sameSex === 'female'
              ? t('İki kadın eşin biyolojik çocuğu için bir sperm donörü gerekir; çocuk evlat edinilmiş olarak da eklenebilir.')
              : t('İki erkek eşin biyolojik çocuğu için bir yumurta donörü ya da taşıyıcı anne gerekir; çocuk evlat edinilmiş olarak da eklenebilir.'),
          };
        }
      }
      action = 'attach';
      unionId = targetUnion.id;
      let rel = sim.parentChildRelationships.find(r => r.unionId === targetUnion.id);
      if (!rel) { rel = { unionId: targetUnion.id, children: [], orderPolicy: 'byAge' }; sim.parentChildRelationships.push(rel); }
      rel.children.push(childId);
    } else {
      if (parent.sex === 'unknown') {
        return { ok: false, reason: t('Ebeveynin eşi çizili değil; bağlamak için önce cinsiyetini seçin.') };
      }
      action = 'create_union_and_attach';
      const spouseSex = parent.sex === 'male' ? 'female' : 'male';
      sim.individuals.push({ id: '__sim_sp', sex: spouseSex, generation: parent.generation ?? 2 });
      sim.unions.push({ id: '__sim_U_PC', partners: [parentId, '__sim_sp'] });
      sim.parentChildRelationships.push({ unionId: '__sim_U_PC', children: [childId], orderPolicy: 'byAge' });
    }
  }

  const rec = reconcileGenerations(sim, { apply: false });
  if (!rec.ok) {
    return {
      ok: false,
      reason: t('Bu ebeveyn–çocuk bağı kurulduğunda kuşak tutarsızlığı oluşuyor ve çözülemiyor.'),
    };
  }

  return {
    ok: true,
    action,
    ...(unionId ? { unionId } : {}),
    ...(placeholderId ? { placeholderId } : {}),
    ...(rec.markedUnionIds.length ? { crossGenerationUnions: rec.markedUnionIds } : {}),
  };
}

const MERGE_CONFLICT_FIELDS = [
  ['displayLabel', tk('ad')],
  ['age', tk('yaş')],
  ['birthDate', tk('doğum tarihi')],
  ['ageAtDeath', tk('ölüm yaşı')],
  ['causeOfDeath', tk('ölüm nedeni')],
  ['geneticTest', tk('genetik test')],
];

/**
 * Pure, read-only check for merging two drawn nodes that represent the same
 * real individual (e.g. a shared ancestor drawn twice on maternal and paternal
 * branches; clinician request 2026-12-23).
 *
 * @returns {{ ok: boolean, reason?: string, keepId?: string, dropId?: string, crossGenerationUnions?: string[] }}
 */
export function computeMergePeoplePlan(pedigreeData, id1, id2) {
  const individuals = pedigreeData.individuals || [];
  const unions = pedigreeData.unions || [];

  if (!id1 || !id2 || id1 === id2) {
    return { ok: false, reason: t('Bir kişi kendisiyle birleştirilemez.') };
  }
  const ind1 = individuals.find(i => i.id === id1);
  const ind2 = individuals.find(i => i.id === id2);
  if (!ind1 || !ind2) {
    return { ok: false, reason: t('Kişilerden biri çizimde bulunamadı.') };
  }
  if (ind1.placeholder || ind2.placeholder || isPregnancy(ind1) || isPregnancy(ind2) || isGroup(ind1) || isGroup(ind2)) {
    return { ok: false, reason: t('Gebelik, belirtilmemiş ebeveyn ya da sayılı sembol aynı kişi olarak birleştirilemez.') };
  }
  if (ind1.relation === ART_DONOR_RELATION || ind2.relation === ART_DONOR_RELATION) {
    return { ok: false, reason: t('Donör ya da taşıyıcı başka bir kişiyle birleştirilemez.') };
  }
  if (ind1.sex !== 'unknown' && ind2.sex !== 'unknown' && ind1.sex !== ind2.sex) {
    return { ok: false, reason: t('Farklı cinsiyetteki iki kişi aynı kişi olarak birleştirilemez.') };
  }
  if (unions.some(u => u.partners.includes(id1) && u.partners.includes(id2))) {
    return { ok: false, reason: t('Eş olan iki kişi aynı kişi olarak birleştirilemez.') };
  }

  const idx = indexGraph(pedigreeData);
  if (ancestorsOf(pedigreeData, id1, idx).has(id2) || ancestorsOf(pedigreeData, id2, idx).has(id1)) {
    return { ok: false, reason: t('Aralarında doğrudan soy bağı bulunan iki kişi aynı kişi olarak birleştirilemez.') };
  }

  const u1 = idx.bioParentUnion.get(id1);
  const u2 = idx.bioParentUnion.get(id2);
  if (u1 && u2 && u1 === u2) {
    return { ok: false, reason: t('Bu iki kişi zaten kardeştir; aynı kişi olarak birleştirilemez.') };
  }
  if (u1 && u2 && u1 !== u2) {
    return { ok: false, reason: t('İki kişinin de biyolojik ebeveynleri ayrı ayrı çizilmiş; aynı kişi olarak birleştirilemez.') };
  }

  // Never silently discard conflicting clinical entries.
  for (const [field, label] of MERGE_CONFLICT_FIELDS) {
    const v1 = String(ind1[field] ?? '').trim();
    const v2 = String(ind2[field] ?? '').trim();
    if (v1 && v2 && v1 !== v2) {
      return { ok: false, reason: t('İki kişinin {field} bilgileri farklı olduğundan birleştirilemedi; önce birini düzeltin.', { field: t(label) }) };
    }
  }

  // Decide which ID survives (prefer proband, consultand, the one with parents, else id1).
  const scoreKeep = (p, u) => (p.proband ? 8 : 0) + (p.consultand ? 4 : 0) + (u ? 2 : 0);
  const keepId = scoreKeep(ind2, u2) > scoreKeep(ind1, u1) ? id2 : id1;
  const dropId = keepId === id1 ? id2 : id1;

  // Simulate merge on a clone to verify no sibling-partners / cycles / unresolvable generations.
  const sim = cloneGraph(pedigreeData);
  const redirect = (x) => (x === dropId ? keepId : x);
  const byPair = new Map();
  const droppedUnionToKept = new Map();
  const keptUnions = [];
  for (const u of sim.unions) {
    u.partners = u.partners.map(redirect);
    if (u.partners[0] === u.partners[1]) {
      return { ok: false, reason: t('Birleştirme bir kişinin kendisiyle eş olmasına yol açacağı için uygulanamaz.') };
    }
    const key = [...u.partners].sort().join('|');
    if (byPair.has(key)) {
      droppedUnionToKept.set(u.id, byPair.get(key));
    } else {
      byPair.set(key, u.id);
      keptUnions.push(u);
    }
  }
  sim.unions = keptUnions;

  const pcrByU = new Map();
  for (const rel of sim.parentChildRelationships) {
    const uid = droppedUnionToKept.get(rel.unionId) || rel.unionId;
    const kids = rel.children.map(redirect);
    if (!pcrByU.has(uid)) {
      pcrByU.set(uid, { ...rel, unionId: uid, children: [...new Set(kids)] });
    } else {
      const target = pcrByU.get(uid);
      for (const c of kids) if (!target.children.includes(c)) target.children.push(c);
    }
  }
  sim.parentChildRelationships = [...pcrByU.values()];
  sim.individuals = sim.individuals.filter(i => i.id !== dropId);

  // Check sibling-partners after merge.
  const simIdx = indexGraph(sim);
  for (const u of sim.unions) {
    const [a, b] = u.partners;
    const pa = simIdx.bioParentUnion.get(a);
    if (pa && pa === simIdx.bioParentUnion.get(b)) {
      return { ok: false, reason: t('Birleştirme kardeşlerin eş olmasına yol açacağı için uygulanamaz.') };
    }
  }

  const rec = reconcileGenerations(sim, { apply: false });
  if (!rec.ok) {
    return { ok: false, reason: t('Bu iki kişi birleştirildiğinde kuşak tutarsızlığı oluşuyor ve çözülemiyor.') };
  }

  return {
    ok: true,
    keepId,
    dropId,
    ...(rec.markedUnionIds.length ? { crossGenerationUnions: rec.markedUnionIds } : {}),
  };
}

/**
 * Pure, read-only check for whether "add mother"/"add father"/"add both
 * parents" can safely apply to a given individual (v0.3a.3 selected-person
 * relative actions). Exported for direct unit testing.
 *
 * @returns {{ ok: boolean, reason?: string }}
 */
export function computeAddParentsPlan(pedigreeData, targetId) {
  const individuals = pedigreeData.individuals || [];
  const pcrs = pedigreeData.parentChildRelationships || [];

  const target = individuals.find(i => i.id === targetId);
  if (!target) {
    return { ok: false, reason: t('Kişi çizimde bulunamadı.') };
  }
  const alreadyHasParent = pcrs.some(rel => rel.children.includes(targetId));
  if (alreadyHasParent) {
    return { ok: false, reason: t('Bu kişinin ebeveynleri çizimde zaten yer alıyor; yeniden eklenemez.') };
  }
  return { ok: true };
}

/**
 * Pure, read-only check for whether "add sibling" can safely apply to a
 * given individual. A sibling can only be attached to an EXISTING parent
 * union — this deliberately never fabricates parents for the purpose of
 * adding a sibling (that would misrepresent the family structure); if the
 * target has no parent union yet, the caller must add parents first.
 * Exported for direct unit testing.
 *
 * @returns {{ ok: boolean, reason?: string, unionId?: string }}
 */
export function computeAddSiblingPlan(pedigreeData, targetId) {
  const individuals = pedigreeData.individuals || [];
  const pcrs = pedigreeData.parentChildRelationships || [];

  const target = individuals.find(i => i.id === targetId);
  if (!target) {
    return { ok: false, reason: t('Kişi çizimde bulunamadı.') };
  }
  const parentRel = pcrs.find(rel => rel.children.includes(targetId));
  if (!parentRel) {
    return {
      ok: false,
      reason: t('Bu kişinin ebeveynleri çizili değil; kardeş eklemek için önce ebeveynlerin eklenmesi gerekir.'),
    };
  }
  return { ok: true, unionId: parentRel.unionId };
}

