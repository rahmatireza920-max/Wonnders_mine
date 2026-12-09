const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false },
});

// ---- Game settings (edit freely) ----
const RATE = 100;          // coins per hour into the vault
const CAP_HOURS = 8;       // vault fills up after this many hours
const REF_BONUS = 500;     // coins for both sides on a referral
const REF_SPINS = 2;       // spins for the inviter
const SPIN_PRIZES = [      // [coins, weight]
  [50, 40], [100, 30], [250, 15], [500, 10], [1000, 4], [5000, 1],
];
const TASKS = [            // replace the links with your own
  { id: 'join_channel', title: 'Join our channel', reward: 5000, url: 'https://t.me/Wonnders_Mine' },
  { id: 'follow_x', title: 'Follow us on X', reward: 500, url: 'https://x.com' },
  { id: 'sponsor_1', title: 'Sponsored: visit partner', reward: 750, url: 'https://example.com' },
];

function verify(initData) {
  if (!initData) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
  if (calc !== hash) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return null;
  try {
    return { user: JSON.parse(p.get('user')), start: p.get('start_param') || '' };
  } catch (e) {
    return null;
  }
}

const vaultOf = (u) => {
  const hrs = Math.min(CAP_HOURS, (Date.now() - new Date(u.last_claim).getTime()) / 3600000);
  return Math.max(0, Math.floor(hrs * RATE));
};
const today = () => new Date().toISOString().slice(0, 10);

// Versioned update: fails safely if another request changed the row first
async function update(u, patch) {
  const { data, error } = await sb
    .from('users')
    .update({ ...patch, v: u.v + 1 })
    .eq('tg_id', u.tg_id)
    .eq('v', u.v)
    .select()
    .single();
  if (error || !data) throw new Error('Busy, please try again');
  return data;
}

async function getUser(tgUser, start) {
  let { data: u } = await sb.from('users').select('*').eq('tg_id', tgUser.id).maybeSingle();
  if (u) return u;
  const row = { tg_id: tgUser.id, username: tgUser.username || null, first_name: tgUser.first_name || '' };
  const m = /^ref_(\d+)$/.exec(start);
  const refId = m ? Number(m[1]) : null;
  if (refId && refId !== tgUser.id) {
    const { data: inviter } = await sb.from('users').select('*').eq('tg_id', refId).maybeSingle();
    if (inviter) {
      row.referred_by = refId;
      row.balance = REF_BONUS;
      await update(inviter, {
        balance: Number(inviter.balance) + REF_BONUS,
        spins: inviter.spins + REF_SPINS,
        friends_count: inviter.friends_count + 1,
      }).catch(() => {});
    }
  }
  const { data, error } = await sb.from('users').insert(row).select().single();
  if (error) {
    const { data: again } = await sb.from('users').select('*').eq('tg_id', tgUser.id).maybeSingle();
    if (!again) throw new Error('DB: ' + error.message);
    return again;

  }
  return data;
}

async function snapshot(u) {
  const { data: chClaim } = await sb.from('channel_claims').select('claimed_at').eq('tg_id', u.tg_id).maybeSingle();
  const { data: done } = await sb.from('completed_tasks').select('task_id').eq('tg_id', u.tg_id);
  const { data: top } = await sb
    .from('users').select('tg_id,username,first_name,balance')
    .order('balance', { ascending: false }).limit(20);
  const { count } = await sb.from('users').select('*', { count: 'exact', head: true }).gt('balance', u.balance);
  const doneSet = new Set((done || []).map((d) => d.task_id));
  return {
    me: { id: u.tg_id, name: u.first_name || u.username || 'Player' },
    balance: Number(u.balance),
    vault: vaultOf(u),
    cap: RATE * CAP_HOURS,
    rate: RATE,
    spins: u.spins,
    streak: u.streak,
    canCheckin: u.last_checkin !== today(),
    friends: u.friends_count,
    refBonus: REF_BONUS,
    rank: (count || 0) + 1,
    tasks: TASKS.map((t) => ({ ...t, done: doneSet.has(t.id) })),
    channelWait: chClaim ? Math.max(0, new Date(chClaim.claimed_at).getTime() + 86400000 - Date.now()) : 0,
    top: (top || []).map((t) => ({
      name: t.first_name || t.username || 'Player',
      balance: Number(t.balance),
      me: t.tg_id === u.tg_id,
    })),
  };
}

function pickPrize() {
  const total = SPIN_PRIZES.reduce((s, p) => s + p[1], 0);
  let r = Math.random() * total;
  for (const [coins, w] of SPIN_PRIZES) {
    if ((r -= w) < 0) return coins;
  }
  return SPIN_PRIZES[0][0];
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const auth = verify(body.initData);
    if (!auth) return res.status(401).json({ error: 'Open the game from Telegram' });
    let u = await getUser(auth.user, auth.start);
    let result = {};

    switch (body.action) {
      case 'state':
        break;
      case 'claim': {
        const amount = vaultOf(u);
        if (amount < 1) throw new Error('Vault is empty');
        u = await update(u, { balance: Number(u.balance) + amount, last_claim: new Date().toISOString() });
        result = { gained: amount };
        break;
      }
      case 'spin': {
        if (u.spins < 1) throw new Error('No spins left');
        const prize = pickPrize();
        u = await update(u, { balance: Number(u.balance) + prize, spins: u.spins - 1 });
        result = { prize };
        break;
      }
      case 'checkin': {
        if (u.last_checkin === today()) throw new Error('Already checked in today');
        const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
        const streak = u.last_checkin === yest ? u.streak + 1 : 1;
        const reward = 100 * Math.min(streak, 7);
        u = await update(u, {
          balance: Number(u.balance) + reward, streak, last_checkin: today(), spins: u.spins + 1,
        });
        result = { reward, streak };
        break;
      }
      case 'task': {
        const t = TASKS.find((x) => x.id === body.id);
        if (!t) throw new Error('Unknown task');
        if (t.id === 'join_channel') {
  const r = await fetch('https://api.telegram.org/bot' + process.env.BOT_TOKEN + '/getChatMember?chat_id=@Wonnders_Mine&user_id=' + u.tg_id);
  const j = await r.json();
  const st = j.ok && j.result && j.result.status;
  if (!['member', 'administrator', 'creator'].includes(st)) throw new Error('Join the channel first');
  const { data: c } = await sb.from('channel_claims').select('claimed_at').eq('tg_id', u.tg_id).maybeSingle();
  if (c && Date.now() - new Date(c.claimed_at).getTime() < 86400000) throw new Error('Come back later');
  await sb.from('channel_claims').upsert({ tg_id: u.tg_id, claimed_at: new Date().toISOString() });
  u = await update(u, { balance: Number(u.balance) + t.reward });
  result = { reward: t.reward };
  break;
    }
        const { error } = await sb.from('completed_tasks').insert({ tg_id: u.tg_id, task_id: t.id });
        if (error) throw new Error('Task already completed');
        u = await update(u, { balance: Number(u.balance) + t.reward });
        result = { reward: t.reward };
        break;
      }
      default:
        throw new Error('Unknown action');
    }
    return res.status(200).json({ ok: true, ...result, state: await snapshot(u) });
  } catch (e) {
    return res.status(400).json({ error: e.message || 'Something went wrong' });
  }
};
