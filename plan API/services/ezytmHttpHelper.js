const ezytmAccountService = require('./ezytmAccountService');

const accountCookieMap = new Map();

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function parseSetCookie(headers) {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  }
  const raw = headers.get ? headers.get('set-cookie') : headers['set-cookie'];
  if (!raw) return '';
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map(c => c.split(';')[0].trim()).join('; ');
}

function extractAspNetHiddenFields(html) {
  const vs = html.match(/id="__VIEWSTATE"\s+value="([^"]*)"/)?.[1] || '';
  const vsg = html.match(/id="__VIEWSTATEGENERATOR"\s+value="([^"]*)"/)?.[1] || '';
  const ev = html.match(/id="__EVENTVALIDATION"\s+value="([^"]*)"/)?.[1] || '';
  return { vs, vsg, ev };
}

async function getAuthCookieForAccount(account, timeoutMs = 4000) {
  const envUser = (process.env.PLANAPI_USERNAME && process.env.PLANAPI_USERNAME !== '8840457632') ? process.env.PLANAPI_USERNAME : '';
  const username = (account && account.username) || envUser || '9936099385';
  const password = (account && account.password) || (envUser ? process.env.PLANAPI_PASSWORD : '') || 'amart@74';

  const cached = accountCookieMap.get(username);
  if (cached && (Date.now() - cached.lastAuthLoginTime < 15 * 60 * 1000)) {
    return cached.cookie;
  }

  const loginGet = await fetch('https://planapi.in/Login.aspx', {
    headers: { 'User-Agent': DEFAULT_USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs)
  });

  const getCookie = parseSetCookie(loginGet.headers);
  const getHtml = await loginGet.text();
  const { vs, vsg, ev } = extractAspNetHiddenFields(getHtml);

  const params = new URLSearchParams();
  params.append('__EVENTTARGET', 'ctl00$ContentPlaceHolder1$LinkButton1');
  params.append('__EVENTARGUMENT', '');
  params.append('__VIEWSTATE', vs);
  params.append('__VIEWSTATEGENERATOR', vsg);
  if (ev) params.append('__EVENTVALIDATION', ev);
  params.append('ctl00$ContentPlaceHolder1$txtUsername', username);
  params.append('ctl00$ContentPlaceHolder1$Password', password);

  const loginPost = await fetch('https://planapi.in/Login.aspx', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cookie': getCookie,
      'User-Agent': DEFAULT_USER_AGENT,
      'Referer': 'https://planapi.in/Login.aspx'
    },
    body: params.toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (loginPost.status !== 302) {
    const postHtml = await loginPost.text().catch(() => '');
    const loginErr =
      postHtml.match(/id="ContentPlaceHolder1_lblError"[^>]*>([^<]+)</i)?.[1]?.trim() ||
      postHtml.match(/id="ContentPlaceHolder1_lblMsg"[^>]*>([^<]+)</i)?.[1]?.trim() ||
      'Upstream pool login failed';
    if (account?.id) {
      ezytmAccountService.recordAccountFailure(account.id, loginErr).catch(() => {});
    }
    throw new Error(`Pool account ${username} authentication error: ${loginErr}`);
  }

  const postCookie = parseSetCookie(loginPost.headers);
  const fullCookie = [getCookie, postCookie].filter(Boolean).join('; ');
  accountCookieMap.set(username, { cookie: fullCookie, lastAuthLoginTime: Date.now() });
  return fullCookie;
}

/**
 * Authenticates via rotation pool (with failover across active accounts), loads `pagePath`,
 * submits form params built by `buildParamsFn(html)`, and returns `{ html, account }`.
 */
