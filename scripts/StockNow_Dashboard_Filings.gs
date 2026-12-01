// Stocknow Earning Report의 기존 Apps Script 프로젝트에 새 파일로 추가합니다.
// 기존 StockNow OAuth 및 DASHBOARD_GITHUB_TOKEN을 사용합니다.
// 최초 1회 stockNowInstallDashboardFilings를 실행하면 갱신이 시작됩니다.
function stockNowInstallDashboardFilings() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('DASHBOARD_GITHUB_TOKEN')) throw new Error('기존 대시보드 GitHub 설정을 확인하세요.');
  stockNowSession_();
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'stockNowRefreshDashboardFilings')) {
    ScriptApp.newTrigger('stockNowRefreshDashboardFilings').timeBased().everyMinutes(15).create();
  }
  stockNowRefreshDashboardFilings();
}

function stockNowRefreshDashboardFilings() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(500)) return;
  try {
    const path = 'data/leader_research.json';
    const cfg = dashboardGithubRead_('data/user_config.json');
    const allowed = dashboardTickers_(cfg.value);
    const screens = dashboardGithubRead_('data/watchlist_screen.json').value.screens;
    const weekly = (screens.W || {}).results || {};
    const earnings = dashboardGithubRead_(DASH_EARN_PATH).value.records;
    const snapshot = dashboardGithubRead_(path).value;
    if (snapshot.version !== 1 || !snapshot.records || !earnings) throw new Error('대시보드 자료 형식 확인 필요');
    const props = PropertiesService.getScriptProperties();
    const today = Utilities.formatDate(new Date(),'Asia/Seoul','yyyy-MM-dd');
    const attempts = JSON.parse(props.getProperty('leader_filing_attempts_v1') || '{}');
    const watch = allowed.filter(t => (weekly[t] && weekly[t].cycle) && ['candidate','emerging'].includes(weekly[t].cycle.state)
      && !(snapshot.records[t] || {}).nonissuer && /^[A-Z][A-Z0-9.-]{0,9}$/.test(t));
    const queue = watch.filter(t => {
      const review = (snapshot.records[t] || {}).review || {};
      const key = (earnings[t] || {}).accession || null;
      if (review.source === 'StockNow SEC' && review.checked === today && review.last_earnings === key) return false;
      const a = attempts[t];
      return !a || a.accession !== key || Date.now()-a.time > 3*60*60*1000;
    });
    if (!queue.length) return;
    const session = stockNowSession_();
    const changes = {};
    const until = Date.now() + 210000;
    for (const ticker of queue.slice(0,6)) {
      if (Date.now() >= until) break;
      const er = earnings[ticker] || {};
      try {
        const symbol = dashboardCorporateSymbol_(session,ticker,null,new Set(),props);
        if (!symbol) throw new Error('미국 기업 티커 미확인');
        const call = (method,args) => stockNowResultsCall_(session,method,args);
        changes[ticker] = leaderStockNowCompany_(call,symbol,snapshot.records[ticker] || {},er,today,until);
        if (!changes[ticker] || !changes[ticker].review) throw new Error('공시 확인 보류');
        delete attempts[ticker];
      } catch (err) {
        attempts[ticker] = {time:Date.now(),accession:er.accession || null};
        console.warn(ticker+' 공시 점검 보류');
      }
    }
    Object.keys(attempts).forEach(t => { if (!watch.includes(t) || Date.now()-attempts[t].time > 86400000) delete attempts[t]; });
    props.setProperty('leader_filing_attempts_v1',JSON.stringify(attempts));
    // An unavailable filing may still supply new financial statements.
    Object.keys(changes).forEach(t => {
      const patch=changes[t], old=snapshot.records[t] || {};
      if (!patch || Object.keys(patch).every(k => JSON.stringify(patch[k]) === JSON.stringify(old[k]))) delete changes[t];
    });
    if (!Object.keys(changes).length) return;
    for (let i=0;i<2;i++) {
      const config = dashboardGithubRead_('data/user_config.json');
      const fresh = dashboardGithubRead_(path);
      if (fresh.value.version !== 1 || !fresh.value.records) throw new Error('리서치 자료 형식 확인 필요');
      const whitelist = new Set(dashboardTickers_(config.value));
      // Only merge verified public fields into the latest repository snapshot.
      Object.keys(fresh.value.records).forEach(t => { if (!whitelist.has(t)) delete fresh.value.records[t]; });
      Object.entries(changes).forEach(([ticker,change]) => {
        if (!change || !whitelist.has(ticker)) return;
        const target = fresh.value.records[ticker] || {};
        if (change.review && (target.review || {}).checked > change.review.checked) delete change.review;
        if (change.quarters && target.quarters && target.quarters.length &&
            target.quarters.some(q => q[0] > change.quarters[0][0])) {
          delete change.quarters; delete change.fiscal_period; delete change.as_of;
        }
        fresh.value.records[ticker] = Object.assign(target,change);
      });
      if (dashboardGithubRead_('data/user_config.json').sha !== config.sha) continue;
      const records = fresh.value.records;
      const lines = Object.keys(records).sort().map(t => '    '+JSON.stringify(t)+': '+JSON.stringify(records[t]));
      const envelope = Object.assign({},fresh.value);
      delete envelope.records;
      const body = JSON.stringify(envelope,null,2).replace(/\n}$/,',\n  "records": {\n')+lines.join(',\n')+'\n  }\n}\n';
      const token = props.getProperty('DASHBOARD_GITHUB_TOKEN');
      const res = UrlFetchApp.fetch(fresh.url,{method:'put',contentType:'application/json',muteHttpExceptions:true,
        headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json'},payload:JSON.stringify({
          sha:fresh.sha,branch:DASH_EARN_BRANCH,message:'Sync public candidate filing evidence from StockNow',
          content:Utilities.base64Encode(body,Utilities.Charset.UTF_8)})});
      if (res.getResponseCode() === 200) return;
      if (![409,422].includes(res.getResponseCode())) throw new Error('GitHub 공시 반영 실패 HTTP '+res.getResponseCode());
    }
    throw new Error('저장 중 자료가 변경되었습니다. 다음 실행에서 재시도합니다.');
  } finally { lock.releaseLock(); }
}

