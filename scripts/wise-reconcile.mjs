/**
 * Reconcile Wise payments that were received but never matched to a user.
 *
 * Lists WisePaymentEvent rows with no user (eventKind = payment) and, for each, the
 * pending/recent WiseCheckoutAttempt rows with the same SKU price. Read-only by default.
 *
 *   MONGODB_URI=... node scripts/wise-reconcile.mjs                 # dry run: print report
 *   MONGODB_URI=... node scripts/wise-reconcile.mjs --apply <transferId>=<userEmail> [...]
 *
 * --apply upgrades the named user for the named transfer (same fields as
 * applyWisePaymentUpgrade) and marks the matching checkout attempt completed.
 * It never guesses: you choose the user for each transfer after reading the report.
 */
import mongoose from 'mongoose';

const PRICE = { monthly_standard: 7, monthly_pro: 12, annual_standard: 70, annual_pro: 120 };
const uri = process.env.MONGODB_URI;
if (!uri) { console.error('MONGODB_URI is required'); process.exit(1); }

function skuForUsd(usd) {
  const hits = Object.entries(PRICE).filter(([, p]) => usd >= p * 0.9 && usd <= p * 1.02);
  return hits.length === 1 ? hits[0][0] : null;
}
function addPeriod(from, cycle) {
  const d = new Date(from);
  if (cycle === 'annual') d.setFullYear(d.getFullYear() + 1); else d.setMonth(d.getMonth() + 1);
  return d;
}

await mongoose.connect(uri);
const db = mongoose.connection.db;
const events = db.collection('wisepaymentevents');
const attempts = db.collection('wisecheckoutattempts');
const users = db.collection('users');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const pairs = args.filter((a) => a.includes('=')).map((a) => a.split('='));

if (!apply) {
  const unmatched = await events.find({ eventKind: 'payment', $or: [{ userId: null }, { userId: { $exists: false } }] })
    .sort({ occurredAt: 1 }).toArray();
  console.log(`${unmatched.length} unmatched Wise payment(s)\n`);
  for (const e of unmatched) {
    const usd = e.amountUsd ?? (e.currency === 'USD' ? e.amount : null);
    const sku = usd != null ? skuForUsd(usd) : null;
    console.log(`transfer ${e.transferId}  ${e.occurredAt?.toISOString?.()}  ${e.amount} ${e.currency}  usd=${usd}  status=${e.status}  sku=${sku}`);
    if (!sku) { console.log('   (amount does not match a plan price)\n'); continue; }
    const since = new Date(new Date(e.occurredAt).getTime() - 7 * 864e5);
    const cands = await attempts.find({ sku, createdAt: { $gte: since, $lte: new Date(new Date(e.occurredAt).getTime() + 864e5) } }).sort({ createdAt: 1 }).toArray();
    for (const a of cands) {
      const u = await users.findOne({ _id: a.userId }, { projection: { email: 1, plan: 1 } });
      console.log(`   candidate: ${u?.email}  plan=${u?.plan}  attempt=${a.reference}  status=${a.status}  at ${a.createdAt.toISOString()}`);
    }
    if (!cands.length) console.log('   no checkout attempts for that SKU near this date');
    console.log('');
  }
  console.log('To apply: node scripts/wise-reconcile.mjs --apply <transferId>=<userEmail> ...');
} else {
  for (const [transferId, email] of pairs) {
    const e = await events.findOne({ eventKind: 'payment', transferId: String(transferId) });
    const u = await users.findOne({ email: email.toLowerCase() });
    if (!e || !u) { console.log(`skip ${transferId}=${email}: event or user not found`); continue; }
    const usd = e.amountUsd ?? (e.currency === 'USD' ? e.amount : null);
    const sku = usd != null ? skuForUsd(usd) : null;
    if (!sku) { console.log(`skip ${transferId}: amount does not match a plan`); continue; }
    if (u.wisePurchaseTransferId === Number(transferId)) { console.log(`skip ${transferId}: already applied`); continue; }
    const [cycle, plan] = [sku.split('_')[0], sku.split('_')[1]];
    const now = new Date();
    const base = u.paymentProvider === 'wise' && u.subscriptionEndDate && u.subscriptionEndDate > now ? u.subscriptionEndDate : now;
    await users.updateOne({ _id: u._id }, {
      $set: { plan, billingCycle: cycle, subscriptionStartDate: now, subscriptionEndDate: addPeriod(base, cycle), paymentProvider: 'wise', wisePurchaseTransferId: Number(transferId), wiseRenewalReminderSentAt: null },
      $unset: { wisePaymentReference: '', wisePendingPlan: '', wisePendingBillingCycle: '', wisePendingSku: '' },
    });
    await events.updateOne({ _id: e._id }, { $set: { userId: u._id, plan, billingCycle: cycle } });
    await attempts.updateMany({ userId: u._id, status: 'pending' }, { $set: { status: 'completed', transferId: Number(transferId) } });
    console.log(`upgraded ${email} -> ${plan} (${cycle}) for transfer ${transferId}`);
  }
}
await mongoose.disconnect();
