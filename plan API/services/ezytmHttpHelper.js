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
  const username = (account && account.username) || process.env.PLANAPI_USERNAME || '8840457632';
  const password = (account && account.password) || process.env.PLANAPI_PASSWORD || '123456';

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
 * Authenticates via rotation pool, loads `pagePath`, submits form params built by `buildParamsFn(html)`,
 * and returns `{ html, account }` for downstream parsing.
 */
async function submitEzytmPage(pagePath, buildParamsFn, timeoutMs = 4000) {
  const cleanPath = pagePath.startsWith('/') ? pagePath : `/${pagePath}`;
  const targetUrl = `https://planapi.in${cleanPath}`;
  const account = await ezytmAccountService.getNextActiveAccount();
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
}

module.exports = {
  parseSetCookie,
  getAuthCookieForAccount,
  submitEzytmPage,
  accountCookieMap
};
