// ========================================
// AI宿泊業エリア分析 v1.0 — ホテル・旅館特化版
// Cloudflare Workers Proxy経由でGemini API + e-Stat API
// URL入力 + エリア名入力（都道府県・市区町村）対応
// ========================================

var WORKER_BASE = 'https://house-search-proxy.ai-fudosan.workers.dev';
var CORS_PROXIES = [
  { name: 'corsproxy.io', build: function(u) { return 'https://corsproxy.io/?' + encodeURIComponent(u); } },
  { name: 'allorigins', build: function(u) { return 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u); } },
  { name: 'codetabs', build: function(u) { return 'https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(u); } }
];
var _crawledAddresses = [];
var _crawlDebugInfo = { pages: [], scoredLinks: [], addresses: [] };
var _activeProxy = '';

// ---- 宿泊業専用設定 ----
var HOTEL_CONFIG = {
  name: 'ホテル・旅館・宿泊業',
  icon: '🏨',
  color: '#3b82f6',
  estatDataSets: [
    { id: '0003313520', name: '延べ宿泊者数（都道府県別）', key: 'guest_nights' },
    { id: '0003313904', name: '客室稼働率（施設タイプ別）', key: 'occupancy_rate' },
    { id: '0003317699', name: '外国人延べ宿泊者数', key: 'foreign_guests' },
    { id: '0003313483', name: '宿泊施設数', key: 'facility_count' }
  ],
  kpis: ['客室稼働率', '延べ宿泊者数', '外国人宿泊者比率', 'ADR(平均客室単価)', 'RevPAR'],
  marketJsonTemplate: {
    accommodation_market: { total_guest_nights: 0, domestic_guest_nights: 0, foreign_guest_nights: 0, occupancy_rate_pct: 0, adr: 0, revpar: 0, source: '推計' },
    competition: { hotel_count: 0, ryokan_count: 0, total_rooms: 0, per_10k_population: 0, new_openings_1yr: 0 },
    tourism_profile: { annual_tourists: 0, foreign_tourist_pct: 0, business_trip_pct: 0, avg_stay_nights: 0, peak_season: '' },
    potential: { target_population: 0, tourism_growth_rate: 0, inbound_demand_index: 0, mice_potential: 0, ai_insight: '' }
  }
};

// ---- Prefecture Codes ----
var PREFECTURE_CODES = {
  '北海道':'01','青森県':'02','岩手県':'03','宮城県':'04','秋田県':'05',
  '山形県':'06','福島県':'07','茨城県':'08','栃木県':'09','群馬県':'10',
  '埼玉県':'11','千葉県':'12','東京都':'13','神奈川県':'14','新潟県':'15',
  '富山県':'16','石川県':'17','福井県':'18','山梨県':'19','長野県':'20',
  '岐阜県':'21','静岡県':'22','愛知県':'23','三重県':'24','滋賀県':'25',
  '京都府':'26','大阪府':'27','兵庫県':'28','奈良県':'29','和歌山県':'30',
  '鳥取県':'31','島根県':'32','岡山県':'33','広島県':'34','山口県':'35',
  '徳島県':'36','香川県':'37','愛媛県':'38','高知県':'39','福岡県':'40',
  '佐賀県':'41','長崎県':'42','熊本県':'43','大分県':'44','宮崎県':'45',
  '鹿児島県':'46','沖縄県':'47'
};

// ---- State ----
var analysisData = null;

// ---- DOM References ----
var urlInput = document.getElementById('url-input');
var analyzeBtn = document.getElementById('analyze-btn');
var errorMsg = document.getElementById('error-msg');
var progressSection = document.getElementById('progress-section');
var resultsSection = document.getElementById('results-section');
var resultsContent = document.getElementById('results-content');
var progressLogContent = document.getElementById('progress-log-content');
var settingsModal = document.getElementById('settings-modal');

// ---- Gemini API ----
var _lastGeminiCall = 0;
var _geminiMinInterval = 6000;

async function callGemini(prompt) {
  var now = Date.now();
  var elapsed = now - _lastGeminiCall;
  if (_lastGeminiCall > 0 && elapsed < _geminiMinInterval) {
    var waitMs = _geminiMinInterval - elapsed;
    addLog('  ⏳ API間隔調整 ' + Math.ceil(waitMs/1000) + '秒...', 'info');
    await new Promise(function(r) { setTimeout(r, waitMs); });
  }
  _lastGeminiCall = Date.now();

  var maxRetries = 5;
  for (var attempt = 0; attempt <= maxRetries; attempt++) {
    var res = await fetch(WORKER_BASE + '/api/gemini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: prompt })
    });

    if (res.status === 429 && attempt < maxRetries) {
      var waitSec = 10 * (attempt + 1);
      addLog('  API制限検知、' + waitSec + '秒後にリトライ... (' + (attempt + 1) + '/' + maxRetries + ')', 'info');
      await new Promise(function(r) { setTimeout(r, waitSec * 1000); });
      _lastGeminiCall = Date.now();
      continue;
    }

    var data = await res.json();
    if (!res.ok) {
      var errMessage = (data.error && typeof data.error === 'string') ? data.error : (data.error && data.error.message) || ('API Error: ' + res.status);
      throw new Error(errMessage);
    }
    return data.text || '';
  }
}

// ---- e-Stat API ----
async function fetchEstatPopulation(prefecture, city) {
  var prefCode = PREFECTURE_CODES[prefecture];
  if (!prefCode) return null;
  addLog('e-Stat APIから人口データを取得中...', 'info');
  try {
    var url = WORKER_BASE + '/api/estat/population?statsDataId=0003448233&cdArea=' + prefCode + '000&limit=100';
    var res = await fetch(url);
    if (!res.ok) throw new Error('e-Stat API HTTP ' + res.status);
    var data = await res.json();
    var result = data.GET_STATS_DATA && data.GET_STATS_DATA.STATISTICAL_DATA;
    if (!result || !result.DATA_INF || !result.DATA_INF.VALUE) {
      url = WORKER_BASE + '/api/estat/population?statsDataId=0003448233&cdArea=' + prefCode + '&limit=100';
      res = await fetch(url);
      data = await res.json();
      result = data.GET_STATS_DATA && data.GET_STATS_DATA.STATISTICAL_DATA;
    }
    if (!result || !result.DATA_INF || !result.DATA_INF.VALUE) {
      addLog('e-Stat: 該当データがありません。AI推計に切り替えます。', 'info');
      return null;
    }
    var values = result.DATA_INF.VALUE;
    var population = null, households = null;
    for (var i = 0; i < values.length; i++) {
      var v = values[i];
      var val = parseInt(v.$, 10);
      if (isNaN(val)) continue;
      if (v['@tab'] === '020' || (v['@cat01'] && v['@cat01'].indexOf('0010') >= 0)) {
        if (!population || val > 100) population = val;
      }
      if (v['@tab'] === '040' || (v['@cat01'] && v['@cat01'].indexOf('0020') >= 0)) {
        if (!households || val > 100) households = val;
      }
    }
    if (population) {
      addLog('e-Stat: 人口データ取得成功 (' + formatNumber(population) + '人)', 'success');
      return { total_population: population, households: households || Math.round(population / 2.3), source: 'e-Stat 国勢調査', from_estat: true };
    }
    return null;
  } catch (e) {
    console.warn('[e-Stat] Error:', e);
    addLog('e-Stat API接続エラー: ' + e.message + '。AI推計に切り替えます。', 'info');
    return null;
  }
}

async function fetchEstatGeneric(statsDataId, cdArea, limit) {
  if (!statsDataId) return null;
  try {
    var url = WORKER_BASE + '/api/estat/query?statsDataId=' + statsDataId + '&cdArea=' + (cdArea || '') + '&limit=' + (limit || '100');
    var res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    var data = await res.json();
    var result = data.GET_STATS_DATA && data.GET_STATS_DATA.STATISTICAL_DATA;
    if (!result || !result.DATA_INF || !result.DATA_INF.VALUE) return null;
    return result.DATA_INF.VALUE;
  } catch (e) {
    console.warn('[e-Stat Generic] Error:', e);
    return null;
  }
}

// 宿泊業用e-Statデータを一括取得
async function fetchEstatForHotel(prefCode, cityCode) {
  var results = {};

  // 人口・世帯
  var pref = null;
  for (var p in PREFECTURE_CODES) {
    if (PREFECTURE_CODES[p] === prefCode) { pref = p; break; }
  }
  if (pref) {
    results.population = await fetchEstatPopulation(pref, cityCode || '');
  }

  // 宿泊業専用データ
  var estatDataSets = HOTEL_CONFIG.estatDataSets;
  for (var i = 0; i < estatDataSets.length; i++) {
    var ds = estatDataSets[i];
    addLog('  e-Stat: ' + ds.name + ' を取得中...', 'info');
    var rawValues = await fetchEstatGeneric(ds.id, prefCode + '000');
    if (rawValues) {
      results[ds.key] = rawValues;
      addLog('  e-Stat: ' + ds.name + ' 取得成功 (' + rawValues.length + '件)', 'success');
    } else {
      addLog('  e-Stat: ' + ds.name + ' データなし', 'info');
    }
  }

  return results;
}

// ---- Fetch Page via CORS Proxy ----
var IMPORTANT_PATH_KEYWORDS = [
  'company', 'about', 'corporate', 'profile', 'access', 'overview',
  'summary', 'gaiyou', 'kaisya', 'info', 'office',
  '会社概要', '会社案内', '企業情報', '事業所', 'greeting',
  'room', 'rooms', 'plan', 'facility', 'spa', 'onsen',
  '客室', '施設', 'プラン', '温泉', 'アクセス', '宿泊'
];

