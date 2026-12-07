// Shared quotation scenario for the template-cache benchmarks.
//
// One master activity-page quotation template is compiled by every agent
// (坐席). Each agent owns a different parameter set: field names, currency
// and thousands/decimal separators. The workload builds 40,000 compile
// requests whose parameter key insertion order is shuffled per request,
// so a cache keyed by canonical (order-independent) parameters must collapse
// all permutations of the same agent onto one entry.

export const COMPILE_COUNT = 40000;

export const MASTER_TEMPLATE = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<title>活动报价单 · <%= quoteTitle %></title></head><body>',
  '<section class="quote-sheet">',
  '  <header><h1>活动报价单 · <%= quoteTitle %></h1>',
  '    <p class="agent">坐席：<%= agentName %>（工号 <%= agentId %>）</p></header>',
  '  <table class="lines">',
  '    <thead><tr><th>商品</th><th>数量</th><th>单价</th><th>小计</th></tr></thead>',
  '    <tbody>',
  '    <% _.each(lines, function(line) { %>',
  '      <tr><td><%= line.name %></td>',
  '        <td class="num"><%= line.qty %></td>',
  '        <td class="num"><%= money(line.price, cfg) %></td>',
  '        <td class="num"><%= money(line.qty * line.price, cfg) %></td></tr>',
  '    <% }); %>',
  '    </tbody>',
  '  </table>',
  '  <footer>',
  '    <p class="customer">客户：<%= customer %></p>',
  '    <p class="total">合计：<strong><%= money(total, cfg) %></strong>',
  '      <span class="currency"><%= cfg.currency %>（<%= cfg.currencyCode %>）</span></p>',
  '  </footer>',
  '</section></body></html>'
].join('\n');

// Four render agents, each with its own field naming and number/currency
// conventions. `fieldNames` is nested on purpose: its key order is shuffled
// in the workload as well.
export const AGENT_PROFILES = [
  {
    agentId: 'A-1001',
    agentName: '坐席·甲',
    currencyCode: 'CNY',
    currency: '人民币',
    currencySymbol: '¥',
    thousandsSeparator: ',',
    decimalSeparator: '.',
    fieldNames: { amount: 'amount', quantity: 'quantity', total: 'total', customer: 'customer' }
  },
  {
    agentId: 'A-1002',
    agentName: 'Agent Beta',
    currencyCode: 'USD',
    currency: 'US Dollar',
    currencySymbol: '$',
    thousandsSeparator: ',',
    decimalSeparator: '.',
    fieldNames: { amount: 'price', quantity: 'qty', total: 'amountDue', customer: 'buyer' }
  },
  {
    agentId: 'A-1003',
    agentName: 'Agent Gamma',
    currencyCode: 'EUR',
    currency: 'Euro',
    currencySymbol: '€',
    thousandsSeparator: '.',
    decimalSeparator: ',',
    fieldNames: { amount: 'montant', quantity: 'quantite', total: 'totalTTC', customer: 'client' }
  },
  {
    agentId: 'A-1004',
    agentName: 'एजेंट Delta',
    currencyCode: 'INR',
    currency: 'Indian Rupee',
    currencySymbol: '₹',
    thousandsSeparator: ',',
    decimalSeparator: '.',
    fieldNames: { amount: 'value', quantity: 'count', total: 'sum', customer: 'party' }
  }
];

// Deterministic pseudo-random permutation so benchmarks are reproducible.
function seededRandom(seed) {
  let state = seed >>> 0;
  return function() {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function shuffledCopy(obj, random) {
  var keys = Object.keys(obj);
  for (var i = keys.length - 1; i > 0; i -= 1) {
    var j = Math.floor(random() * (i + 1));
    var tmp = keys[i];
    keys[i] = keys[j];
    keys[j] = tmp;
  }
  var copy = {};
  for (var k = 0; k < keys.length; k += 1) {
    var key = keys[k];
    var value = obj[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      value = shuffledCopy(value, random);
    }
    copy[key] = value;
  }
  return copy;
}

// Build `count` compile requests. Parameters for request i always describe
// agent `i % AGENT_PROFILES.length`, but their key insertion order (including
// nested `fieldNames`) is permuted. Content is identical for all permutations.
export function buildRequests(count) {
  var requests = new Array(count);
  for (var i = 0; i < count; i += 1) {
    var profile = AGENT_PROFILES[i % AGENT_PROFILES.length];
    var random = seededRandom(0x9e3779b9 ^ (i * 2654435761));
    requests[i] = {
      text: MASTER_TEMPLATE,
      params: shuffledCopy(profile, random)
    };
  }
  return requests;
}

// Render-time money formatting honoring the agent's currency and separators.
export function formatMoney(value, cfg) {
  var fixed = Number(value).toFixed(2);
  var parts = fixed.split('.');
  var integer = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, function(match) {
    return match + cfg.thousandsSeparator;
  });
  return cfg.currencySymbol + integer + cfg.decimalSeparator + parts[1];
}

export function sampleData(profile) {
  return {
    quoteTitle: '年终大促报价',
    agentName: profile.agentName,
    agentId: profile.agentId,
    customer: '示例商户有限公司',
    total: 1234567.89,
    cfg: profile,
    money: formatMoney,
    lines: [
      { name: '云服务器套餐', qty: 3, price: 1299.5 },
      { name: '带宽包年', qty: 1, price: 48000 },
      { name: '技术支持', qty: 12, price: 800 }
    ]
  };
}
