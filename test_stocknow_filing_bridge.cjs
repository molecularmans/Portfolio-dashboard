const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function bridge() {
  const env = {console, Utilities:{formatDate: d => new Date(d.getTime()+9*3600000).toISOString().slice(0,10)}};
  vm.createContext(env);
  vm.runInContext(fs.readFileSync('scripts/StockNow_Dashboard_Filings.gs','utf8'),env);
  return env;
}
function tools({risk='',missing=false}={}) {
  const cik='0001234567', symbol='NASDAQ:EXAMPLE', day='2026-11-05T00:00:00Z';
  const filing=(form,acc) => ({symbol,is_primary:true,source_type:'SEC',cik,document_type:form,source_id:acc,
    filing_id:'SEC:'+acc,filing_date:day,attachments:[]});
  const quarterly=filing('10-Q','0001234567-26-000001'), event=filing('8-K','0001234567-26-000002');
  const exhibit=event.filing_id+'-2'; event.attachments=[{document_type:'EX-99.1',filing_id:exhibit}];
  return (name,args) => {
    if(name==='get_stock_profile') return {symbol,profile:{cik},recent_earnings:{results:[]}};
    if(name==='get_stock_financials') return {company:{statements:{results:[{reporting_standard:'US_GAAP',
      currency:'USD',timeframe:'QUARTERLY',fs_div:'CFS',period_end:'2026-09-30',revenue:140,operating_income:35,fiscal_year:2026,fiscal_quarter:3}]}}};
    if(name==='get_filings') return {results:args.form_type==='10-Q'?[quarterly]:args.form_type==='8-K'?[event]:[]};
    if(name==='read_filing') {
      let content=args.filing_id===quarterly.filing_id?'Annual report. '.repeat(500)+risk :
        args.filing_id===event.filing_id?'SEC Item 2.02. Item 9.01.':'Raises full-year guidance. Demand is strengthening. '+'Reported results. '.repeat(60);
      return {filing_id:args.filing_id,offset:0,content,returned_chars:content.length,total_chars:content.length,has_more:missing,
        next_offset:missing?0:null,truncated:missing};
    }
    throw Error('unexpected upstream call');
  };
}

test('only derived public facts leave the authenticated project',() => {
  const b=bridge(), one=b.leaderStockNowCompany_(tools(),'NASDAQ:EXAMPLE',{}, {reported_on:'2026-11-06',accession:'test'},
    '2026-12-01',Date.now()+60000);
  assert.equal(one.review.risk.value,'screened');
  assert.equal(one.review.source,'StockNow SEC');
  assert.equal(one.review.guidance.value,'up');
  assert.equal(one.review.demand.value,'up');
  assert.equal(one.review.checked,'2026-12-01');
  assert.equal(one.quarters[0][1],35);
  assert.match(one.review.risk.url,/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1234567\//);
  assert.doesNotMatch(JSON.stringify(one),/Annual report\.|Reported results\.|Raises full-year/);
});
test('a material weakness is flagged and incomplete content never gains a review date',()=>{
  const b=bridge(),args=['NASDAQ:EXAMPLE',{}, {},'2026-12-01',Date.now()+60000];
  assert.equal(b.leaderStockNowCompany_(tools({risk:'We identified a material weakness.'}),...args).review.risk.value,'flagged');
  assert.equal(b.leaderStockNowCompany_(tools({missing:true}),...args).review,undefined);
});
test('installation is idempotent and only its own trigger is added',()=>{
  const b=bridge(); let triggers=[],runs=0;
  b.PropertiesService={getScriptProperties:()=>({getProperty:()=>true})};
  b.stockNowSession_=()=>({});
  b.stockNowRefreshDashboardFilings=()=>runs++;
  b.ScriptApp={getProjectTriggers:()=>triggers,newTrigger:n=>({timeBased:()=>({everyMinutes:x=>({create:()=>{
    assert.equal(x,15);triggers.push({getHandlerFunction:()=>n});}})})})};
  b.stockNowInstallDashboardFilings(); b.stockNowInstallDashboardFilings();
  assert.equal(triggers.length,1); assert.equal(runs,2);
});
test('a completed source packet is published only for the current public watchlist',()=>{
  const b=bridge(), packet={version:1,sec_access:{},records:{EXAMPLE:{sector_etf:'XLK'},REMOVED:{}}};
  const copy=o=>JSON.parse(JSON.stringify(o));
  b.LockService={getScriptLock:()=>({tryLock:()=>true,releaseLock:()=>{}})};
  b.PropertiesService={getScriptProperties:()=>({getProperty:k=>k==='DASHBOARD_GITHUB_TOKEN'?'fixture':null,setProperty:()=>{}})};
  b.dashboardTickers_=()=>['EXAMPLE']; b.DASH_EARN_PATH='earnings';b.DASH_EARN_BRANCH='main';
  b.dashboardGithubRead_=path=>({sha:'unchanged',url:'https://api.github.com/example',value:
      path==='data/user_config.json'?{watchlist:[]}:path==='data/watchlist_screen.json'?{screens:{W:{results:{EXAMPLE:{cycle:{state:'candidate'}}}}}}:
      path==='earnings'?{records:{EXAMPLE:{reported_on:'2026-11-06'}}}:copy(packet)});
  b.stockNowSession_=()=>({});b.dashboardCorporateSymbol_=()=>'NASDAQ:EXAMPLE';
  b.stockNowResultsCall_=(_session,name,args)=>tools()(name,args);
  b.Utilities.formatDate=(d)=>d instanceof Date?'2026-12-01':'2026-12-01';
  b.Utilities.base64Encode=s=>Buffer.from(s).toString('base64');b.Utilities.Charset={UTF_8:'utf8'};
  let writes=0;
  b.UrlFetchApp={fetch:(_u,opts)=>{
    const payload=JSON.parse(opts.payload);
    const saved=JSON.parse(Buffer.from(payload.content,'base64').toString('utf8'));
    assert.equal(saved.records.EXAMPLE.review.source,'StockNow SEC');
    assert.equal(saved.records.EXAMPLE.sector_etf,'XLK');
    assert.equal(saved.records.REMOVED,undefined);assert.equal(saved.version,1);writes++;
    return {getResponseCode:()=>200};
  }};
  b.stockNowRefreshDashboardFilings();
  assert.equal(writes,1);
});
