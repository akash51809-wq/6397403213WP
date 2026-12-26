// Official Operator & Circle Code Mappings (verified EzyTM / Telecom API codes only; no prefix guessing)

const OPERATOR_CODE_MAP = {
  'AIRTEL': '2',
  'BHARTI AIRTEL': '2',
  'BHARTI AIRTEL LIMITED': '2',
  'JIO': '11',
  'RELIANCE JIO': '11',
  'RELIANCE JIO INFOCOMM LIMITED': '11',
  'VODAFONE': '6',
  'VI': '6',
  'IDEA': '6',
  'VODAFONE IDEA': '6',
  'VODAFONE IDEA LIMITED': '6',
  'BSNL': '4',
  'BHARAT SANCHAR NIGAM LIMITED': '4',
  'MTNL': '5'
};

const CIRCLE_CODE_MAP = {
  'RAJASTHAN': '70',
  'UP EAST': '54',
  'UTTAR PRADESH (EAST)': '54',
  'UTTAR PRADESH EAST': '54',
  'UP WEST': '97',
  'UTTAR PRADESH (WEST)': '97',
  'UTTAR PRADESH WEST': '97',
  'DELHI': '10',
  'DELHI NCR': '10',
  'MUMBAI': '92',
  'MAHARASHTRA': '90',
  'MAHARASHTRA & GOA': '90',
  'BIHAR': '52',
  'BIHAR & JHARKHAND': '52',
  'JHARKHAND': '52',
  'GUJARAT': '98',
  'MADHYA PRADESH': '93',
  'MADHYA PRADESH & CHHATTISGARH': '93',
  'MADHYA PRADESH & CG': '93',
  'PUNJAB': '02',
  'HARYANA': '96',
  'KOLKATA': '31',
  'WEST BENGAL': '51',
  'KARNATAKA': '06',
  'ANDHRA PRADESH': '49',
  'ANDHRA PRADESH & TELANGANA': '49',
  'TELANGANA': '49',
  'TAMIL NADU': '94',
  'CHENNAI': '40',
  'KERALA': '95',
  'ODISHA': '53',
  'ORISSA': '53',
  'ASSAM': '56',
  'NORTH EAST': '16',
  'HIMACHAL PRADESH': '03',
  'JAMMU & KASHMIR': '55',
  'JAMMU AND KASHMIR': '55',
  'CHHATTISGARH': '93'
};

function normalizeOperatorName(operatorName) {
  const upper = String(operatorName || '').trim().toUpperCase();
  if (!upper || upper === 'UNKNOWN' || upper === 'NULL') return '';
  if (upper.includes('AIRTEL')) return 'AIRTEL';
  if (upper.includes('JIO')) return 'JIO';
  if (upper === 'VI' || upper.includes('VODAFONE') || upper.includes('IDEA')) return 'VI';
  if (upper.includes('BSNL')) return 'BSNL';
  if (upper.includes('MTNL')) return 'MTNL';
  return String(operatorName).trim();
}

function mapOperatorCode(operatorName) {
  const clean = String(operatorName || '').toUpperCase().trim();
  if (!clean) return '';
  if (OPERATOR_CODE_MAP[clean]) return OPERATOR_CODE_MAP[clean];
  for (const [key, val] of Object.entries(OPERATOR_CODE_MAP)) {
    if (clean.includes(key) || key.includes(clean)) return val;
  }
  return '';
}

function mapCircleCode(circleName) {
  const clean = String(circleName || '').toUpperCase().trim();
  if (!clean) return '';
  if (CIRCLE_CODE_MAP[clean]) return CIRCLE_CODE_MAP[clean];
  for (const [key, val] of Object.entries(CIRCLE_CODE_MAP)) {
    if (clean.includes(key) || key.includes(clean)) return val;
  }
  return '';
}

module.exports = {
  OPERATOR_CODE_MAP,
  CIRCLE_CODE_MAP,
  normalizeOperatorName,
  mapOperatorCode,
  mapCircleCode
};
