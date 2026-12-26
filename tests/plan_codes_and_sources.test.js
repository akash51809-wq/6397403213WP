const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('1. mobilePlanService supports all 9 operator codes and 26 circle codes from document list', () => {
  const {
    fetchOperatorPlans,
    DOC_OPERATORS_LIST,
    DOC_CIRCLES_LIST
  } = require('../plan API/services/mobilePlanService');

  assert.equal(DOC_OPERATORS_LIST.length, 9);
  assert.deepEqual(
    DOC_OPERATORS_LIST.map(o => o.code),
    ['AT', 'BSNL', 'JIO', 'VI', 'ATDTH', 'DISHTV', 'SUNDTH', 'TATASKY', 'VDDTH']
  );

  assert.equal(DOC_CIRCLES_LIST.length, 26);
  assert.deepEqual(
    DOC_CIRCLES_LIST.map(c => c.code),
    ['AP', 'AS', 'BR', 'DL', 'GJ', 'HP', 'HR', 'JK', 'KL', 'KA', 'KO', 'MH', 'MP', 'MU', 'NE', 'OR', 'PB', 'RJ', 'TN', 'UE', 'UW', 'WB', 'GB', 'JH', 'OTH', 'CG']
  );

  const atUe = fetchOperatorPlans('AT', 'UE');
  assert.equal(atUe.operator, 'Airtel');
  assert.equal(atUe.circle, 'Uttar Pradesh (East)');
  assert.ok(Array.isArray(atUe.plans.FULLTT) && atUe.plans.FULLTT.length > 0, 'Must return saved Airtel plans from mobile_plans.json');

  const jioDl = fetchOperatorPlans('JIO', 'DL');
  assert.equal(jioDl.operator, 'Jio');
  assert.equal(jioDl.circle, 'Delhi');
  assert.ok(Array.isArray(jioDl.plans.FULLTT) && jioDl.plans.FULLTT.length > 0, 'Must return saved Jio plans from mobile_plans.json');

  const viAp = fetchOperatorPlans('VI', 'AP');
  assert.equal(viAp.operator, 'VI');
  assert.equal(viAp.circle, 'Andhra Pradesh & Telangana');
  assert.ok(Array.isArray(viAp.plans.FULLTT) && viAp.plans.FULLTT.length > 0);

  const bsnlOth = fetchOperatorPlans('BSNL', 'OTH');
  assert.equal(bsnlOth.operator, 'BSNL');
  assert.equal(bsnlOth.circle, 'All Circle');
  assert.ok(Array.isArray(bsnlOth.plans.FULLTT) && bsnlOth.plans.FULLTT.length > 0);
});

test('2. dthInfoService, rofferService, and rechargeCheckService support EzyTM + document operator codes', () => {
  const { resolveDthOpCode } = require('../plan API/services/dthInfoService');
  assert.equal(resolveDthOpCode('ATDTH'), '24');
  assert.equal(resolveDthOpCode('DISHTV'), '25');
  assert.equal(resolveDthOpCode('SUNDTH'), '27');
  assert.equal(resolveDthOpCode('TATASKY'), '28');
  assert.equal(resolveDthOpCode('VDDTH'), '29');

  const rofferSrc = fs.readFileSync(path.join(ROOT, 'plan API', 'services', 'rofferService.js'), 'utf8');
  assert.ok(rofferSrc.includes("'at'"), 'rofferService must map AT to Airtel');
  assert.ok(rofferSrc.includes('/RofferData.aspx'), 'rofferService must use EzyTM RofferData.aspx');

  const dthSrc = fs.readFileSync(path.join(ROOT, 'plan API', 'services', 'dthInfoService.js'), 'utf8');
  assert.ok(dthSrc.includes('/DTHinfoDetails.aspx'), 'dthInfoService must use EzyTM DTHinfoDetails.aspx');

  const rechargeSrc = fs.readFileSync(path.join(ROOT, 'plan API', 'services', 'rechargeCheckService.js'), 'utf8');
  assert.ok(rechargeSrc.includes('/RechargeCheck.aspx'), 'rechargeCheckService must use EzyTM RechargeCheck.aspx');
  assert.ok(rechargeSrc.includes("'AT': '2'"), 'rechargeCheckService must normalize AT to EzyTM code 2');
});

test('3. planRouter uses EzyTM OperatorLook.aspx for OperatorFetchNew without leaking API token as cf_token', () => {
  const routerSrc = fs.readFileSync(path.join(ROOT, 'planRouter.js'), 'utf8');
  assert.ok(routerSrc.includes('lookupOperatorWithCache(cleanMobile)') || routerSrc.includes('lookupOperatorEzytmHttp(cleanMobile)'), 'planRouter must call lookupOperatorWithCache or lookupOperatorEzytmHttp');
  assert.ok(!routerSrc.includes('params.cf_token || params.token'), 'Must not pass Plan API token as Turnstile cf_token');
});

test('4. PlanApiDocsPage.jsx displays exact Operator & Circle Code tables and EzyTM Last Recharge format', () => {
  const docsSrc = fs.readFileSync(path.join(ROOT, 'whatsapp-dashboard', 'src', 'pages', 'plan', 'PlanApiDocsPage.jsx'), 'utf8');
  for (const code of ['AT', 'BSNL', 'JIO', 'VI', 'ATDTH', 'DISHTV', 'SUNDTH', 'TATASKY', 'VDDTH']) {
    assert.ok(docsSrc.includes(`code: '${code}'`), `PlanApiDocsPage must list operator code ${code}`);
  }
  for (const cCode of ['AP', 'AS', 'BR', 'DL', 'GJ', 'HP', 'HR', 'JK', 'KL', 'KA', 'KO', 'MH', 'MP', 'MU', 'NE', 'OR', 'PB', 'RJ', 'TN', 'UE', 'UW', 'WB', 'GB', 'JH', 'OTH', 'CG']) {
    assert.ok(docsSrc.includes(`code: '${cCode}'`), `PlanApiDocsPage must list circle code ${cCode}`);
  }
  assert.ok(docsSrc.includes('"Operator Name"'), 'PlanApiDocsPage recharge sample must show EzyTM Operator Name');
  assert.ok(docsSrc.includes('"Last Recharge Date"'), 'PlanApiDocsPage recharge sample must show EzyTM Last Recharge Date');
});

test('5. White-label security: User panel JSX and public API responses never reveal ezytm, ihacker, or planapi.in', () => {
  const planDir = path.join(ROOT, 'whatsapp-dashboard', 'src', 'pages', 'plan');
  const planFiles = fs.readdirSync(planDir).filter(f => f.endsWith('.jsx'));
  for (const file of planFiles) {
    const content = fs.readFileSync(path.join(planDir, file), 'utf8');
    assert.ok(!/ezytm/i.test(content), `${file} must NOT reveal EzyTM`);
    assert.ok(!/ihacker/i.test(content), `${file} must NOT reveal iHacker`);
    assert.ok(!/planapi\.in/i.test(content), `${file} must NOT reveal planapi.in`);
  }

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'whatsapp-dashboard', 'src', 'pages', 'admin', 'SettingsPage.jsx'), 'utf8');
  assert.ok(!/ezytm/i.test(settingsSrc), 'SettingsPage.jsx main bundle must NOT include EzyTM references');
  assert.ok(!/ihacker/i.test(settingsSrc), 'SettingsPage.jsx main bundle must NOT include iHacker references');

  const routerSrc = fs.readFileSync(path.join(ROOT, 'planRouter.js'), 'utf8');
  assert.ok(routerSrc.includes('source: _omitSource'), 'planRouter /api/lookup/operator must strip internal source before returning JSON');
});
