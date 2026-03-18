/**
 * /api/ocr — AI 发票识别接口
 * 接收 base64 图片，调用 Claude Vision API 识别，返回结构化字段
 */
const fetch = require('node-fetch');

module.exports = async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  try {
    const { base64, mimeType, engine, demoType, text } = req.body || {};

    // ── 纯文字提取模式 ──
    if (text) {
      const CLAUDE_KEY = process.env.CLAUDE_API_KEY;
      if (CLAUDE_KEY) {
        const result = await extractWithClaude(CLAUDE_KEY, text);
        return res.json({ ok: true, ...result });
      }
      return res.json({ ok: true, ...extractWithRegex(text) });
    }

    // ── 演示模式 ──
    if (engine === 'demo' || (!base64 && !process.env.CLAUDE_API_KEY)) {
      return res.json({ ok: true, ...getDemoData(demoType || 'cn_vat') });
    }

    // ── 真实识别模式 ──
    if (!base64) return res.status(400).json({ ok: false, error: '未收到图片' });

    const CLAUDE_KEY = process.env.CLAUDE_API_KEY;
    if (!CLAUDE_KEY) {
      return res.json({ ok: true, ...getDemoData(demoType || 'cn_vat'), _note: 'CLAUDE_API_KEY not set, using demo' });
    }

    const result = await ocrWithClaude(CLAUDE_KEY, base64, mimeType || 'image/jpeg');
    return res.json({ ok: true, ...result });

  } catch (err) {
    console.error('[OCR Error]', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};

// ═══════════════════════════════════════════
//  Claude Vision API
// ═══════════════════════════════════════════
async function ocrWithClaude(apiKey, base64Image, mimeType) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2000,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64Image } },
          { type: 'text', text: INVOICE_PROMPT }
        ]
      }]
    })
  });

  if (!resp.ok) throw new Error(`Claude API error: ${resp.status}`);
  const data = await resp.json();
  const jsonMatch = data.content[0].text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('Claude response parse error');
  const parsed = JSON.parse(jsonMatch[0]);
  return { engine: 'claude', invoice_type: parsed.invoice_type || 'Unknown', fields: parsed.fields || {}, confidence: parsed.confidence || {}, raw_text: parsed.raw_text || '' };
}

async function extractWithClaude(apiKey, text) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514', max_tokens: 1500,
      messages: [{ role: 'user', content: `从以下发票/凭证文字提取信息，只返回JSON：{"fields":{...},"confidence":{...}}\n\n${text}` }]
    })
  });
  const data = await resp.json();
  const m = data.content[0].text.match(/\{[\s\S]*\}/);
  if (!m) return extractWithRegex(text);
  const p = JSON.parse(m[0]);
  return { engine: 'claude', fields: p.fields || {}, confidence: p.confidence || {}, raw_text: text };
}

const INVOICE_PROMPT = `你是专业的发票识别助手。分析图片，提取字段，只返回JSON：
{
  "invoice_type": "发票类型",
  "fields": {
    "payee": "收款方名称", "amount": 数字(含税总额), "currency": "CNY/USD/EUR...",
    "tax_rate": 数字(如13), "tax_amount": 数字, "invoice_no": "发票号",
    "date": "YYYY-MM-DD", "purpose": "用途", "tax_id": "税号",
    "swift": "SWIFT代码", "account_no": "账号", "bank_name": "开户行"
  },
  "confidence": { 每个字段0-1的置信度 },
  "raw_text": "图片完整文字"
}
缺少的字段不要包含。金额纯数字。日期YYYY-MM-DD。`;