var _stickyProxyIdx = -1;

async function fetchSinglePage(url) {
  var order = [];
  if (_stickyProxyIdx >= 0) {
    order.push(_stickyProxyIdx);
    for (var i = 0; i < CORS_PROXIES.length; i++) { if (i !== _stickyProxyIdx) order.push(i); }
  } else {
    for (var i = 0; i < CORS_PROXIES.length; i++) order.push(i);
  }
  for (var oi = 0; oi < order.length; oi++) {
    var p = order[oi];
    var proxy = CORS_PROXIES[p];
    try {
      var proxyUrl = proxy.build(url);
      var timeout = (oi === 0 && _stickyProxyIdx >= 0) ? 15000 : 10000;
      var res = await fetch(proxyUrl, { signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var html = await res.text();
      if (html && html.length > 100) {
        _stickyProxyIdx = p;
        _activeProxy = proxy.name;
        return html;
      }
    } catch (e) {
      console.warn('[Fetch/' + proxy.name + '] Failed: ' + url + ' - ' + e.message);
      if (oi === 0 && _stickyProxyIdx >= 0) { _stickyProxyIdx = -1; }
    }
  }
  return null;
}

function extractTextFromHtml(html) {
  var parser = new DOMParser();
  var doc = parser.parseFromString(html, 'text/html');
  doc.querySelectorAll('script, style, noscript, iframe, svg').forEach(function(el) { el.remove(); });
  var text = (doc.body && doc.body.textContent) || '';
  return text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n').trim();
}

function extractLinks(html, baseUrl) {
  var links = [];
  var seen = {};
  var base;
  try { base = new URL(baseUrl); } catch(e) { return []; }
  var linkRegex = /<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = linkRegex.exec(html)) !== null) {
    try {
      var href = m[1];
      if (!href || href.charAt(0) === '#' || href.indexOf('mailto:') === 0 || href.indexOf('tel:') === 0) continue;
      var resolved = new URL(href, baseUrl);
      if (resolved.hostname !== base.hostname) continue;
      var path = resolved.pathname.toLowerCase();
      if (/\.(jpg|jpeg|png|gif|svg|pdf|zip|doc|mp4|mp3)$/i.test(path)) continue;
      var key = resolved.origin + resolved.pathname;
      if (seen[key]) continue;
      seen[key] = true;
      var linkText = m[2].replace(/<[^>]+>/g, '').trim();
      links.push({ url: key, path: path, text: linkText.slice(0, 50) });
    } catch(e) {}
  }
  return links;
}

