const fs = require('fs');
const path = require('path');

const dataDir = path.join(__dirname, '../data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const dbPath = path.join(dataDir, 'db.json');

function loadDB() {
  try { return JSON.parse(fs.readFileSync(dbPath, 'utf8')); }
  catch { return { businesses: [], transactions: [], plans: [] }; }
}

function saveDB(data) {
  fs.writeFileSync(dbPath, JSON.stringify(data, null, 2));
}

function initDB() {
  const data = loadDB();
  if (!data.businesses)    data.businesses    = [];
  if (!data.transactions)  data.transactions  = [];
  saveDB(data);
  console.log('✅ Database initialized');
}

// ── Business (hotspot owner) management ───────────────────────────────────────
function createBusiness({ ownerTelegramId, businessName, plans }) {
  const data = loadDB();
  const business = {
    id: 'BIZ_' + Date.now() + Math.floor(Math.random() * 1000),
    ownerTelegramId: String(ownerTelegramId),
    businessName,
    plans: plans || [
      { id: '1hr',  label: '1 Hour',  price: 100,  duration: '1 Hour'  },
      { id: '3hr',  label: '3 Hours', price: 200,  duration: '3 Hours' },
      { id: 'day',  label: 'Daily',   price: 500,  duration: '24 Hours' },
      { id: 'week', label: 'Weekly',  price: 1500, duration: '7 Days'  },
    ],
    mikrotikHost:     null,
    mikrotikUser:     null,
    mikrotikPass:     null,
    mikrotikEnabled:  false,
    bankCode:         null,
    bankName:         null,
    accountNumber:    null,
    accountName:      null,
    subaccountCode:   null, // set once Paystack subaccount is created
    totalEarnings:    0,
    totalCustomers:   0,
    status:           'trial', // trial -> active -> expired
    subscriptionExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(), // 7-day free trial
    monthlyFee:       parseInt(process.env.MONTHLY_FEE || '15000'),
    lastReminderSent: null, // tracks which reminder day was last sent (3, 1, 0)
    createdAt:        new Date().toISOString(),
  };
  data.businesses.push(business);
  saveDB(data);
  return business;
}

function getBusinessByOwner(telegramId) {
  const data = loadDB();
  return data.businesses.find(b => b.ownerTelegramId === String(telegramId));
}

function getBusinessById(businessId) {
  const data = loadDB();
  return data.businesses.find(b => b.id === businessId);
}

function getAllBusinesses() {
  const data = loadDB();
  return data.businesses;
}

function updateBusiness(businessId, updates) {
  const data = loadDB();
  const biz = data.businesses.find(b => b.id === businessId);
  if (!biz) return null;
  Object.assign(biz, updates);
  saveDB(data);
  return biz;
}

function addPlan(businessId, plan) {
  const data = loadDB();
  const biz = data.businesses.find(b => b.id === businessId);
  if (!biz) return null;
  plan.id = plan.id || ('plan_' + Date.now());
  biz.plans.push(plan);
  saveDB(data);
  return biz;
}

function removePlan(businessId, planId) {
  const data = loadDB();
  const biz = data.businesses.find(b => b.id === businessId);
  if (!biz) return null;
  biz.plans = biz.plans.filter(p => p.id !== planId);
  saveDB(data);
  return biz;
}

// ── Transactions ────────────────────────────────────────────────────────────
function createTransaction({ businessId, customerTelegramId, customerPhone, planId, planLabel, amount, reference }) {
  const data = loadDB();
  const tx = {
    id: 'TX_' + Date.now() + Math.floor(Math.random() * 1000),
    businessId,
    customerTelegramId: customerTelegramId ? String(customerTelegramId) : null,
    customerPhone:      customerPhone || null,
    planId, planLabel, amount,
    reference,
    voucherCode: null,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  data.transactions.push(tx);
  saveDB(data);
  return tx;
}

function getTransactionByRef(reference) {
  const data = loadDB();
  return data.transactions.find(t => t.reference === reference);
}

function completeTransaction(reference, voucherCode) {
  const data = loadDB();
  const tx = data.transactions.find(t => t.reference === reference);
  if (!tx) return null;
  tx.status = 'completed';
  tx.voucherCode = voucherCode;
  tx.completedAt = new Date().toISOString();

  const biz = data.businesses.find(b => b.id === tx.businessId);
  if (biz) {
    biz.totalEarnings  = (biz.totalEarnings || 0) + tx.amount;
    biz.totalCustomers = (biz.totalCustomers || 0) + 1;
  }

  saveDB(data);
  return tx;
}

function getBusinessTransactions(businessId, limit = 10) {
  const data = loadDB();
  return data.transactions
    .filter(t => t.businessId === businessId && t.status === 'completed')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, limit);
}

// ── Subscription management ────────────────────────────────────────────────────
function isBusinessActive(businessId) {
  const biz = getBusinessById(businessId);
  if (!biz) return false;
  if (biz.status === 'suspended') return false; // manually suspended by you
  const expiresAt = new Date(biz.subscriptionExpiresAt);
  return expiresAt.getTime() > Date.now();
}

function renewSubscription(businessId, days = 30) {
  const data = loadDB();
  const biz = data.businesses.find(b => b.id === businessId);
  if (!biz) return null;

  const now = Date.now();
  const currentExpiry = new Date(biz.subscriptionExpiresAt).getTime();
  // If already expired, renew from today. If still active, extend from current expiry.
  const base = currentExpiry > now ? currentExpiry : now;

  biz.subscriptionExpiresAt = new Date(base + days * 24 * 60 * 60 * 1000).toISOString();
  biz.status = 'active';
  biz.lastReminderSent = null; // reset so reminders fire again next cycle
  saveDB(data);
  return biz;
}

function checkAndUpdateExpiredBusinesses() {
  const data = loadDB();
  let changed = false;
  data.businesses.forEach(biz => {
    const expired = new Date(biz.subscriptionExpiresAt).getTime() <= Date.now();
    if (expired && biz.status !== 'expired' && biz.status !== 'suspended') {
      biz.status = 'expired';
      changed = true;
    }
  });
  if (changed) saveDB(data);
  return data.businesses.filter(b => b.status === 'expired');
}

function getDaysRemaining(businessId) {
  const biz = getBusinessById(businessId);
  if (!biz) return 0;
  const ms = new Date(biz.subscriptionExpiresAt).getTime() - Date.now();
  return Math.ceil(ms / (24 * 60 * 60 * 1000));
}

/**
 * Returns businesses that need a reminder sent today.
 * Reminders go out at: 3 days before, 1 day before, and day-of expiry.
 * Each business only gets ONE reminder per milestone (tracked via lastReminderSent).
 */
function getBusinessesNeedingReminder() {
  const data = loadDB();
  const toRemind = [];

  data.businesses.forEach(biz => {
    if (biz.status === 'suspended') return; // skip manually suspended

    const daysLeft = Math.ceil((new Date(biz.subscriptionExpiresAt).getTime() - Date.now()) / (24 * 60 * 60 * 1000));

    let milestone = null;
    if (daysLeft === 3) milestone = 3;
    else if (daysLeft === 1) milestone = 1;
    else if (daysLeft <= 0) milestone = 0;

    if (milestone !== null && biz.lastReminderSent !== milestone) {
      toRemind.push({ business: biz, daysLeft: milestone });
    }
  });

  return toRemind;
}

function markReminderSent(businessId, milestone) {
  const data = loadDB();
  const biz = data.businesses.find(b => b.id === businessId);
  if (!biz) return;
  biz.lastReminderSent = milestone;
  saveDB(data);
}

function getTodayStats(businessId) {
  const data = loadDB();
  const today = new Date().toISOString().slice(0, 10);
  const todayTx = data.transactions.filter(t =>
    t.businessId === businessId &&
    t.status === 'completed' &&
    t.completedAt && t.completedAt.slice(0, 10) === today
  );
  const earnings  = todayTx.reduce((sum, t) => sum + t.amount, 0);
  const customers = todayTx.length;
  return { earnings, customers, transactions: todayTx };
}

// ── Platform-wide stats (super admin) ──────────────────────────────────────────
function getPlatformStats() {
  const data = loadDB();
  const completed = data.transactions.filter(t => t.status === 'completed');
  const totalRevenue = completed.reduce((sum, t) => sum + t.amount, 0);
  return {
    totalBusinesses:  data.businesses.length,
    activeBusinesses: data.businesses.filter(b => b.status === 'active').length,
    totalRevenue,
    totalTransactions: completed.length,
    businesses: data.businesses,
  };
}

module.exports = {
  initDB,
  createBusiness, getBusinessByOwner, getBusinessById, getAllBusinesses, updateBusiness,
  addPlan, removePlan,
  createTransaction, getTransactionByRef, completeTransaction, getBusinessTransactions, getTodayStats,
  getPlatformStats,
  isBusinessActive, renewSubscription, checkAndUpdateExpiredBusinesses, getDaysRemaining,
  getBusinessesNeedingReminder, markReminderSent,
};