// ═══════════════════════════════════════════
//  正则提取（无API时备选）
// ═══════════════════════════════════════════
function extractWithRegex(text) {
  const fields = {}, confidence = {};
  const tryMatch = (key, patterns, transform) => {
    for (let i = 0; i < patterns.length; i++) {
      const m = text.match(patterns[i]);
      if (m) { fields[key] = transform ? transform(m) : m[1].trim(); confidence[key] = i === 0 ? 0.8 : 0.6; break; }
    }
  };
  tryMatch('invoice_no', [/发票号[码号]?\s*[:：]?\s*(\d{8,20})/, /Invoice\s*(?:No|Number|#)\s*[:.]?\s*([A-Z0-9-]{4,30})/i]);
  tryMatch('amount', [/(?:合计|总[金额计]|Total|Amount)\s*[:：]?\s*[¥$€£]?\s*([\d,]+\.?\d{0,2})/i], m => parseFloat(m[1].replace(/,/g,'')));
  tryMatch('payee', [/(?:销售方名称|收款方|Payee|Vendor|Seller)\s*[:：]?\s*(.{2,60})/i]);
  tryMatch('date', [/(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})/], m => `${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`);
  tryMatch('currency', [/(?:币种|Currency)\s*[:：]?\s*(CNY|USD|EUR|GBP|HKD|JPY)/i, /(人民币|美[元金]|欧元|英镑)/], m => {
    const map = {'人民币':'CNY','美元':'USD','美金':'USD','欧元':'EUR','英镑':'GBP'};
    return map[m[1]] || m[1].toUpperCase();
  });
  return { engine: 'regex', fields, confidence, raw_text: text };
}

// ═══════════════════════════════════════════
//  演示数据
// ═══════════════════════════════════════════
function getDemoData(type) {
  const demos = {
    cn_vat: { engine:'demo', invoice_type:'增值税专用发票',
      fields: { payee:'腾讯云计算（北京）有限责任公司', amount:136210, currency:'CNY', tax_rate:6, tax_amount:7710, invoice_no:'04920312', date:'2025-01-15', purpose:'云计算服务费 2025年1月', tax_id:'91110108MA01G3XQ7U' },
      confidence: { payee:0.97, amount:0.98, currency:0.99, tax_rate:0.95, tax_amount:0.96, invoice_no:0.99, date:0.95, purpose:0.85, tax_id:0.97 },
      raw_text: '发票号码：04920312\n销售方：腾讯云计算（北京）有限责任公司\n价税合计：¥136,210.00\n税率6% 税额¥7,710.00' },
    us_invoice: { engine:'demo', invoice_type:'International Invoice',
      fields: { payee:'Amazon Web Services, Inc.', amount:8432.50, currency:'USD', invoice_no:'INV-2025-AWS-00847', date:'2025-02-01', purpose:'AWS Cloud Infrastructure - January 2025', swift:'CHASUS33', account_no:'2837291045', bank_name:'JPMorgan Chase Bank, N.A.' },
      confidence: { payee:0.96, amount:0.97, currency:0.98, invoice_no:0.99, date:0.95, purpose:0.88, swift:0.92, account_no:0.90, bank_name:0.93 },
      raw_text: 'Invoice #: INV-2025-AWS-00847\nAmazon Web Services, Inc.\nTotal: $8,432.50\nSWIFT: CHASUS33' },
    eu_invoice: { engine:'demo', invoice_type:'EU VAT Invoice',
      fields: { payee:'SAP SE', amount:23800, currency:'EUR', tax_rate:19, tax_amount:3800, invoice_no:'SAP-2025-DE-19283', date:'2025-01-20', purpose:'SAP S/4HANA Cloud License - Q1 2025' },
      confidence: { payee:0.95, amount:0.96, currency:0.98, tax_rate:0.94, tax_amount:0.93, invoice_no:0.97, date:0.96, purpose:0.87 },
      raw_text: 'Rechnungsnr.: SAP-2025-DE-19283\nSAP SE\nBruttobetrag: €23,800.00\nMwSt. 19%' },
    jp_invoice: { engine:'demo', invoice_type:'請求書',
      fields: { payee:'株式会社NTTドコモ', amount:550000, currency:'JPY', tax_rate:10, tax_amount:50000, invoice_no:'NTT-2025-00392', date:'2025-01-25', purpose:'通信回線サービス利用料 2025年1月分' },
      confidence: { payee:0.93, amount:0.95, currency:0.99, tax_rate:0.94, tax_amount:0.92, invoice_no:0.96, date:0.95, purpose:0.82 },
      raw_text: '請求番号: NTT-2025-00392\n株式会社NTTドコモ\n請求金額: ¥550,000\n消費税10%' },
    hk_invoice: { engine:'demo', invoice_type:'HK Invoice',
      fields: { payee:'Alibaba Cloud (Hong Kong) Limited', amount:65800, currency:'HKD', invoice_no:'ALIHK-2025-01-0058', date:'2025-01-18', purpose:'Cloud Computing Service' },
      confidence: { payee:0.95, amount:0.96, currency:0.97, invoice_no:0.98, date:0.94, purpose:0.85 },
      raw_text: 'Invoice No.: ALIHK-2025-01-0058\nAlibaba Cloud (HK)\nTotal: HK$65,800.00' },
  };
  return demos[type] || demos.cn_vat;
}