function scoreLink(link) {
  var score = 0;
  var path = link.path;
  var text = link.text;
  for (var i = 0; i < IMPORTANT_PATH_KEYWORDS.length; i++) {
    if (path.indexOf(IMPORTANT_PATH_KEYWORDS[i]) >= 0) score += 10;
    if (text.indexOf(IMPORTANT_PATH_KEYWORDS[i]) >= 0) score += 5;
  }
  if (text.indexOf('会社概要') >= 0 || text.indexOf('会社案内') >= 0) score += 20;
  if (text.indexOf('客室') >= 0 || text.indexOf('お部屋') >= 0) score += 20;
  if (text.indexOf('温泉') >= 0 || text.indexOf('大浴場') >= 0) score += 15;
  if (text.indexOf('施設') >= 0 || text.indexOf('館内') >= 0) score += 15;
  if (text.indexOf('プラン') >= 0 || text.indexOf('料金') >= 0) score += 12;
  if (text.indexOf('アクセス') >= 0 || text.indexOf('所在地') >= 0) score += 15;
  if (text.indexOf('宴会') >= 0 || text.indexOf('会議') >= 0) score += 10;
  if (text.indexOf('レストラン') >= 0 || text.indexOf('食事') >= 0) score += 10;
  var depth = (path.match(/\//g) || []).length;
  if (depth > 4) score -= 3;
  return score;
}

async function crawlSite(url) {
  addLog('トップページを取得中...', 'info');
  var topHtml = await fetchSinglePage(url);
  if (!topHtml) {
    _crawlDebugInfo = { pages: [{ url: url, status: 'FAILED', size: 0, text: 'トップページ' }], scoredLinks: [], addresses: [] };
    addLog('トップページの取得に失敗しました', 'info');
    return null;
  }
  var topText = extractTextFromHtml(topHtml);
  addLog('トップページ取得完了 (' + topText.length + '文字)', 'success');
  _crawlDebugInfo = { pages: [{ url: url, status: 'OK (' + _activeProxy + ')', size: topHtml.length, text: 'トップページ' }], scoredLinks: [], addresses: [] };
  var allHtmlSources = [topHtml];
  var links = extractLinks(topHtml, url);
  addLog('内部リンク ' + links.length + '件を検出', 'info');
  var allLinks = links.map(function(link) {
    return { url: link.url, path: link.path, text: link.text, score: scoreLink(link) };
  }).filter(function(link) {
    return link.url !== url && link.url !== url + '/';
  }).sort(function(a, b) { return b.score - a.score; });
  var maxSubPages = Math.min(allLinks.length, 100);
  var allTexts = ['【トップページ】\n' + topText.slice(0, 3000)];
  var _crawledPages = [{ name: 'トップページ', url: url, chars: topText.length, status: 'OK' }];
  addLog('巡回対象: ' + maxSubPages + 'ページ', 'info');
  for (var i = 0; i < maxSubPages; i++) {
    var subLink = allLinks[i];
    addLog('[' + (i+1) + '/' + maxSubPages + '] ' + (subLink.text || subLink.path));
    var subHtml = await fetchSinglePage(subLink.url);
    if (subHtml) {
      allHtmlSources.push(subHtml);
      var subText = extractTextFromHtml(subHtml);
      if (subText.length > 50) {
        var pageName = subLink.text || subLink.path;
        var summary = extractPageSummary(subHtml);
        allTexts.push('【' + pageName + '】\n' + subText.slice(0, 2000));
        _crawledPages.push({ name: pageName, url: subLink.url, chars: subText.length, status: 'OK', summary: summary });
      }
      _crawlDebugInfo.pages.push({ url: subLink.url, status: 'OK', size: subHtml.length, text: subLink.text });
    } else {
      _crawledPages.push({ name: subLink.text || subLink.path, url: subLink.url, chars: 0, status: 'FAILED' });
    }
  }
  _crawlDebugInfo.crawledPages = _crawledPages;
  addLog('合計 ' + _crawledPages.filter(function(p) { return p.status === 'OK'; }).length + '/' + (maxSubPages + 1) + ' ページ取得完了', 'success');

  var allAddrs = [];
  var seenZips = {};
  var topAddrs = extractAddressesFromHtml(topHtml, 'トップページ');
  topAddrs.forEach(function(a) { if (!seenZips[a.zip]) { seenZips[a.zip] = true; allAddrs.push(a); } });
  allHtmlSources.forEach(function(srcHtml, idx) {
    if (idx === 0) return;
    var pName = (_crawledPages[idx] && _crawledPages[idx].name) || 'ページ' + idx;
    var pageAddrs = extractAddressesFromHtml(srcHtml, pName);
    pageAddrs.forEach(function(a) { if (!seenZips[a.zip]) { seenZips[a.zip] = true; allAddrs.push(a); } });
  });
  _crawledAddresses = allAddrs;
  addLog('HTMLソースから住所 ' + _crawledAddresses.length + '件を直接検出', _crawledAddresses.length > 0 ? 'success' : 'info');

  var combined = allTexts.join('\n\n---\n\n');
  if (combined.length > 15000) combined = combined.slice(0, 15000);
  return combined;
}

function extractAddressesFromHtml(html, pageName) {
  if (!html) return [];
  var results = [];
  var seen = {};
  var plainText = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  var regex = /〒(\d{3}-?\d{4})\s*([^〒]{5,120})/g;
  var m;
  while ((m = regex.exec(plainText)) !== null) {
    var zip = m[1].trim();
    if (seen[zip]) continue;
    seen[zip] = true;
    var rawAddr = m[2].trim();
    var addrMatch = rawAddr.match(/^(.+?)(?:\s*(?:TEL|FAX|tel|fax|電話))/i);
    var address = addrMatch ? addrMatch[1].trim() : rawAddr;
    var telMatch = rawAddr.match(/(?:TEL|tel|電話)[\s:]*(\d[\d\-]+\d)/i);
    var tel = telMatch ? telMatch[1] : '';
    address = address.replace(/\s+/g, ' ').replace(/[\n\r]/g, '').trim();
    if (address.length < 5 || address.length > 100) continue;
    if (!address.match(/[都道府県市区町村郡]/)) continue;
    var matchPos = m.index;
    var ctxStart = Math.max(0, matchPos - 40);
    var ctxEnd = Math.min(plainText.length, matchPos + m[0].length + 40);
    var context = plainText.slice(ctxStart, ctxEnd).replace(/\s+/g, ' ').trim();
    results.push({ zip: '〒' + zip, address: address, tel: tel, page: pageName || '', context: context });
  }
  return results;
}

// ---- Progress Log ----
function addLog(message, type) {
  if (!type) type = 'normal';
  if (!progressLogContent) return;
  var div = document.createElement('div');
  div.className = 'log-item ' + type;
  div.textContent = '[' + new Date().toLocaleTimeString() + '] ' + message;
  progressLogContent.appendChild(div);
  progressLogContent.scrollTop = progressLogContent.scrollHeight;
}

function clearLogs() { if (progressLogContent) progressLogContent.innerHTML = ''; }

// ---- Main Analysis Flow ----
async function startAnalysis() {
  var input = urlInput.value.trim();
  if (!input) { showError('URLまたはエリア名を入力してください'); return; }
  if (isValidUrl(input)) return startUrlAnalysis(input);
  hideError();
  if (typeof searchArea === 'undefined') {
    showError('エリアデータベースが読み込まれていません。URLを入力してください。');
    return;
  }
  var candidates = searchArea(input);
  if (candidates.length === 0) {
    showError('「' + input + '」に一致するエリアが見つかりません。都道府県名や市区町村名を入力してください。');
    return;
  }
  if (candidates.length === 1) { startAreaOnlyAnalysis(candidates[0]); return; }
  showAreaSelectModal(candidates, input);
}

function showAreaSelectModal(candidates, inputText) {
  var listEl = document.getElementById('area-select-list');
  listEl.innerHTML = '';
  candidates.slice(0, 20).forEach(function(area) {
    var btn = document.createElement('button');
    btn.style.cssText = 'display:flex; align-items:center; gap:10px; padding:14px 18px; border:1px solid rgba(59,130,246,0.3); border-radius:12px; background:rgba(30,41,59,0.6); color:#fff; cursor:pointer; font-size:14px; transition:all 0.2s; text-align:left;';
    btn.innerHTML = '<span style="font-size:20px;">📍</span><div><div style="font-weight:700;">' + escapeHtml(area.fullLabel) + '</div><div style="font-size:11px; color:var(--text-muted);">' + (area.type === 'prefecture' ? '都道府県' : '市区町村') + '</div></div>';
    btn.addEventListener('mouseover', function() { btn.style.borderColor = 'rgba(59,130,246,0.6)'; btn.style.background = 'rgba(59,130,246,0.1)'; });
    btn.addEventListener('mouseout', function() { btn.style.borderColor = 'rgba(59,130,246,0.3)'; btn.style.background = 'rgba(30,41,59,0.6)'; });
    btn.addEventListener('click', function() {
      document.getElementById('area-select-modal').classList.remove('active');
      startAreaOnlyAnalysis(area);
    });
    listEl.appendChild(btn);
  });
  document.getElementById('area-select-modal').classList.add('active');
}

// ---- エリア名のみ分析 ----
async function startAreaOnlyAnalysis(area) {
  hideError(); hideResults(); showProgress(); setLoading(true); clearLogs();
  addLog('🏨 宿泊業エリア分析を開始します...', 'info');
  addLog('対象エリア: ' + area.fullLabel, 'info');
  addLog('モード: エリア直接指定（URL巡回スキップ）', 'info');
  try {
    completeStep('step-crawl');
    completeStep('step-analyze');
    activateStep('step-market');

    var prefCode = PREFECTURE_CODES[area.prefecture];
    var estatDataForArea = {};
    if (prefCode) { estatDataForArea = await fetchEstatForHotel(prefCode, area.city); }

    var areaForPrompt = { label: area.fullLabel, prefecture: area.prefecture, city: area.city, isHQ: true };
    var dummyAnalysis = {
      company: { name: area.fullLabel + ' 宿泊市場分析', business_type: '宿泊業', facility_type: '全般', room_count: '不明', price_range: '不明' }
    };

    addLog('宿泊市場データを取得中: ' + area.fullLabel);
    var marketPrompt = buildHotelMarketPrompt(dummyAnalysis, estatDataForArea, areaForPrompt);
    var marketRaw = await callGemini(marketPrompt);
    var marketData = normalizeMarketData(parseJSON(marketRaw));

    var areaEstatPop = estatDataForArea.population;
    if (areaEstatPop && areaEstatPop.from_estat) {
      if (!marketData.population) marketData.population = {};
      marketData.population.total_population = areaEstatPop.total_population;
      marketData.population.households = areaEstatPop.households;
      marketData.population.source = areaEstatPop.source;
    }

    addLog('宿泊市場データ取得完了', 'success');
    completeStep('step-market');
    activateStep('step-report');
    addLog('宿泊業分析レポート生成中...');
    await sleep(300);

    analysisData = {
      url: '', isAreaOnly: true,
      company: { name: area.fullLabel + ' 宿泊市場分析', business_type: '宿泊業（エリア分析）', main_services: '—', facility_type: '—', room_count: '—', price_range: '—', address: area.fullLabel, strengths: '', weaknesses: '', keywords: [] },
      industry: { id: 'hotel', name: 'ホテル・旅館・宿泊業', confidence: 1.0 },
      industryId: 'hotel',
      industryConfig: HOTEL_CONFIG,
      location: { prefecture: area.prefecture, city: area.city },
      markets: [{ area: areaForPrompt, data: marketData }],
      market: marketData,
      crossAreaInsight: null,
      timestamp: new Date().toISOString(),
      data_source: 'e-Stat + Gemini',
      extracted_addresses: []
    };

    renderResults(analysisData);
    addLog('宿泊業分析レポート作成完了！', 'success');
    completeStep('step-report');
    await sleep(300);
    hideProgress(); showResults();
  } catch (err) {
    console.error('Area analysis error:', err);
    addLog('エラー: ' + err.message, 'error');
    showError(err.message);
  } finally { setLoading(false); }
}

// ---- URL分析フロー ----
async function startUrlAnalysis(url) {
  hideError(); hideResults(); showProgress(); setLoading(true); clearLogs();
  addLog('🏨 宿泊業エリア分析を開始します...', 'info');
  addLog('APIプロキシ経由でGemini + e-Statを使用', 'info');
  try {
    activateStep('step-crawl');
    addLog('Webサイトを巡回中: ' + url);
    var pageContent = await crawlSite(url);
    if (pageContent) {
      addLog('サイト内容の取得完了 (合計 ' + pageContent.length + '文字)', 'success');
    } else {
      addLog('CORSプロキシ経由の取得に失敗。URLのみでAI分析を実行します。', 'info');
      pageContent = '';
    }
    completeStep('step-crawl');

    activateStep('step-analyze');
    addLog('Gemini 2.0 Flash で施設情報を分析中...');
    var analysisPrompt = buildAnalysisPrompt(url, pageContent);
    var analysisRaw = await callGemini(analysisPrompt);
    var analysis = parseJSON(analysisRaw);
    addLog('分析完了: ' + ((analysis.company && analysis.company.name) || '施設情報取得'), 'success');
    addLog('業種: 🏨 ホテル・旅館・宿泊業（固定）', 'success');
    completeStep('step-analyze');

    // 住所フィルタリング
    var rawAddresses = _crawledAddresses || [];
    var extractedAddresses = rawAddresses;
    if (rawAddresses.length > 1) {
      addLog('抽出住所 ' + rawAddresses.length + '件をAIで施設判定中...');
      try {
        var companyName = (analysis.company && analysis.company.name) || '';
        var addrList = rawAddresses.map(function(a, i) {
          return (i+1) + '. ' + a.zip + ' ' + a.address + (a.tel ? ' TEL:' + a.tel : '') + '\n   出現ページ: ' + (a.page || '不明') + '\n   前後テキスト: 「' + (a.context || '').slice(0, 80) + '」';
        }).join('\n\n');
        var filterPrompt = '■ 施設名: ' + companyName + '\n■ 業種: 宿泊業\n\n以下はこの宿泊施設のWebサイトから抽出された住所一覧です。\n' + addrList + '\n\n【判定基準】\n✅ 採用: 本館・別館・系列ホテルの住所、本社住所\n❌ 除外: 観光地案内の住所、提携施設の住所、広告の住所\n\n{"offices":[{"no":1,"is_office":true,"reason":"本館住所"},...]}\nで回答してください。';
        var filterRaw = await callGemini(filterPrompt);
        var filterResult = parseJSON(filterRaw);
        if (filterResult && filterResult.offices) {
          extractedAddresses = [];
          filterResult.offices.forEach(function(item) {
            var idx = item.no - 1;
            if (item.is_office && rawAddresses[idx]) {
              extractedAddresses.push(rawAddresses[idx]);
              addLog('  ✅ ' + rawAddresses[idx].address + ' → ' + (item.reason || '施設'), 'success');
            }
          });
        }
      } catch (e) { addLog('AI施設判定スキップ: ' + e.message, 'info'); }
    }

    // 市場データ取得
    activateStep('step-market');
    var uniqueAreas = [];
    var seenAreaKeys = {};
    var hqLocation = analysis.location || {};
    if (hqLocation.prefecture) {
      var hqKey = hqLocation.prefecture + ' ' + (hqLocation.city || '');
      seenAreaKeys[hqKey] = true;
      uniqueAreas.push({ prefecture: hqLocation.prefecture, city: hqLocation.city || '', label: hqKey, isHQ: true });
    }
    extractedAddresses.forEach(function(addr) {
      var area = extractAreaFromAddress(addr.address);
      if (area && !seenAreaKeys[area.label]) {
        seenAreaKeys[area.label] = true;
        uniqueAreas.push(area);
      }
    });
    addLog('分析対象エリア: ' + uniqueAreas.length + '件', 'info');

    var markets = [];
    for (var aIdx = 0; aIdx < uniqueAreas.length; aIdx++) {
      var area = uniqueAreas[aIdx];
      addLog('[' + (aIdx+1) + '/' + uniqueAreas.length + '] 宿泊市場データ取得: ' + area.label);
      var prefCode = PREFECTURE_CODES[area.prefecture];
      var estatDataForArea = {};
      if (prefCode) { estatDataForArea = await fetchEstatForHotel(prefCode, area.city); }
      var marketPrompt = buildHotelMarketPrompt(analysis, estatDataForArea, area);
      var marketRaw = await callGemini(marketPrompt);
      var marketData = normalizeMarketData(parseJSON(marketRaw));
      var areaEstatPop = estatDataForArea.population;
      if (areaEstatPop && areaEstatPop.from_estat) {
        if (!marketData.population) marketData.population = {};
        marketData.population.total_population = areaEstatPop.total_population;
        marketData.population.households = areaEstatPop.households;
        marketData.population.source = areaEstatPop.source;
      }
      markets.push({ area: area, data: marketData });
      addLog('  → ' + area.label + ' 完了', 'success');
    }

    // 横断分析
    var crossAreaInsight = null;
    if (markets.length >= 2) {
      addLog('全エリア横断分析（宿泊業向け）を実行中...');
      try {
        var summaryForAI = markets.map(function(mkt) {
          var d = mkt.data || {};
          var pop = d.population || {};
          var summary = { area: mkt.area.label, isHQ: mkt.area.isHQ || false, population: pop.total_population || 0 };
          for (var key in d) {
            if (key === 'area_name' || key === 'population') continue;
            if (typeof d[key] === 'object') { for (var subKey in d[key]) { summary[key + '_' + subKey] = d[key][subKey]; } }
          }
          return summary;
        });
        var crossPrompt = buildHotelCrossAreaPrompt(analysis, summaryForAI);
        var crossRaw = await callGemini(crossPrompt);
        crossAreaInsight = parseJSON(crossRaw);
        addLog('横断分析完了', 'success');
      } catch (e) { addLog('横断分析スキップ: ' + e.message, 'info'); }
    }

    completeStep('step-market');
    activateStep('step-report');
    addLog('宿泊業分析レポート生成中...');
    await sleep(300);

    analysisData = {
      url: url,
      company: analysis.company || {},
      industry: { id: 'hotel', name: 'ホテル・旅館・宿泊業', confidence: 1.0 },
      industryId: 'hotel',
      industryConfig: HOTEL_CONFIG,
      location: analysis.location || {},
      markets: markets,
      market: markets.length > 0 ? markets[0].data : {},
      crossAreaInsight: crossAreaInsight,
      timestamp: new Date().toISOString(),
      data_source: 'e-Stat + Gemini',
      extracted_addresses: extractedAddresses
    };

    renderResults(analysisData);
    addLog('宿泊業分析レポート作成完了！', 'success');
    completeStep('step-report');
    await sleep(300);
    hideProgress(); showResults();
  } catch (err) {
    console.error('Analysis error:', err);
    addLog('エラー: ' + err.message, 'error');
    showError(err.message);
  } finally { setLoading(false); }
}

// ---- Prompt Builders (宿泊業特化) ----
function buildAnalysisPrompt(url, content) {
  var contentSection = content
    ? '\n以下はWebサイトから取得したテキストの一部です:\n---\n' + content + '\n---'
    : '\nWebサイトの内容は取得できませんでしたが、URLから推測してください。';
  return 'あなたは宿泊業界の企業分析と市場調査の専門家です。\n以下のURLのホテル・旅館・宿泊施設について分析してください。\n\nURL: ' + url + '\n' + contentSection + '\n\n' +
    '重要: 住所は必ずWebサイトの情報から特定してください。\n複数の施設がある場合、本館の住所を"address"に記載してください。\n\n' +
    '以下のJSON形式で回答してください。マークダウンのコードブロックで囲まず、純粋JSONのみ返してください:\n' +
    '{\n' +
    '  "company": {\n' +
    '    "name": "施設名・企業名",\n' +
    '    "address": "施設の住所（〒XXX-XXXX 都道府県市区町村以降）",\n' +
    '    "branches": [{"name": "支店名", "address": "住所"}],\n' +
    '    "business_type": "宿泊施設タイプ（例: シティホテル、リゾートホテル、旅館、ビジネスホテル等）",\n' +
    '    "main_services": "主力サービス・特徴",\n' +
    '    "facility_type": "施設分類（例: フルサービスホテル、温泉旅館、カプセルホテル等）",\n' +
    '    "room_count": "客室数（わかれば）",\n' +
    '    "price_range": "宿泊料金帯（例: 1泊8,000-15,000円）",\n' +
    '    "strengths": "強み・特徴（100文字以内）",\n' +
    '    "weaknesses": "改善余地・課題（100文字以内）",\n' +
    '    "keywords": ["キーワード1", "キーワード2", "キーワード3"]\n' +
    '  },\n' +
    '  "location": { "prefecture": "都道府県", "city": "市区町村" }\n' +
    '}';
}

function buildHotelMarketPrompt(analysis, estatData, area) {
  var company = analysis.company || {};
  var pref = area.prefecture || '不明';
  var city = area.city || '';

  var estatInfo = '';
  if (estatData && estatData.population && estatData.population.from_estat) {
    var pop = estatData.population;
    estatInfo = '\n\n【参考: e-Stat政府統計データ】\n・総人口: ' + formatNumber(pop.total_population) + '人\n・世帯数: ' + formatNumber(pop.households) + '世帯\n';
    for (var key in estatData) {
      if (key === 'population') continue;
      var d = estatData[key];
      if (d && typeof d === 'object') { estatInfo += '・' + key + ': データあり\n'; }
    }
    estatInfo += 'これらの実データを基準にして、他の項目も整合性のある値を推定してください。\n';
  }

  return 'あなたは日本の宿泊業界・観光市場分析の専門家です。\n以下の地域の宿泊業市場データを推定・提供してください。\n\n' +
    '対象エリア: ' + pref + ' ' + city + '\n' +
    '施設タイプ: ' + (company.facility_type || company.business_type || '宿泊業') + '\n' +
    '主力サービス: ' + (company.main_services || '不明') + '\n' +
    '客室数: ' + (company.room_count || '不明') + '\n' +
    '料金帯: ' + (company.price_range || '不明') + '\n' +
    estatInfo + '\n\n' +
    '【重要: 数値の単位ルール】\n' +
    '- 人口・宿泊者数・人数: 実数（例: 230000）。万単位にしないこと。\n' +
    '- 金額: 円単位の実数（例: ADR 12000円→12000）\n' +
    '- 比率・パーセント: 0〜100の数値（例: 稼働率75%→75）\n' +
    '- occupancy_rate_pct: 客室稼働率（%）例: 75\n' +
    '- adr: 平均客室単価 Average Daily Rate（円）例: 12000\n' +
    '- revpar: Revenue Per Available Room（円）= ADR × 稼働率\n' +
    '- annual_tourists: 年間観光入込客数（人・実数）\n' +
    '- avg_stay_nights: 平均宿泊日数（泊）例: 1.5\n' +
    '- inbound_demand_index: インバウンド需要指数（全国平均=100）\n' +
    '- mice_potential: MICE需要指数（全国平均=100、会議・展示会・イベント）\n\n' +
    '以下のJSON形式で回答してください。マークダウンのコードブロックで囲まず、純粋JSONのみ返してください:\n' +
    '{\n' +
    '  "area_name": "' + pref + ' ' + city + '",\n' +
    '  "population": { "total_population": "実数(人)", "households": "実数(世帯)", "age_20_50_pct": "%(0-100)", "elderly_pct": "%(0-100)", "source": "" },\n' +
    '  "accommodation_market": {\n' +
    '    "total_guest_nights": "年間延べ宿泊者数(人泊・実数)",\n' +
    '    "domestic_guest_nights": "国内宿泊者数(人泊・実数)",\n' +
    '    "foreign_guest_nights": "外国人宿泊者数(人泊・実数)",\n' +
    '    "occupancy_rate_pct": "客室稼働率(%)",\n' +
    '    "adr": "平均客室単価ADR(円)",\n' +
    '    "revpar": "RevPAR(円)=ADR×稼働率",\n' +
    '    "avg_room_rate_budget": "ビジネスホテル平均(円)",\n' +
    '    "avg_room_rate_luxury": "高級ホテル平均(円)",\n' +
    '    "source": "推計"\n' +
    '  },\n' +
    '  "competition": {\n' +
    '    "hotel_count": "ホテル数(実数)",\n' +
    '    "ryokan_count": "旅館数(実数)",\n' +
    '    "total_rooms": "総客室数(実数)",\n' +
    '    "per_10k_population": "万人あたり宿泊施設数",\n' +
    '    "new_openings_1yr": "直近1年の新規開業数",\n' +
    '    "airbnb_listings": "民泊施設数(推計)"\n' +
    '  },\n' +
    '  "tourism_profile": {\n' +
    '    "annual_tourists": "年間観光入込客数(人・実数)",\n' +
    '    "foreign_tourist_pct": "外国人観光客比率(%)",\n' +
    '    "business_trip_pct": "ビジネス利用比率(%)",\n' +
    '    "avg_stay_nights": "平均宿泊日数(泊)",\n' +
    '    "peak_season": "繁忙期(例: 7-8月、年末年始)",\n' +
    '    "top_source_countries": "主要訪日客の国籍TOP3"\n' +
    '  },\n' +
    '  "potential": {\n' +
    '    "target_population": "ターゲット人口(人・実数)",\n' +
    '    "tourism_growth_rate": "観光客成長率(前年比%)",\n' +
    '    "inbound_demand_index": "インバウンド需要指数(全国平均100)",\n' +
    '    "mice_potential": "MICE需要指数(全国平均100)",\n' +
    '    "weekend_vs_weekday": "週末/平日の稼働率差(ポイント)",\n' +
    '    "ai_insight": "このエリアでの宿泊施設の経営戦略に関する具体的な提言。数値データを引用しながら200字以内で述べてください。"\n' +
    '  }\n' +
    '}';
}

function buildHotelCrossAreaPrompt(analysis, marketsData) {
  return '以下は宿泊企業の各エリアの商圏データです。経営層向けに出店・運営戦略を分析してください。\n' +
    '特に以下の観点で分析してください:\n' +
    '- 客室稼働率とADR/RevPARのバランス\n' +
    '- インバウンド需要の地域差\n' +
    '- ビジネス需要 vs 観光需要の比率\n' +
    '- 季節変動と平日/週末の稼働差\n' +
    '- 競合施設の密度と差別化戦略\n\n' +
    '【データの単位】\n' +
    '- guest_nights: 人泊（延べ宿泊者数）\n' +
    '- occupancy_rate_pct: %\n' +
    '- adr/revpar: 円\n' +
    '- annual_tourists: 人（実数）\n\n' +
    JSON.stringify(marketsData, null, 2) + '\n\n' +
    '以下のJSON形式で回答してください:\n' +
    '{\n' +
    '  "opportunity_ranking": [{"rank":1,"area":"エリア名","reason":"具体的な数値を引用した理由(80字以内)","score":85},...],\n' +
    '  "strategic_summary": "具体的な数値データを引用しながら全体の出店戦略を述べる(300字以内)",\n' +
    '  "sales_advice": "数値に基づく集客・マーケティングアドバイス(200字以内)",\n' +
    '  "risk_areas": "リスクのあるエリアと数値的根拠(150字以内)",\n' +
    '  "growth_areas": "成長が見込めるエリアと数値的根拠(150字以内)"\n' +
    '}';
}

// ---- 数値正規化 ----
function normalizeMarketData(data) {
  if (!data || typeof data !== 'object') return data;
  var pop = data.population;
  if (pop) {
    if (pop.total_population && pop.total_population > 0 && pop.total_population < 500) {
      pop.total_population = Math.round(pop.total_population * 10000);
    }
    if (pop.households && pop.households > 0 && pop.households < 300) {
      pop.households = Math.round(pop.households * 10000);
    }
  }
  var am = data.accommodation_market;
  if (am) {
    // 宿泊者数: 万単位で来た場合を補正
    if (am.total_guest_nights && am.total_guest_nights > 0 && am.total_guest_nights < 1000) {
      am.total_guest_nights = Math.round(am.total_guest_nights * 10000);
    }
    if (am.domestic_guest_nights && am.domestic_guest_nights > 0 && am.domestic_guest_nights < 1000) {
      am.domestic_guest_nights = Math.round(am.domestic_guest_nights * 10000);
    }
    if (am.foreign_guest_nights && am.foreign_guest_nights > 0 && am.foreign_guest_nights < 500) {
      am.foreign_guest_nights = Math.round(am.foreign_guest_nights * 10000);
    }
    // ADR: 100万以上は明らかにおかしい
    if (am.adr && am.adr > 1000000) {
      am.adr = Math.round(am.adr / 1000);
    }
  }
  var tp = data.tourism_profile;
  if (tp) {
    if (tp.annual_tourists && tp.annual_tourists > 0 && tp.annual_tourists < 1000) {
      tp.annual_tourists = Math.round(tp.annual_tourists * 10000);
    }
  }
  return data;
}

// ---- 住所→エリア変換 ----
var CITY_TO_PREF = {
  '札幌市':'北海道','仙台市':'宮城県','さいたま市':'埼玉県','千葉市':'千葉県',
  '横浜市':'神奈川県','川崎市':'神奈川県','相模原市':'神奈川県','新潟市':'新潟県',
  '静岡市':'静岡県','浜松市':'静岡県','名古屋市':'愛知県','京都市':'京都府',
  '大阪市':'大阪府','堺市':'大阪府','神戸市':'兵庫県','岡山市':'岡山県',
  '広島市':'広島県','北九州市':'福岡県','福岡市':'福岡県','熊本市':'熊本県'
};

function extractAreaFromAddress(address) {
  if (!address) return null;
  var prefMatch = address.match(/(北海道|東京都|大阪府|京都府|.{2,3}県)/);
  if (prefMatch) {
    var pref = prefMatch[1];
    var rest = address.slice(address.indexOf(pref) + pref.length);
    var city = '';
    if (pref === '東京都') {
      var wardMatch = rest.match(/^(.+?区)/);
      city = wardMatch ? wardMatch[1] : '';
    } else {
      var cityMatch = rest.match(/^(.+?市)(.+?区)?/) || rest.match(/^(.+?郡)(.+?[町村])/);
      if (cityMatch) { city = cityMatch[1] + (cityMatch[2] || ''); }
      else { var kuMatch = rest.match(/^(.+?区)/); city = kuMatch ? kuMatch[1] : ''; }
    }
    return { prefecture: pref, city: city, label: pref + ' ' + city };
  }
  for (var cName in CITY_TO_PREF) {
    if (address.indexOf(cName) >= 0) {
      var cPref = CITY_TO_PREF[cName];
      var cRest = address.slice(address.indexOf(cName));
      var cMatch = cRest.match(/^(.+?市)(.+?区)?/);
      var cCity = cMatch ? cMatch[1] + (cMatch[2] || '') : cName;
      return { prefecture: cPref, city: cCity, label: cPref + ' ' + cCity };
    }
  }
  return null;
}

function extractPageSummary(html) {
  try {
    var parser = new DOMParser();
    var doc = parser.parseFromString(html, 'text/html');
    doc.querySelectorAll('header, nav, footer, aside, script, style, noscript, iframe, svg, form').forEach(function(el) { el.remove(); });
    var mainEl = doc.querySelector('main, article, .main, .content, #main, #content');
    var text = (mainEl || doc.body || doc).textContent || '';
    var lines = text.split(/[\n\r]+/);
    var meaningful = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/\s+/g, ' ').trim();
      if (line.length < 20) continue;
      if (/^(TOP|HOME|MENU|Cookie|©|Copyright)/.test(line)) continue;
      meaningful.push(line);
      if (meaningful.length >= 2) break;
    }
    return meaningful.join(' ').slice(0, 200);
  } catch(e) { return ''; }
}

