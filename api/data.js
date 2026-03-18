/**
 * /api/data — 付款申请数据增删改查
 * 使用 Supabase 作为数据库
 *
 * POST   /api/data?action=create   创建申请
 * POST   /api/data?action=list     查看申请列表
 * POST   /api/data?action=get      查看单条申请
 * POST   /api/data?action=approve  审批操作
 */
const fetch = require('node-fetch');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

function supaFetch(path, options = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': options.prefer || 'return=representation',
      ...options.headers,
    }
  });
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const action = req.query.action;

  // ── 如果 Supabase 未配置，使用内存存储（演示用）──
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return handleWithMemory(action, req.body, res);
  }

  try {
    switch (action) {
      case 'create': return await createRequest(req.body, res);
      case 'list':   return await listRequests(req.body, res);
      case 'get':    return await getRequest(req.body, res);
      case 'approve':return await approveRequest(req.body, res);
      default: return res.status(400).json({ ok: false, error: 'Unknown action' });
    }
  } catch (err) {
    console.error(`[Data ${action}]`, err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};

// ═══════════════════════════════════════════
//  Supabase 模式
// ═══════════════════════════════════════════
async function createRequest(body, res) {
  const { applicant, data, approvers } = body;
  const id = 'PAY-' + new Date().getFullYear() + '-' + String(Date.now()).slice(-6);

  const record = {
    id,
    applicant_name: applicant?.name || '未知',
    applicant_email: applicant?.email || '',
    status: 'pending',
    payee_name: data?.payee || '',
    amount: parseFloat(data?.amount) || 0,
    currency: data?.currency || 'CNY',
    purpose: data?.purpose || '',
    invoice_no: data?.invoice_no || '',
    invoice_date: data?.invoice_date || null,
    tax_rate: data?.tax_rate || null,
    tax_amount: data?.tax_amount || null,
    bank_country: data?.bank_country || '',
    swift_code: data?.swift || '',
    account_no: data?.account_no || '',
    bank_name: data?.bank_name || '',
    form_data: JSON.stringify(data),
    approvers: JSON.stringify(approvers || []),
    current_step: 0,
    created_at: new Date().toISOString(),
  };

  const resp = await supaFetch('payment_requests', {
    method: 'POST',
    body: JSON.stringify(record),
  });

  if (!resp.ok) throw new Error(await resp.text());
  const result = await resp.json();
  return res.json({ ok: true, id, record: result[0] });
}

async function listRequests(body, res) {
  const { filter, email } = body || {};
  let path = 'payment_requests?order=created_at.desc&limit=50';

  if (filter === 'my' && email) {
    path += `&applicant_email=eq.${encodeURIComponent(email)}`;
  } else if (filter === 'pending_approval' && email) {
    // 查找当前审批人包含此email的待审批记录
    path += '&status=eq.pending';
  }

  const resp = await supaFetch(path);
  if (!resp.ok) throw new Error(await resp.text());
  return res.json({ ok: true, data: await resp.json() });
}

async function getRequest(body, res) {
  const { id } = body;
  const resp = await supaFetch(`payment_requests?id=eq.${encodeURIComponent(id)}`);
  if (!resp.ok) throw new Error(await resp.text());
  const data = await resp.json();
  if (!data.length) return res.status(404).json({ ok: false, error: 'Not found' });
  return res.json({ ok: true, data: data[0] });
}

async function approveRequest(body, res) {
  const { id, approver_email, action, comment } = body;
  // action = 'approve' | 'reject'

  // 获取当前记录
  const getResp = await supaFetch(`payment_requests?id=eq.${encodeURIComponent(id)}`);
  const records = await getResp.json();
  if (!records.length) return res.status(404).json({ ok: false, error: 'Not found' });

  const record = records[0];
  const approvers = JSON.parse(record.approvers || '[]');
  const currentStep = record.current_step || 0;

  if (action === 'reject') {
    // 拒绝：直接结束
    await supaFetch(`payment_requests?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: 'rejected',
        updated_at: new Date().toISOString(),
        rejection_comment: comment || '',
        rejected_by: approver_email,
      })
    });
    return res.json({ ok: true, status: 'rejected' });
  }

  // 通过：进入下一步
  const nextStep = currentStep + 1;
  const allDone = nextStep >= approvers.length;

  await supaFetch(`payment_requests?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      current_step: nextStep,
      status: allDone ? 'approved' : 'pending',
      updated_at: new Date().toISOString(),
      [`step${currentStep}_approved_by`]: approver_email,
      [`step${currentStep}_approved_at`]: new Date().toISOString(),
      [`step${currentStep}_comment`]: comment || '',
    })
  });

  return res.json({ ok: true, status: allDone ? 'approved' : 'pending', nextStep });
}

// ═══════════════════════════════════════════
//  内存模式（未配置Supabase时的演示）
// ═══════════════════════════════════════════
const memoryDB = [];

function handleWithMemory(action, body, res) {
  switch (action) {
    case 'create': {
      const id = 'PAY-' + new Date().getFullYear() + '-' + String(Date.now()).slice(-6);
      const record = { id, ...body?.data, status: 'pending', approvers: body?.approvers || [], current_step: 0, created_at: new Date().toISOString(), applicant: body?.applicant };
      memoryDB.unshift(record);
      return res.json({ ok: true, id, record, _note: 'Stored in memory (configure Supabase for persistence)' });
    }
    case 'list': {
      return res.json({ ok: true, data: memoryDB });
    }
    case 'get': {
      const r = memoryDB.find(r => r.id === body?.id);
      return r ? res.json({ ok: true, data: r }) : res.status(404).json({ ok: false, error: 'Not found' });
    }
    case 'approve': {
      const r = memoryDB.find(r => r.id === body?.id);
      if (!r) return res.status(404).json({ ok: false, error: 'Not found' });
      if (body?.action === 'reject') { r.status = 'rejected'; }
      else { r.current_step = (r.current_step || 0) + 1; r.status = r.current_step >= (r.approvers?.length || 1) ? 'approved' : 'pending'; }
      return res.json({ ok: true, status: r.status });
    }
    default:
      return res.status(400).json({ ok: false, error: 'Unknown action' });
  }
}