function leaderStockNowCompany_(call,symbol,previous,earnings,today,until) {
  const issuer = call('get_stock_profile',{symbol});
  const cik = String((issuer.profile || {}).cik || '');
  if (!/^\d{1,10}$/.test(cik) || issuer.symbol !== symbol) throw new Error('기업 식별값 미확인');
  const result = {cik:cik.padStart(10,'0')};
  const reports = ((issuer.recent_earnings || {}).results || []).filter(e => e.symbol === symbol &&
      e.eps != null && e.revenue != null && /^Q[1-4]$/.test(e.fiscal_period) && e.fiscal_year && e.event_at)
      .map(e => ({period:'FY'+e.fiscal_year+' '+e.fiscal_period,
        reported_on:Utilities.formatDate(new Date(e.event_at),'Asia/Seoul','yyyy-MM-dd')}))
      .filter(e => e.reported_on <= today).sort((a,b) => b.reported_on.localeCompare(a.reported_on));
  if (reports.length) result.reported = reports[0];
  let fin={};
  try {
    fin=call('get_stock_financials',{symbol,period:'quarterly',statement:'income',count:24});
  } catch (err) { console.warn(symbol+' 분기 재무자료 갱신 보류'); }
  const series = (((fin.company || {}).statements || {}).results || []).filter(r =>
    r.reporting_standard === 'US_GAAP' && r.currency === 'USD' && r.timeframe === 'QUARTERLY'
    && r.fs_div === 'CFS' && /^\d{4}-\d\d-\d\d$/.test(r.period_end) && r.period_end <= today
    && Number.isFinite(r.revenue) && (r.operating_income == null || Number.isFinite(r.operating_income)));
  series.sort((a,b) => b.period_end.localeCompare(a.period_end));
  if (series.length) {
    result.quarters = series.map(r => [r.period_end,r.operating_income == null ? null : r.operating_income,r.revenue]);
    result.fiscal_period = 'FY'+series[0].fiscal_year+' Q'+series[0].fiscal_quarter;
    result.as_of = today;
  }
  const lower = new Date(Date.parse(today+'T12:00:00Z')-135*86400000).toISOString().slice(0,10);
  function filings(form) {
    if (Date.now() >= until) throw new Error('다음 실행에서 재시도');
    const response = call('get_filings',{symbol,form_type:form,start_date:lower,end_date:today,limit:100,include_summary:false});
    if (!Array.isArray(response.results)) throw new Error('공시 목록 미확인');
    const rows = response.results.filter(r => r.symbol === symbol && r.is_primary && r.source_type === 'SEC'
      && Number(r.cik) === Number(cik) && r.document_type === form && /^\d{10}-\d{2}-\d{6}$/.test(r.source_id)
      && r.filing_date && r.filing_date.slice(0,10) >= lower && r.filing_date.slice(0,10) <= today);
    if (response.results.length >= 100 && !rows.some(r => r.filing_date.slice(0,10) === lower) &&
        !response.results.some(r => r.source_type === 'SEC' && r.document_type === form && r.filing_date && r.filing_date.slice(0,10) < lower))
      throw new Error('공시 목록 범위 미확인');
    return rows.sort((a,b) => b.filing_date.localeCompare(a.filing_date));
  }
  const periods = filings('10-Q').concat(filings('10-K')).sort((a,b) => b.filing_date.localeCompare(a.filing_date));
  const quarter = periods[0];
  if (!quarter) return result;
  const events = filings('8-K');
  const adverse = filings('424B5').concat(filings('NT 10-Q'),filings('NT 10-K')).sort((a,b) => b.filing_date.localeCompare(a.filing_date));
  const link = r => 'https://www.sec.gov/Archives/edgar/data/'+Number(cik)+'/'+r.source_id.replace(/-/g,'')+'/'+r.source_id+'-index.htm';
  const mark = (value,r) => ({value,date:r.filing_date.slice(0,10),url:link(r),form:r.document_type});
  const old = previous.review || {};
  const same = (old.risk || {}).url === link(quarter) && (old.risk || {}).date === quarter.filing_date.slice(0,10);
  let risk = adverse.length ? mark('flagged',adverse[0]) : null;
  if (!risk) {
    if (same && ['screened','flagged'].includes(old.risk.value)) {
      risk = mark(old.risk.value,quarter);
    } else {
      const text = leaderStockNowText_(call,quarter.filing_id,until);
      if (!text || text.length < 5000) return result;
      const danger = /substantial doubt (?:exists )?(?:about|regarding) (?:our|the company.s) ability to continue as a going concern|(?:we|management) (?:identified|concluded that (?:there (?:is|was)|we had)) (?:a |one or more )?material weakness/i;
      risk = mark(danger.test(text)?'flagged':'screened',quarter);
    }
    if (risk.value === 'screened') {
      for (const event of events) {
        if (same && old.checked && event.filing_date.slice(0,10) < old.checked) continue;
        const text = leaderStockNowText_(call,event.filing_id,until);
        if (!text || !/\bitem\s+\d\.\d{2}\b/i.test(text)) return result;
        if (/\bitem\s+(?:1\.03|2\.04|3\.01|4\.02)\b/i.test(text)) {risk=mark('flagged',event);break;}
      }
    }
  }
  const review = Object.assign({},old,{source:'StockNow SEC',risk,checked:today,last_earnings:earnings.accession || null});
  const reported = [earnings.reported_on,(result.reported || {}).reported_on].filter(Boolean).sort().pop();
  const eligible = events.filter(ev => reported && Math.abs(Date.parse(ev.filing_date)-Date.parse(reported)) <= 3*86400000
    && (ev.attachments || []).some(a => /^EX-99(?:\.0?1)?$/.test(a.document_type || '')));
  eligible.sort((a,b) => Math.abs(Date.parse(a.filing_date)-Date.parse(reported))-Math.abs(Date.parse(b.filing_date)-Date.parse(reported)));
  const event = eligible[0];
  if (event && review.release_accession !== event.source_id) {
    const ex = event.attachments.find(a => /^EX-99\.0?1$/.test(a.document_type)) || event.attachments.find(a => a.document_type === 'EX-99');
    let release = null;
    try { release = leaderStockNowText_(call,ex.filing_id,until); }
    catch (err) { console.warn(symbol+' 실적 발표 첨부자료 갱신 보류'); }
    if (release && release.length > 800) {
      ['guidance','demand','forward'].forEach(k => {delete review[k];});
      const up = /\b(?:raises|raised|raising|increases|increased) (?:its |our |the )?(?:(?:full.year|fiscal.year|annual|fy\s?\d+|revenue|earnings|financial|profit|202\d)\s+){0,4}(?:guidance|outlook)/i;
      const down = /\b(?:lowers|lowered|reduces|reduced|withdraws) (?:its |our |the )?(?:(?:full.year|annual|fiscal.year|financial|revenue|earnings|202\d)\s+){0,4}(?:guidance|outlook)/i;
      const rising = /(?:demand|bookings|orders|backlog) (?:growth )?(?:has |is |was |continued to )?(?:accelerat(?:ed|ing)|strengthen(?:ed|ing))/i;
      const falling = /(?:demand|bookings|orders|backlog) (?:growth )?(?:has |is |was )?(?:weaken(?:ed|ing)|decelerat(?:ed|ing)|declin(?:ed|ing))/i;
      for (const [key,pos,neg] of [['guidance',up,down],['demand',rising,falling]]) {
        const a=pos.test(release), b=neg.test(release);
        if (a !== b) review[key]=mark(a?'up':'down',event);
      }
      const fwd = /(?:next|upcoming) (?:fiscal )?quarter[^.;]{0,90}?(?<!non-)(?<!non )\bgaap operating income (?:is expected to |will |to )?(grow|increase|decline|decrease) (?:by )?(\d+(?:\.\d+)?)\s*% (?:year.over.year|from (?:the )?(?:prior|previous).year)/i.exec(release);
      if (fwd && series.length) {
        const end = new Date(Date.parse(series[0].period_end+'T12:00:00Z')+91*86400000);
        review.forward={oi_yoy:Number(fwd[2])*(/decline|decrease/i.test(fwd[1])?-1:1),period_end:end.toISOString().slice(0,10),date:event.filing_date.slice(0,10),url:link(event)};
      }
      review.release_accession=event.source_id;
    }
  }
  result.review = review;
  return result;
}

function leaderStockNowText_(call,id,until) {
  let offset=0;
  const chunks=[];
  while (Date.now() < until) {
    const page=call('read_filing',{filing_id:id,offset,max_chars:95000});
    if (page.filing_id !== id || typeof page.content !== 'string' || !page.content || page.offset !== offset) return null;
    chunks.push(page.content);
    if (page.has_more === false) {
      if (Number.isSafeInteger(page.total_chars) && offset + page.returned_chars < page.total_chars) return null;
      return chunks.join('').replace(/[*_\s]+/g,' ');
    }
    if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset) return null;
    offset=page.next_offset;
  }
  return null;
}