// ---- JSON Parser ----
function parseJSON(text) {
  var cleaned = text.trim();
  var codeBlockStart = /^```(?:json)?\s*\n?/;
  var codeBlockEnd = /\n?```\s*$/;
  if (cleaned.match(codeBlockStart)) {
    cleaned = cleaned.replace(codeBlockStart, '').replace(codeBlockEnd, '');
  }
  try { return JSON.parse(cleaned); } catch (e) {
    var match = cleaned.match(/\{[\s\S]*\}/);
    if (match) { try { return JSON.parse(match[0]); } catch (e2) {} }
    throw new Error('AIの応答をパースできませんでした。再度お試しください。');
  }
}

// ---- 比較テーブル ----
function buildComparisonTable(markets) {
  if (!markets || markets.length === 0) return '';
  var html = '<div style="overflow-x:auto; margin-bottom:20px;"><table class="data-table" style="font-size:11px; width:100%; min-width:900px;">' +
    '<thead><tr style="background:rgba(59,130,246,0.1);">' +
    '<th style="text-align:left;">エリア</th><th>人口</th><th>延べ宿泊者数(人泊)</th><th>客室稼働率(%)</th><th>ADR(円)</th><th>RevPAR(円)</th><th>外国人比率(%)</th><th>施設数</th>' +
    '</tr></thead><tbody>';
  var totPop=0, totGuest=0, totOcc=0, totAdr=0, totRev=0, totForeign=0, totFac=0, cnt=0;
  markets.forEach(function(mkt) {
    var d = mkt.data || {};
    var pop = (d.population || {}).total_population || 0;
    var guest = (d.accommodation_market || {}).total_guest_nights || 0;
    var occ = (d.accommodation_market || {}).occupancy_rate_pct || 0;
    var adr = (d.accommodation_market || {}).adr || 0;
    var rev = (d.accommodation_market || {}).revpar || 0;
    var foreignPct = 0;
    if (guest > 0 && (d.accommodation_market || {}).foreign_guest_nights) {
      foreignPct = ((d.accommodation_market.foreign_guest_nights / guest) * 100).toFixed(1);
    }
    var fac = ((d.competition || {}).hotel_count || 0) + ((d.competition || {}).ryokan_count || 0);
    totPop+=pop; totGuest+=guest; totOcc+=occ; totAdr+=adr; totRev+=rev; totForeign+=parseFloat(foreignPct); totFac+=fac; cnt++;
    var icon = (mkt.area && mkt.area.isHQ) ? '🏢' : '📍';
    var label = mkt.area ? mkt.area.label : 'エリア';
    html += '<tr><td style="font-weight:600; white-space:nowrap;">' + icon + ' ' + escapeHtml(label) + '</td>' +
      '<td style="text-align:right;">' + formatNumber(pop) + '</td>' +
      '<td style="text-align:right;">' + formatNumber(guest) + '</td>' +
      '<td style="text-align:right;">' + occ + '%</td>' +
      '<td style="text-align:right;">' + formatNumber(adr) + '円</td>' +
      '<td style="text-align:right;">' + formatNumber(rev) + '円</td>' +
      '<td style="text-align:right;">' + foreignPct + '%</td>' +
      '<td style="text-align:right;">' + formatNumber(fac) + '</td></tr>';
  });
  var n = cnt || 1;
  html += '<tr style="background:rgba(16,185,129,0.08); font-weight:700;"><td>平均</td>' +
    '<td style="text-align:right;">' + formatNumber(Math.round(totPop/n)) + '</td>' +
    '<td style="text-align:right;">' + formatNumber(Math.round(totGuest/n)) + '</td>' +
    '<td style="text-align:right;">' + (totOcc/n).toFixed(1) + '%</td>' +
    '<td style="text-align:right;">' + formatNumber(Math.round(totAdr/n)) + '円</td>' +
    '<td style="text-align:right;">' + formatNumber(Math.round(totRev/n)) + '円</td>' +
    '<td style="text-align:right;">' + (totForeign/n).toFixed(1) + '%</td>' +
    '<td style="text-align:right;">' + formatNumber(Math.round(totFac/n)) + '</td></tr>';
  html += '</tbody></table></div>';
  return html;
}

