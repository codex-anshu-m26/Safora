import { SAFETY_KNOWLEDGE_BASE } from '../data/safetyKnowledgeBase.js';

export function lookupSafetyGuidance(input) {
  const categories = Array.isArray(input?.categories) ? input.categories : [];
  const message = typeof input?.message === 'string' ? input.message.toLowerCase() : '';

  const scored = SAFETY_KNOWLEDGE_BASE.map((record) => {
    let score = 0;
    const matchedKeywords = [];

    if (categories.includes(record.category)) {
      score += 5;
      matchedKeywords.push(record.category);
    }

    for (const kw of record.keywords) {
      const lowerKw = kw.toLowerCase();
      if (categories.includes(lowerKw) || message.includes(lowerKw)) {
        score += 1;
        if (!matchedKeywords.includes(kw)) {
          matchedKeywords.push(kw);
        }
      }
    }

    return { record, score, matchedKeywords };
  })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  // If nothing specific matched, return general social-engineering / verification baseline
  const records =
    scored.length > 0
      ? scored.map(({ record, matchedKeywords }) => ({
          id: record.id,
          category: record.category,
          title: record.title,
          guidance: record.guidance,
          verificationSteps: record.verificationSteps,
          source: record.source,
          matchedKeywords,
        }))
      : [
          {
            id: SAFETY_KNOWLEDGE_BASE[7].id,
            category: SAFETY_KNOWLEDGE_BASE[7].category,
            title: SAFETY_KNOWLEDGE_BASE[7].title,
            guidance: SAFETY_KNOWLEDGE_BASE[7].guidance,
            verificationSteps: SAFETY_KNOWLEDGE_BASE[7].verificationSteps,
            source: SAFETY_KNOWLEDGE_BASE[7].source,
            matchedKeywords: ['baseline_verification'],
          },
        ];

  return {
    queriedCategories: categories,
    matchCount: records.length,
    records,
  };
}
