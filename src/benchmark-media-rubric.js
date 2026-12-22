import { computeScorecardAgreement } from './benchmark-scorecard-agreement.js';
export { computeScorecardAgreement } from './benchmark-scorecard-agreement.js';

// Media authoring and scoring contract. Prose/code validators are independent.
export const MEDIA_CONFORMANCE_KEYS = Object.freeze(['container', 'resolution', 'aspectRatio', 'durationSec', 'blankness']);
export const SAMPLED_FRAME_REVIEW = 'sampled-frame perceptual review';

export function normalizeMediaRubric(value = [], { mediaKind = 'image' } = {}) {
  if (!Array.isArray(value)) throw new Error('media rubric must be an array');
  return value.flatMap((item, index) => {
    if (!item || !['mechanical', 'perceptual'].includes(item.kind)) throw new Error(`media criterion ${index} needs kind mechanical or perceptual`);
    const label = String(item.label || '').trim();
    if (!label) throw new Error(`media criterion ${index} needs a label`);
    if (item.kind === 'mechanical') {
      if (!MEDIA_CONFORMANCE_KEYS.includes(item.conformanceKey)) throw new Error(`media criterion ${index} needs a valid conformanceKey`);
      const mechanical = { kind: 'mechanical', label, conformanceKey: item.conformanceKey };
      // A mixed authoring entry explicitly supplies its perceptual remainder;
      // normalization splits it before indices are assigned or persisted.
      return [mechanical, ...(item.perceptualRemainder
        ? normalizeMediaRubric([{ kind: 'perceptual', label: item.perceptualLabel || String(item.perceptualRemainder).slice(0, 120), passCondition: item.perceptualRemainder }], { mediaKind }) : [])];
    }
    if (item.conformanceKey != null) throw new Error('Bind measured criteria as mechanical and supply perceptualRemainder separately');
    const passCondition = String(item.passCondition || '').trim();
    if (!passCondition) throw new Error(`media criterion ${index} needs a perceptual passCondition`);
    // Authoring guard only: measured requirements must be split before review.
    // This never inspects model notes or infers contradictions from verdicts.
    if (/\b(?:aspect\s*ratio|resolution|dimensions|duration|blankness|container|pixels?|fps)\b|\b\d+\s*:\s*\d+\b|\b\d+\s*[x×]\s*\d+\b|\b\d+(?:\.\d+)?\s*(?:seconds?|secs?|ms)\b/i.test(`${label} ${passCondition}`)) {
      throw new Error('Split measured requirements into a mechanical conformanceKey binding and a perceptual remainder');
    }
    if (mediaKind === 'video' && /temporal|motion|transition|coherence|continuity|animation|movement/i.test(`${label} ${passCondition}`)) {
      throw new Error(`${SAMPLED_FRAME_REVIEW} cannot score temporal coherence, motion quality, or transitions; author static appearance criteria`);
    }
    return [{ kind: 'perceptual', label: label.slice(0, 120), passCondition: passCondition.slice(0, 2000) }];
  });
}

export function validateMediaScorecard(raw, { rubric, source = 'model' } = {}) {
  if (!['model', 'human'].includes(source)) throw new Error('invalid perceptual score source');
  if (!Array.isArray(raw)) throw new Error('perceptual scorecard must be an array');
  const indices = new Set(rubric.flatMap((c, i) => c.kind === 'perceptual' ? [i] : []));
  const seen = new Set();
  const criteria = raw.map((item) => {
    if (!item || Object.keys(item).sort().join(',') !== 'criterionIndex,perceptualNote,verdict') throw new Error('only criterionIndex, verdict, perceptualNote are permitted');
    if (!Number.isInteger(item.criterionIndex) || !indices.has(item.criterionIndex)) throw new Error('invented or mechanical criterion index');
    if (seen.has(item.criterionIndex)) throw new Error('duplicate criterion index');
    seen.add(item.criterionIndex);
    if (!['pass', 'fail'].includes(item.verdict)) throw new Error('verdict must be pass or fail');
    if (typeof item.perceptualNote !== 'string' || !item.perceptualNote.trim()) throw new Error('perceptualNote must be non-empty');
    return { criterionIndex: item.criterionIndex, verdict: item.verdict, perceptualNote: item.perceptualNote.trim().slice(0, 2000) };
  });
  if (source === 'model' && seen.size !== indices.size) throw new Error('exactly one verdict per perceptual criterion is required');
  return criteria.sort((a, b) => a.criterionIndex - b.criterionIndex);
}

export function computeMediaAgreement(model, human) {
  const agreement = computeScorecardAgreement(model.criteria, human.criteria, { indexKey: 'criterionIndex' });
  return {
    evaluatorModel: model.evaluatorModel,
    criteria: agreement.items.map((item) => ({
      criterionIndex: item.index,
      modelVerdict: item.leftVerdict,
      humanVerdict: item.rightVerdict,
      agreement: item.agreement,
    })),
    compared: agreement.compared,
    agreed: agreement.agreed,
    agreementRate: agreement.agreementRate,
  };
}