// ---- 宿泊業データセクション ----
function renderHotelDataSections(marketData) {
  var html = '';

  if (marketData.accommodation_market) {
    var am = marketData.accommodation_market;
    html += '<div style="margin-bottom:16px;"><div style="font-size:14px; font-weight:700; margin-bottom:8px;">🏨 宿泊市場データ</div><div class="stat-grid">' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(am.total_guest_nights) + '<span style="font-size:14px">人泊</span></div><div class="stat-box__label">年間延べ宿泊者数</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(am.domestic_guest_nights) + '<span style="font-size:14px">人泊</span></div><div class="stat-box__label">国内宿泊者数</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(am.foreign_guest_nights) + '<span style="font-size:14px">人泊</span></div><div class="stat-box__label">外国人宿泊者数</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + (am.occupancy_rate_pct || '—') + '<span style="font-size:14px">%</span></div><div class="stat-box__label">客室稼働率</div></div>' +
      '</div><div class="stat-grid" style="margin-top:8px;">' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(am.adr || 0) + '<span style="font-size:14px">円</span></div><div class="stat-box__label">ADR(平均客室単価)</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(am.revpar || 0) + '<span style="font-size:14px">円</span></div><div class="stat-box__label">RevPAR</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(am.avg_room_rate_budget || 0) + '<span style="font-size:14px">円</span></div><div class="stat-box__label">ビジネスホテル平均</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(am.avg_room_rate_luxury || 0) + '<span style="font-size:14px">円</span></div><div class="stat-box__label">高級ホテル平均</div></div>' +
      '</div></div>';
  }

  if (marketData.competition) {
    var comp = marketData.competition;
    html += '<div style="margin-bottom:16px;"><div style="font-size:14px; font-weight:700; margin-bottom:8px;">🏢 競合分析</div><div class="stat-grid">' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(comp.hotel_count) + '<span style="font-size:14px">軒</span></div><div class="stat-box__label">ホテル数</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(comp.ryokan_count) + '<span style="font-size:14px">軒</span></div><div class="stat-box__label">旅館数</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(comp.total_rooms) + '<span style="font-size:14px">室</span></div><div class="stat-box__label">総客室数</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + (comp.per_10k_population || '—') + '</div><div class="stat-box__label">万人あたり施設数</div></div>' +
      '</div>';
    if (comp.new_openings_1yr || comp.airbnb_listings) {
      html += '<div class="stat-grid" style="margin-top:8px;">' +
        '<div class="stat-box"><div class="stat-box__value">' + formatNumber(comp.new_openings_1yr || 0) + '<span style="font-size:14px">軒</span></div><div class="stat-box__label">直近1年新規開業</div></div>' +
        '<div class="stat-box"><div class="stat-box__value">' + formatNumber(comp.airbnb_listings || 0) + '<span style="font-size:14px">件</span></div><div class="stat-box__label">民泊施設数(推計)</div></div></div>';
    }
    html += '</div>';
  }

  if (marketData.tourism_profile) {
    var tp = marketData.tourism_profile;
    html += '<div style="margin-bottom:16px;"><div style="font-size:14px; font-weight:700; margin-bottom:8px;">✈️ 観光プロファイル</div><div class="stat-grid">' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(tp.annual_tourists) + '<span style="font-size:14px">人/年</span></div><div class="stat-box__label">年間観光入込客数</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + (tp.foreign_tourist_pct || '—') + '<span style="font-size:14px">%</span></div><div class="stat-box__label">外国人観光客比率</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + (tp.business_trip_pct || '—') + '<span style="font-size:14px">%</span></div><div class="stat-box__label">ビジネス利用比率</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + (tp.avg_stay_nights || '—') + '<span style="font-size:14px">泊</span></div><div class="stat-box__label">平均宿泊日数</div></div>' +
      '</div>';
    if (tp.peak_season || tp.top_source_countries) {
      html += '<div class="stat-grid" style="margin-top:8px;">';
      if (tp.peak_season) html += '<div class="stat-box"><div class="stat-box__value" style="font-size:16px;">' + escapeHtml(tp.peak_season) + '</div><div class="stat-box__label">繁忙期</div></div>';
      if (tp.top_source_countries) html += '<div class="stat-box"><div class="stat-box__value" style="font-size:14px;">' + escapeHtml(tp.top_source_countries) + '</div><div class="stat-box__label">主要訪日客国籍</div></div>';
      html += '</div>';
    }
    html += '</div>';
  }

  if (marketData.potential) {
    var pot = marketData.potential;
    html += '<div style="margin-bottom:16px;"><div style="font-size:14px; font-weight:700; margin-bottom:8px;">🎯 市場ポテンシャル</div><div class="stat-grid">' +
      '<div class="stat-box"><div class="stat-box__value">' + formatNumber(pot.target_population) + '<span style="font-size:14px">人</span></div><div class="stat-box__label">ターゲット人口</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + (pot.tourism_growth_rate || '—') + '<span style="font-size:14px">%</span></div><div class="stat-box__label">観光客成長率</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + (pot.inbound_demand_index || '—') + '</div><div class="stat-box__label">インバウンド需要指数</div></div>' +
      '<div class="stat-box"><div class="stat-box__value">' + (pot.mice_potential || '—') + '</div><div class="stat-box__label">MICE需要指数</div></div>' +
      '</div>';
    if (pot.ai_insight) {
      html += '<div class="summary-box" style="margin-top:10px"><div class="summary-box__title">📌 AIからの経営戦略提言</div><div class="summary-box__text">' + escapeHtml(pot.ai_insight) + '</div></div>';
    }
    html += '</div>';
  }
  return html;
}