async function submitEzytmPage(pagePath, buildParamsFn, timeoutMs = 4000) {
  const cleanPath = pagePath.startsWith('/') ? pagePath : `/${pagePath}`;
  const targetUrl = `https://planapi.in${cleanPath}`;

  const activeAccounts = await ezytmAccountService.getActiveAccounts().catch(() => []);
  const candidateAccounts = [];
  if (activeAccounts.length > 0) {
    const first = await ezytmAccountService.getNextActiveAccount();
    candidateAccounts.push(first);
    for (const acc of activeAccounts) {
      if (acc.username !== first.username && candidateAccounts.length < 3) {
        candidateAccounts.push(acc);
      }
    }
  } else {
    candidateAccounts.push(await ezytmAccountService.getNextActiveAccount());
  }

  let lastErr = null;
  for (const account of candidateAccounts) {
    try {
      let cookie = await getAuthCookieForAccount(account, timeoutMs);

      let pageGet = await fetch(targetUrl, {
        headers: { 'Cookie': cookie, 'User-Agent': DEFAULT_USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs)
      });

      let pageHtml = await pageGet.text();
      if (pageHtml.includes('Login.aspx') || pageGet.status === 302) {
        accountCookieMap.delete(account.username);
        cookie = await getAuthCookieForAccount(account, timeoutMs);
        pageGet = await fetch(targetUrl, {
          headers: { 'Cookie': cookie, 'User-Agent': DEFAULT_USER_AGENT },
          signal: AbortSignal.timeout(timeoutMs)
        });
        pageHtml = await pageGet.text();
      }

      const { vs, vsg, ev } = extractAspNetHiddenFields(pageHtml);
      const params = new URLSearchParams();
      params.append('__EVENTTARGET', 'ctl00$ContentPlaceHolder1$LinkButton1');
      params.append('__EVENTARGUMENT', '');
      params.append('__VIEWSTATE', vs);
      params.append('__VIEWSTATEGENERATOR', vsg);
      if (ev) params.append('__EVENTVALIDATION', ev);

      if (typeof buildParamsFn === 'function') {
        buildParamsFn(params, pageHtml);
      }

      const pagePost = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cookie': cookie,
          'User-Agent': DEFAULT_USER_AGENT,
          'Referer': targetUrl
        },
        body: params.toString(),
        signal: AbortSignal.timeout(timeoutMs)
      });

      const html = await pagePost.text();
      return { html, account };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error('Upstream pool request failed');
}

async function lookupOperatorEzytmHttp(mobileNumber) {
  const cleanMobile = String(mobileNumber || '').trim().replace(/\D/g, '').slice(-10);
  if (!cleanMobile || cleanMobile.length !== 10) return null;

  const { OPERATOR_CODE_MAP, CIRCLE_CODE_MAP } = require('./seriesEngine');
  const { html, account } = await submitEzytmPage('/OperatorLook.aspx', (params) => {
    params.append('ctl00$ContentPlaceHolder1$TxtRechMobLoo', cleanMobile);
  }, 4500);

  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const opMatch = text.match(/Operator\s*Name\s*:\s*([A-Za-z0-9\s&().-]+?)(?=Circle\s*Name|Mobile\s*No|$)/i);
  const cirMatch = text.match(/Circle\s*Name\s*:\s*([A-Za-z0-9\s&().-]+?)(?=Mobile\s*No|Operator\s*Name|$)/i);

  const operator = opMatch ? opMatch[1].trim() : '';
  const circle = cirMatch ? cirMatch[1].trim() : '';

  if (!operator || operator.toLowerCase() === 'unknown') {
    ezytmAccountService.recordAccountFailure(account.id, 'No EzyTM OperatorLook result').catch(() => {});
    throw new Error('No operator returned from EzyTM OperatorLook');
  }

  ezytmAccountService.recordAccountSuccess(account.id).catch(() => {});

  const upperOp = operator.toUpperCase();
  let opCode = '2';
  for (const [k, v] of Object.entries(OPERATOR_CODE_MAP)) {
    if (upperOp.includes(k) || k.includes(upperOp)) {
      opCode = v;
      break;
    }
  }

  const upperCir = (circle || '').toUpperCase();
  let circleCode = '54';
  for (const [k, v] of Object.entries(CIRCLE_CODE_MAP)) {
    if (upperCir.includes(k) || k.includes(upperCir)) {
      circleCode = v;
      break;
    }
  }

  return {
    mobile: cleanMobile,
    operator: upperOp.includes('AIRTEL') ? 'AIRTEL' : (upperOp.includes('JIO') ? 'JIO' : (upperOp.includes('VI') || upperOp.includes('VODAFONE') || upperOp.includes('IDEA') ? 'VI' : (upperOp.includes('BSNL') ? 'BSNL' : operator))),
    circle: circle || 'India',
    opCode,
    circleCode,
    source: 'ezytm'
  };
}

module.exports = {
  parseSetCookie,
  getAuthCookieForAccount,
  submitEzytmPage,
  lookupOperatorEzytmHttp,
  accountCookieMap
};
