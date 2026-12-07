// Canonical short names for Indian parties/alliances, so filters and trends don't split one party across spellings.
export const PARTY_ALIASES = {
  BJP: ['bjp', 'bharatiya janata party', 'भाजपा', 'बीजेपी'], INC: ['inc', 'congress', 'indian national congress', 'कांग्रेस'], AAP: ['aap', 'aam aadmi party'],
  TMC: ['tmc', 'aitc', 'trinamool congress', 'all india trinamool congress', 'trinamool'], SP: ['sp', 'samajwadi party'], BSP: ['bsp', 'bahujan samaj party'],
  DMK: ['dmk', 'dravida munnetra kazhagam'], AIADMK: ['aiadmk', 'all india anna dravida munnetra kazhagam'], 'CPI(M)': ['cpi(m)', 'cpm', 'cpi-m', 'communist party of india (marxist)'],
  CPI: ['cpi', 'communist party of india'], RJD: ['rjd', 'rashtriya janata dal'], 'JD(U)': ['jd(u)', 'jdu', 'janata dal (united)'], 'JD(S)': ['jd(s)', 'jds', 'janata dal (secular)'],
  NCP: ['ncp', 'nationalist congress party'], 'NCP (SP)': ['ncp (sp)', 'ncp(sp)', 'ncp-sp', 'nationalist congress party (sharadchandra pawar)'],
  'Shiv Sena': ['shiv sena'], 'Shiv Sena (UBT)': ['shiv sena (ubt)', 'shiv sena(ubt)', 'sena (ubt)'], BJD: ['bjd', 'biju janata dal'], YSRCP: ['ysrcp', 'ysr congress', 'ysr congress party'],
  TDP: ['tdp', 'telugu desam party'], BRS: ['brs', 'bharat rashtra samithi'], JMM: ['jmm', 'jharkhand mukti morcha'], AIMIM: ['aimim'], NC: ['nc', 'jknc', 'national conference', 'jammu and kashmir national conference'],
  PDP: ['pdp', 'peoples democratic party'], TVK: ['tvk', 'tamilaga vettri kazhagam'], RSS: ['rss', 'rashtriya swayamsevak sangh'], 'INDIA bloc': ['india bloc', 'india alliance', 'i.n.d.i.a.'], NDA: ['nda', 'national democratic alliance'],
};
const PARTY_LOOKUP = new Map(Object.entries(PARTY_ALIASES).flatMap(([k, vs]) => vs.map((v) => [v, k])));
export const normParty = (p) => PARTY_LOOKUP.get(String(p).trim().toLowerCase()) || String(p).trim();