// ---- Render Results ----
function renderResults(data) {
  var company = data.company;
  var html = '';
  var sourceBadge = data.data_source === 'e-Stat + Gemini'
    ? '<span style="background: linear-gradient(135deg, #10b981, #3b82f6); color:#fff; padding:3px 10px; border-radius:20px; font-size:11px; font-weight:700;">📊 e-Stat実データ + AI分析</span>'
    : '<span style="background: var(--accent-gradient); color:#fff; padding:3px 10px; border-radius:20px; font-size:11px; font-weight:700;">🤖 AI推計モード</span>';

  html += '<div class="result-card result-card--company"><div class="result-card__header"><div class="result-card__icon">🏨</div><div><div class="result-card__title">' + escapeHtml(company.name || '施設分析') + '</div><div class="result-card__subtitle">Gemini 2.0 Flash による宿泊施設分析 ' + sourceBadge + '</div></div></div>' +
    '<div class="result-card__body"><table class="data-table">' +
    '<tr><th>施設名</th><td>' + escapeHtml(company.name || '—') + '</td></tr>' +
    '<tr><th>所在地</th><td>' + escapeHtml(company.address || '—') + '</td></tr>' +
    '<tr><th>施設タイプ</th><td>' + escapeHtml(company.business_type || company.facility_type || '—') + '</td></tr>' +
    '<tr><th>主力サービス</th><td>' + escapeHtml(company.main_services || '—') + '</td></tr>' +
    '<tr><th>客室数</th><td>' + escapeHtml(company.room_count || '—') + '</td></tr>' +
    '<tr><th>料金帯</th><td>' + escapeHtml(company.price_range || '—') + '</td></tr>' +
    '<tr><th>業種</th><td><span class="industry-badge" style="background:#3b82f6;">🏨 ホテル・旅館・宿泊業</span></td></tr>' +
    '</table>';

  if (company.strengths) html += '<div class="summary-box" style="margin-top:16px"><div class="summary-box__title">💪 強み・特徴</div><div class="summary-box__text">' + escapeHtml(company.strengths) + '</div></div>';
  if (company.weaknesses) html += '<div class="summary-box" style="margin-top:12px; background: linear-gradient(135deg, rgba(244,63,94,0.1), rgba(249,115,22,0.1)); border-color: rgba(244,63,94,0.2);"><div class="summary-box__title" style="color:var(--accent-rose)">⚠️ 改善余地</div><div class="summary-box__text">' + escapeHtml(company.weaknesses) + '</div></div>';
  if (company.keywords && company.keywords.length) {
    html += '<div class="tag-list" style="margin-top:16px">';
    company.keywords.forEach(function(k) { html += '<span class="tag">' + escapeHtml(k) + '</span>'; });
    html += '</div>';
  }
  html += '</div></div>';

  // サマリーダッシュボード
  var markets = data.markets || [];
  var cross = data.crossAreaInsight || {};
  if (markets.length > 0) {
    html += '<div class="result-card" style="border:2px solid rgba(59,130,246,0.3); background:linear-gradient(135deg,rgba(59,130,246,0.05),rgba(6,182,212,0.05));"><div class="result-card__header"><div class="result-card__icon">📊</div><div><div class="result-card__title">全エリア比較サマリー</div><div class="result-card__subtitle">' + markets.length + 'エリアの横断比較 — 宿泊業経営ダッシュボード</div></div></div><div class="result-card__body">';
    html += buildComparisonTable(markets);

    html += '<div class="chart-grid"><div style="background:rgba(30,41,59,0.5); border-radius:12px; padding:16px; border:1px solid rgba(59,130,246,0.1);"><div style="font-size:13px; font-weight:700; margin-bottom:8px;">📈 宿泊者数 × 稼働率</div><div style="position:relative; height:220px;"><canvas id="chart-guests-occ"></canvas></div></div>' +
      '<div style="background:rgba(30,41,59,0.5); border-radius:12px; padding:16px; border:1px solid rgba(59,130,246,0.1);"><div style="font-size:13px; font-weight:700; margin-bottom:8px;">📊 ADR × RevPAR</div><div style="position:relative; height:220px;"><canvas id="chart-adr-revpar"></canvas></div></div></div>';

    if (cross.opportunity_ranking && cross.opportunity_ranking.length > 0) {
      html += '<div style="margin-bottom:20px;"><div style="font-size:15px; font-weight:700; margin-bottom:12px;">🏆 出店チャンスランキング</div>';
      var colors = ['#3b82f6','#06b6d4','#10b981','#f59e0b','#f97316','#8b5cf6'];
      cross.opportunity_ranking.forEach(function(r, i) {
        var c = colors[i % colors.length];
        html += '<div style="margin-bottom:10px; padding:10px 14px; background:rgba(30,41,59,0.4); border-radius:10px; border:1px solid rgba(59,130,246,0.08);"><div style="display:flex; align-items:center; gap:10px; margin-bottom:6px;"><span style="font-size:18px; font-weight:800; color:' + c + ';">#' + (r.rank||i+1) + '</span><span style="font-size:14px; font-weight:700;">' + escapeHtml(r.area||'') + '</span><span style="margin-left:auto; font-size:20px; font-weight:800; color:' + c + ';">' + (r.score||0) + '<span style="font-size:11px; color:var(--text-muted);">点</span></span></div><div style="background:rgba(255,255,255,0.05); border-radius:6px; height:8px; overflow:hidden;"><div style="width:' + (r.score||50) + '%; height:100%; background:' + c + '; border-radius:6px;"></div></div><div style="font-size:11px; color:var(--text-secondary); margin-top:6px;">' + escapeHtml(r.reason||'') + '</div></div>';
      });
      html += '</div>';
    }

    var insightCards = [];
    if (cross.strategic_summary) insightCards.push({icon:'🎯',title:'出店戦略サマリー',text:cross.strategic_summary,color:'#3b82f6'});
    if (cross.sales_advice) insightCards.push({icon:'💼',title:'集客アドバイス',text:cross.sales_advice,color:'#10b981'});
    if (cross.growth_areas) insightCards.push({icon:'📈',title:'成長が見込めるエリア',text:cross.growth_areas,color:'#06b6d4'});
    if (cross.risk_areas) insightCards.push({icon:'⚠️',title:'リスク・注意エリア',text:cross.risk_areas,color:'#f59e0b'});
    if (insightCards.length > 0) {
      html += '<div class="insight-grid">';
      insightCards.forEach(function(card) {
        html += '<div style="background:rgba(30,41,59,0.5); border-radius:12px; padding:16px; border-left:4px solid ' + card.color + ';"><div style="font-size:13px; font-weight:700; margin-bottom:8px; color:' + card.color + ';">' + card.icon + ' ' + card.title + '</div><div style="font-size:12px; color:var(--text-secondary); line-height:1.6;">' + escapeHtml(card.text) + '</div></div>';
      });
      html += '</div>';
    }
    html += '</div></div>';
  }

  // エリア別詳細
  if (markets.length > 0) {
    html += '<div class="result-card" style="border: 1px solid rgba(59,130,246,0.15); padding: 0;"><div class="result-card__header" style="padding:16px 20px 0"><div class="result-card__icon">🏨</div><div><div class="result-card__title">エリア別宿泊市場データ</div><div class="result-card__subtitle">' + markets.length + 'エリアの詳細データ</div></div></div>' +
      '<div class="area-tab-btns" style="display:flex; flex-wrap:wrap; gap:6px; padding:12px 20px; border-bottom:1px solid rgba(59,130,246,0.1);">';
    markets.forEach(function(mkt, idx) {
      var isHQ = mkt.area && mkt.area.isHQ;
      var label = isHQ ? '🏢 ' + (mkt.area.label || '本館') : '📍 ' + (mkt.area.label || 'エリア' + (idx+1));
      var activeStyle = idx === 0 ? 'background:var(--accent-gradient); color:#fff; border-color:transparent;' : 'background:var(--bg-tertiary); color:var(--text-secondary); border-color:rgba(59,130,246,0.15);';
      html += '<button class="area-tab-btn" data-area-idx="' + idx + '" onclick="switchAreaTab(' + idx + ')" style="padding:6px 14px; border-radius:20px; border:1px solid; font-size:11px; font-weight:600; cursor:pointer; transition:all 0.2s; white-space:nowrap; ' + activeStyle + '">' + escapeHtml(label) + '</button>';
    });
    html += '</div>';

    markets.forEach(function(mkt, idx) {
      var m = mkt.data || {};
      var areaLabel = m.area_name || (mkt.area && mkt.area.label) || 'エリア';
      var display = idx === 0 ? 'block' : 'none';
      html += '<div class="area-tab-content" id="area-tab-' + idx + '" style="display:' + display + '; padding:16px 20px;">';
      if (m.population) {
        var pop = m.population;
        var popSource = pop.source ? ' <span style="font-size:11px; color:var(--text-muted);">(' + escapeHtml(pop.source) + ')</span>' : '';
        html += '<div style="margin-bottom:16px;"><div style="font-size:14px; font-weight:700; margin-bottom:8px;">👥 人口・世帯データ' + popSource + '</div><div class="stat-grid">' +
          '<div class="stat-box"><div class="stat-box__value">' + formatNumber(pop.total_population) + '<span style="font-size:14px">人</span></div><div class="stat-box__label">総人口</div></div>' +
          '<div class="stat-box"><div class="stat-box__value">' + formatNumber(pop.households) + '<span style="font-size:14px">世帯</span></div><div class="stat-box__label">世帯数</div></div>' +
          '<div class="stat-box"><div class="stat-box__value">' + (pop.age_20_50_pct || '—') + '%</div><div class="stat-box__label">20〜50歳</div></div>' +
          '<div class="stat-box"><div class="stat-box__value">' + (pop.elderly_pct || '—') + '%</div><div class="stat-box__label">65歳以上</div></div></div></div>';
      }
      html += renderHotelDataSections(m);
      html += '</div>';
    });
    html += '</div>';
  }

  resultsContent.innerHTML = html;
  if (markets.length > 0 && typeof Chart !== 'undefined') {
    setTimeout(function() { renderSummaryCharts(markets); }, 100);
  }
}

