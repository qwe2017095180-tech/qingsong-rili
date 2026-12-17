const PROFILES = {
  concise: {
    label: '精简', filterMode: 'concise', preserveHeader: false, dedupePrefixLen: 40,
    maxCharsPerMessage: 400, maxCharsPerGroup: 8000, totalCharBudget: 40000, maxCharsPerBatch: 40000,
    minLimitPerGroup: 1, maxTokens: 3072, temperature: 0.1, titleSimThreshold: 0.68,
    maxItems: 6, maxPasteItems: 10, titleLength: 14, detailLength: 160,
    promptGuidance: '只提取明确需要本人执行或有清晰时间、地点的核心事项，忽略讨论和可选参考消息。',
  },
  standard: {
    label: '标准', filterMode: 'standard', preserveHeader: false, dedupePrefixLen: 80,
    maxCharsPerMessage: 600, maxCharsPerGroup: 12000, totalCharBudget: 60000, maxCharsPerBatch: 60000,
    minLimitPerGroup: 1, maxTokens: 4096, temperature: 0.15, titleSimThreshold: 0.78,
    maxItems: 12, maxPasteItems: 20, titleLength: 18, detailLength: 200,
    promptGuidance: '提取与学生或成员相关的作业、选课与退补选、考试、竞赛、活动、志愿、兼职、填表与问卷、缴费、领取材料及重要行政通知。重要教务事项即使没有精确截止时间也要保留。',
  },
  detailed: {
    label: '细致', filterMode: 'detailed', preserveHeader: true, dedupePrefixLen: 160,
    maxCharsPerMessage: 1100, maxCharsPerGroup: 20000, totalCharBudget: 100000, maxCharsPerBatch: 28000,
    minLimitPerGroup: 600, maxTokens: 6144, temperature: 0.15, titleSimThreshold: 0.86,
    maxItems: 20, maxPasteItems: 26, titleLength: 22, detailLength: 260,
    promptGuidance: '尽量保留可能需要处理的事项，包括无明确截止日期的通知、转发、群聊提醒、可选报名与后续预告。同一条通知里的独立行动或时间节点（如初选、补选、退选、报名、交材料）分条，标题写清阶段。',
  },
  thorough: {
    label: '最全', filterMode: 'thorough', preserveHeader: true, dedupePrefixLen: 260,
    maxCharsPerMessage: 2000, maxCharsPerGroup: 32000, totalCharBudget: 160000, maxCharsPerBatch: 28000,
    minLimitPerGroup: 1000, maxTokens: 8192, temperature: 0.2, titleSimThreshold: 0.92,
    maxItems: 30, maxPasteItems: 36, titleLength: 26, detailLength: 360,
    promptGuidance: '逐条检查短提醒、引用消息、转发和文件或链接的标题。收录需要关注、准备、确认、选课、填报、核对或转发的事项，把独立行动和阶段分别列出。保留关键步骤、资格、对象、地点或入口和原有时间表述，结合上下文理解短提醒。',
  },
};
Object.values(PROFILES).forEach(Object.freeze);

export function normalizeExtractStrength(value) {
  return typeof value === 'string' && Object.hasOwn(PROFILES, value) ? value : 'standard';
}

export function getExtractStrengthProfile(value) {
  return PROFILES[normalizeExtractStrength(value)];
}