// ---- Charts ----
function renderSummaryCharts(markets) {
  var labels = markets.map(function(mkt) { return mkt.area ? mkt.area.label : 'エリア'; });
  var guestData = markets.map(function(mkt) { return ((mkt.data||{}).accommodation_market||{}).total_guest_nights||0; });
  var occData = markets.map(function(mkt) { return ((mkt.data||{}).accommodation_market||{}).occupancy_rate_pct||0; });
  var adrData = markets.map(function(mkt) { return ((mkt.data||{}).accommodation_market||{}).adr||0; });
  var revData = markets.map(function(mkt) { return ((mkt.data||{}).accommodation_market||{}).revpar||0; });
  var chartFont = { color: '#94a3b8' };
  var gridColor = 'rgba(148,163,184,0.1)';

  var ctx1 = document.getElementById('chart-guests-occ');
  if (ctx1) {
    new Chart(ctx1, {
      type: 'bar',
      data: {
        labels: labels,
        datasets: [
          { label: '延べ宿泊者数', data: guestData, backgroundColor: 'rgba(59,130,246,0.6)', borderRadius: 6, yAxisID: 'y', order: 2 },
          { label: '客室稼働率(%)', data: occData, type: 'line', borderColor: '#06b6d4', backgroundColor: 'rgba(6,182,212,0.15)', pointBackgroundColor: '#06b6d4', pointRadius: 5, borderWidth: 3, fill: true, yAxisID: 'y1', order: 1 }
        ]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { labels: { color: chartFont.color, font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: chartFont.color, font: { size: 10 } }, grid: { color: gridColor } },
          y: { position: 'left', ticks: { color: chartFont.color, font: { size: 10 }, callback: function(v) { return v >= 10000 ? (v/10000).toFixed(0)+'万' : v; } }, grid: { color: gridColor } },
          y1: { position: 'right', min: 0, max: 100, ticks: { color: '#06b6d4', font: { size: 10 }, callback: function(v) { return v+'%'; } }, grid: { display: false } }
        }
      }
    });
  }

  var ctx2 = document.getElementById('chart-adr-revpar');
  if (ctx2) {
    new Chart(ctx2, {
      type: 'bar',
      data: {
        labels: labels,
        datasets: [
          { label: 'ADR(円)', data: adrData, backgroundColor: 'rgba(59,130,246,0.6)', borderRadius: 6 },
          { label: 'RevPAR(円)', data: revData, backgroundColor: 'rgba(6,182,212,0.6)', borderRadius: 6 }
        ]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { labels: { color: chartFont.color, font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: chartFont.color, font: { size: 10 } }, grid: { color: gridColor } },
          y: { ticks: { color: chartFont.color, font: { size: 10 }, callback: function(v) { return formatNumber(v)+'円'; } }, grid: { color: gridColor } }
        }
      }
    });
  }
}

function switchAreaTab(idx) {
  var contents = document.querySelectorAll('.area-tab-content');
  contents.forEach(function(el) { el.style.display = 'none'; });
  var target = document.getElementById('area-tab-' + idx);
  if (target) target.style.display = 'block';
  var btns = document.querySelectorAll('.area-tab-btn');
  btns.forEach(function(btn) {
    var btnIdx = parseInt(btn.getAttribute('data-area-idx'));
    if (btnIdx === idx) { btn.style.background = 'var(--accent-gradient)'; btn.style.color = '#fff'; btn.style.borderColor = 'transparent'; }
    else { btn.style.background = 'var(--bg-tertiary)'; btn.style.color = 'var(--text-secondary)'; btn.style.borderColor = 'rgba(59,130,246,0.15)'; }
  });
}

// ---- Excel Export ----
function exportExcel() {
  if (!analysisData) return;
  var wb = XLSX.utils.book_new();
  var company = analysisData.company || {};
  var markets = analysisData.markets || [];
  var cross = analysisData.crossAreaInsight || {};

  // Sheet 1: 全エリアサマリー
  var s0 = [];
  s0.push(['宿泊業エリア比較サマリー — ' + (company.name || '施設名')]);
  s0.push(['出力日: ' + new Date().toLocaleDateString('ja-JP'), '', '', '', '', '', '', '', '分析URL: ' + (analysisData.url || '')]);
  s0.push([]);
  if (markets.length > 0) {
    s0.push(['No', 'エリア名', '人口(人)', '延べ宿泊者数(人泊)', '客室稼働率(%)', 'ADR(円)', 'RevPAR(円)', '外国人宿泊者数', 'ホテル数', '旅館数']);
    markets.forEach(function(mkt, idx) {
      var d = mkt.data || {};
      var label = (mkt.area.isHQ ? '🏢 ' : '📍 ') + mkt.area.label;
      s0.push([idx+1, label,
        (d.population||{}).total_population||0,
        (d.accommodation_market||{}).total_guest_nights||0,
        (d.accommodation_market||{}).occupancy_rate_pct||0,
        (d.accommodation_market||{}).adr||0,
        (d.accommodation_market||{}).revpar||0,
        (d.accommodation_market||{}).foreign_guest_nights||0,
        (d.competition||{}).hotel_count||0,
        (d.competition||{}).ryokan_count||0
      ]);
    });
    s0.push([]);
    if (cross.strategic_summary) { s0.push(['▼ 出店戦略サマリー']); s0.push([cross.strategic_summary]); s0.push([]); }
    if (cross.sales_advice) { s0.push(['▼ 集客アドバイス']); s0.push([cross.sales_advice]); s0.push([]); }
    if (cross.growth_areas) { s0.push(['▼ 成長エリア']); s0.push([cross.growth_areas]); s0.push([]); }
    if (cross.risk_areas) { s0.push(['▼ リスクエリア']); s0.push([cross.risk_areas]); }
  }
  var ws0 = XLSX.utils.aoa_to_sheet(s0);
  ws0['!cols'] = [{wch:5},{wch:24},{wch:12},{wch:16},{wch:12},{wch:10},{wch:10},{wch:14},{wch:8},{wch:8}];
  XLSX.utils.book_append_sheet(wb, ws0, '全エリアサマリー');

  // Sheet 2: 施設概要
  var s1 = [
    ['施設概要 — ' + (company.name || '')], ['出力日: ' + new Date().toLocaleDateString('ja-JP')], [],
    ['■ 基本情報'],
    ['施設名', company.name || '—'], ['所在地', company.address || '—'],
    ['施設タイプ', company.business_type || company.facility_type || '—'],
    ['主力サービス', company.main_services || '—'], ['客室数', company.room_count || '—'],
    ['料金帯', company.price_range || '—'], [], ['■ 強み'], [company.strengths || '—'], [], ['■ 改善余地'], [company.weaknesses || '—']
  ];
  var ws1 = XLSX.utils.aoa_to_sheet(s1);
  ws1['!cols'] = [{wch:18},{wch:50}];
  XLSX.utils.book_append_sheet(wb, ws1, '施設概要');

  // Sheet 3+: エリア別詳細
  markets.forEach(function(mkt, idx) {
    var m = mkt.data || {};
    var areaLabel = m.area_name || (mkt.area && mkt.area.label) || 'エリア' + (idx+1);
    var rows = [['宿泊市場エリア詳細: ' + areaLabel], []];
    if (m.population) {
      rows.push(['① 人口データ', '', 'ソース:', (m.population.source||'推計')]);
      rows.push(['総人口', m.population.total_population||0]); rows.push(['世帯数', m.population.households||0]); rows.push([]);
    }
    if (m.accommodation_market) {
      var am = m.accommodation_market;
      rows.push(['② 宿泊市場データ']);
      rows.push(['年間延べ宿泊者数(人泊)', am.total_guest_nights||0]);
      rows.push(['国内宿泊者数(人泊)', am.domestic_guest_nights||0]);
      rows.push(['外国人宿泊者数(人泊)', am.foreign_guest_nights||0]);
      rows.push(['客室稼働率(%)', am.occupancy_rate_pct||0]);
      rows.push(['ADR(円)', am.adr||0]); rows.push(['RevPAR(円)', am.revpar||0]); rows.push([]);
    }
    if (m.competition) {
      var comp = m.competition;
      rows.push(['③ 競合分析']);
      rows.push(['ホテル数', comp.hotel_count||0]); rows.push(['旅館数', comp.ryokan_count||0]);
      rows.push(['総客室数', comp.total_rooms||0]); rows.push(['民泊施設数', comp.airbnb_listings||'—']); rows.push([]);
    }
    if (m.tourism_profile) {
      var tp = m.tourism_profile;
      rows.push(['④ 観光プロファイル']);
      rows.push(['年間観光客数(人)', tp.annual_tourists||0]);
      rows.push(['外国人比率(%)', tp.foreign_tourist_pct||0]);
      rows.push(['ビジネス利用比率(%)', tp.business_trip_pct||0]);
      rows.push(['平均宿泊日数(泊)', tp.avg_stay_nights||'—']);
      rows.push(['繁忙期', tp.peak_season||'—']); rows.push([]);
    }
    if (m.potential && m.potential.ai_insight) {
      rows.push(['⑤ AIコメント']); rows.push([m.potential.ai_insight]);
    }
    var ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{wch:28},{wch:35},{wch:12},{wch:20}];
    XLSX.utils.book_append_sheet(wb, ws, areaLabel.slice(0,28));
  });

  var fileName = '宿泊業市場分析_' + (company.name || 'report') + '_' + new Date().toISOString().slice(0,10) + '.xlsx';
  XLSX.writeFile(wb, fileName);
}

// ---- Reset ----
function resetAll() {
  analysisData = null; urlInput.value = '';
  hideResults(); hideProgress(); hideError(); resultsContent.innerHTML = '';
}

// ---- UI Helpers ----
function setLoading(isLoading) { analyzeBtn.disabled = isLoading; analyzeBtn.classList.toggle('is-loading', isLoading); }
function showProgress() { progressSection.classList.add('is-active'); document.querySelectorAll('.progress__step').forEach(function(s) { s.classList.remove('is-active', 'is-done'); }); }
function hideProgress() { progressSection.classList.remove('is-active'); }
function activateStep(id) { var step = document.getElementById(id); if (step) { step.classList.add('is-active'); step.classList.remove('is-done'); } }
function completeStep(id) { var step = document.getElementById(id); if (step) { step.classList.remove('is-active'); step.classList.add('is-done'); } }
function showResults() { resultsSection.classList.add('is-active'); resultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
function hideResults() { resultsSection.classList.remove('is-active'); }
function showError(msg) { errorMsg.textContent = msg; errorMsg.classList.add('is-active'); }
function hideError() { errorMsg.classList.remove('is-active'); }
function isValidUrl(string) { try { var url = new URL(string); return url.protocol === 'http:' || url.protocol === 'https:'; } catch (e) { return false; } }
function escapeHtml(str) { if (!str) return ''; var div = document.createElement('div'); div.appendChild(document.createTextNode(str)); return div.innerHTML; }
function formatNumber(num) { if (num == null || num === '') return '—'; return Number(num).toLocaleString('ja-JP'); }
function sleep(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); }

urlInput.addEventListener('keypress', function(e) { if (e.key === 'Enter') startAnalysis(); });
