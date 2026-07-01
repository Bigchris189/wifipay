require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const express = require('express');
const cron    = require('node-cron');

const db = require('./database');
const { generateVoucher } = require('./mikrotik');
const { initializePayment, verifySignature, getBankList, resolveAccountNumber, createSubaccount } = require('./paystack');

const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN);
const app = express();
app.use(express.json());

db.initDB();

// Your Telegram ID — only this account can access the super admin panel
const SUPER_ADMIN_ID = process.env.SUPER_ADMIN_TELEGRAM_ID;

const state = {}; // conversation state per user

// ═══════════════════════════════════════════════════════════════════════════
// CUSTOMER FLOW — buying a voucher for a specific business
// Accessed via: https://t.me/YourBot?start=BIZ_12345
// ═══════════════════════════════════════════════════════════════════════════

bot.start((ctx) => {
  const payload = ctx.startPayload; // business ID if customer came via business link
  const userId  = ctx.from.id;

  if (String(userId) === String(SUPER_ADMIN_ID)) {
    return showAdminMenu(ctx);
  }

  if (payload && payload.startsWith('BIZ_')) {
    return showCustomerMenu(ctx, payload);
  }

  // No business link — show owner registration option
  ctx.replyWithMarkdown(
    `📡 *Welcome to WiFiPay!*\n\nThe easiest way to run an automated hotspot voucher business.\n\n` +
    `If a customer sent you here, ask them for the correct WiFi link to your hotspot.\n\n` +
    `Want to start your OWN hotspot business?`,
    Markup.inlineKeyboard([
      Markup.button.callback('🚀 Register My Business', 'REGISTER_BIZ'),
    ])
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// BUSINESS OWNER REGISTRATION
// ═══════════════════════════════════════════════════════════════════════════

bot.action('REGISTER_BIZ', (ctx) => {
  ctx.answerCbQuery();
  const existing = db.getBusinessByOwner(ctx.from.id);
  if (existing) {
    return ctx.reply(`You already have a business registered: ${existing.businessName}\n\nUse the menu below.`, ownerKeyboard());
  }
  state[ctx.from.id] = { step: 'REGISTER_NAME' };
  ctx.reply('🏢 What is your business name? (e.g. "Mama Ngozi\'s WiFi")', Markup.forceReply().selective());
});

function ownerKeyboard() {
  return Markup.keyboard([
    ['📊 My Dashboard', '⚙️ My Plans'],
    ['🔗 My Bot Link', '❓ Help'],
    ['🔧 Setup Mikrotik'],
  ]).resize();
}

bot.hears('📊 My Dashboard', (ctx) => showOwnerDashboard(ctx));
bot.hears('⚙️ My Plans', (ctx) => showOwnerPlans(ctx));
bot.hears('🔗 My Bot Link', (ctx) => showOwnerLink(ctx));
bot.hears('❓ Help', (ctx) => showHelp(ctx));

bot.hears('🔧 Setup Mikrotik', (ctx) => {
  const biz = db.getBusinessByOwner(ctx.from.id);
  if (!biz) return ctx.reply('You have no business registered yet. Tap /start to register.');

  state[ctx.from.id] = { step: 'MIKROTIK_HOST', businessId: biz.id };
  ctx.reply('🌐 Enter your Mikrotik router IP address (host):', Markup.forceReply().selective());
});

function showOwnerDashboard(ctx) {
  const biz = db.getBusinessByOwner(ctx.from.id);
  if (!biz) return ctx.reply('You have no business registered yet. Tap /start to register.');

  const today = db.getTodayStats(biz.id);
  const recent = db.getBusinessTransactions(biz.id, 5);
  const isActive = db.isBusinessActive(biz.id);
  const daysLeft = db.getDaysRemaining(biz.id);

  let statusLine;
  if (!isActive) {
    statusLine = `🔴 *SUBSCRIPTION EXPIRED*\nYour customers cannot buy vouchers until you renew.\n\n`;
  } else if (daysLeft <= 3) {
    statusLine = `🟡 *Subscription expires in ${daysLeft} day(s)* — renew soon!\n\n`;
  } else {
    statusLine = `🟢 Subscription active — ${daysLeft} days remaining\n\n`;
  }

  let msg = `📊 *${biz.businessName}*\n\n${statusLine}` +
    `💰 *Today's Earnings:* ₦${today.earnings.toLocaleString()}\n` +
    `👥 *Customers Today:* ${today.customers}\n\n` +
    `📈 *All-Time:*\n` +
    `Total Earnings: ₦${(biz.totalEarnings || 0).toLocaleString()}\n` +
    `Total Customers: ${biz.totalCustomers || 0}\n\n`;

  if (recent.length) {
    msg += `*Recent Activity:*\n`;
    recent.forEach(tx => {
      msg += `🎫 ${tx.planLabel} — ₦${tx.amount} (${tx.completedAt.slice(11, 16)})\n`;
    });
  } else {
    msg += `_No sales yet. Share your bot link to get your first customer!_`;
  }

  const buttons = [];
  if (!isActive || daysLeft <= 3) {
    buttons.push([Markup.button.callback(`💳 Renew Subscription — ₦${biz.monthlyFee.toLocaleString()}`, 'RENEW_SUB')]);
  }

  ctx.replyWithMarkdown(msg, buttons.length ? Markup.inlineKeyboard(buttons) : ownerKeyboard());
  if (buttons.length) ctx.reply('Use the menu below to navigate:', ownerKeyboard());
}

bot.action('RENEW_SUB', async (ctx) => {
  ctx.answerCbQuery();
  const biz = db.getBusinessByOwner(ctx.from.id);
  if (!biz) return ctx.reply('No business found.');

  try {
    const reference = `RENEW_${biz.id}_${Date.now()}`;
    const payment = await initializePayment({
      email: `${ctx.from.id}@wifipay.ng`,
      amount: biz.monthlyFee,
      reference,
      metadata: { type: 'renewal', businessId: biz.id, telegram_id: String(ctx.from.id) },
    });

    ctx.replyWithMarkdown(
      `💳 *Renew Subscription*\n\n${biz.businessName}\nAmount: ₦${biz.monthlyFee.toLocaleString()}\n\nTap below to pay 👇`,
      Markup.inlineKeyboard([Markup.button.url('💳 Pay Now', payment.authorization_url)])
    );
  } catch (err) {
    console.error(err);
    ctx.reply('❌ Could not start payment. Please try again.');
  }
});

function showOwnerPlans(ctx) {
  const biz = db.getBusinessByOwner(ctx.from.id);
  if (!biz) return ctx.reply('You have no business registered yet. Tap /start to register.');

  let msg = `⚙️ *Your Current Plans*\n\n`;
  biz.plans.forEach(p => {
    msg += `• ${p.label} — ₦${p.price} (${p.duration})\n`;
  });

  ctx.replyWithMarkdown(msg, Markup.inlineKeyboard([
    Markup.button.callback('➕ Add New Plan', 'ADD_PLAN'),
  ]));
}

bot.action('SETUP_ADD_MORE', (ctx) => {
  ctx.answerCbQuery();
  state[ctx.from.id] = { ...state[ctx.from.id], step: 'SETUP_PLAN_LABEL' };
  ctx.reply('📦 Enter the next plan name:', Markup.forceReply().selective());
});

bot.action('SETUP_DONE', async (ctx) => {
  ctx.answerCbQuery();
  const userId  = ctx.from.id;
  const current = state[userId];
  if (!current || !current.plans?.length) return ctx.reply('No plans added. Add at least one plan.');

  const biz = db.getBusinessById(current.businessId);

  // Save all plans to the business
  db.updateBusiness(biz.id, { plans: current.plans });
  delete state[userId];

  const botUsername = process.env.BOT_USERNAME || 'YourBotUsername';
  const link = `https://t.me/${botUsername}?start=${biz.id}`;

  ctx.replyWithMarkdown(
    `🎉 *Setup Complete!*\n\n📡 ${biz.businessName}\n\n` +
    `*Your Plans:*\n` +
    current.plans.map(p => `• ${p.label} — ${p.data} — ₦${p.price}`).join('\n') +
    `\n\n🎁 *7-day FREE trial activated!*\nAfter that, ₦${biz.monthlyFee.toLocaleString()}/month.\n\n` +
    `🔗 *Your customer link:*\n\`${link}\`\n\nShare this with customers to start selling!`,
    ownerKeyboard()
  );
});



function showOwnerLink(ctx) {
  const biz = db.getBusinessByOwner(ctx.from.id);
  if (!biz) return ctx.reply('You have no business registered yet. Tap /start to register.');

  const botUsername = process.env.BOT_USERNAME || 'YourBotUsername';
  const link = `https://t.me/${botUsername}?start=${biz.id}`;

  ctx.replyWithMarkdown(
    `🔗 *Your WiFiPay Link*\n\n\`${link}\`\n\n` +
    `Share this with your customers! Print it as a poster, put it on your hotspot login page, or share via WhatsApp.\n\n` +
    `_Tap the link above to copy it._`
  );
}

function showHelp(ctx) {
  ctx.replyWithMarkdown(
    `❓ *Help Menu*\n\n` +
    `📊 *My Dashboard* — See your earnings and customers\n` +
    `⚙️ *My Plans* — Manage your voucher pricing\n` +
    `🔗 *My Bot Link* — Get your shareable link for customers\n\n` +
    `*How customers buy:*\n` +
    `1. They tap your link\n` +
    `2. Select a plan\n` +
    `3. Pay via card/transfer\n` +
    `4. Get voucher instantly\n\n` +
    `_Need more help? Contact @YourSupportHandle_`
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// CUSTOMER MENU — shown when they open a business's link
// ═══════════════════════════════════════════════════════════════════════════

function showCustomerMenu(ctx, businessId) {
  const biz = db.getBusinessById(businessId);
  if (!biz) return ctx.reply('❌ This WiFi business link is invalid.');

  if (!db.isBusinessActive(businessId)) {
    return ctx.replyWithMarkdown(
      `⚠️ *${biz.businessName}*\n\nThis WiFi service is temporarily unavailable. Please contact the provider directly.`
    );
  }

  state[ctx.from.id] = { step: 'BROWSING', businessId };

  const buttons = biz.plans.map(p =>
    [Markup.button.callback(`${p.label} — ${p.data || p.duration} — ₦${p.price}`, `BUY:${biz.id}:${p.id}`)]
  );
  buttons.push([Markup.button.callback('🔍 Check My Balance', `BALANCE:${biz.id}`)]);
  buttons.push([Markup.button.callback('❓ Help', `CHELP:${biz.id}`)]);

  ctx.replyWithMarkdown(
    `📡 *${biz.businessName}*\n\nSelect a plan to get connected:`,
    Markup.inlineKeyboard(buttons)
  );
}

bot.action(/^BUY:(.+):(.+)$/, async (ctx) => {
  ctx.answerCbQuery();
  const businessId = ctx.match[1];
  const planId      = ctx.match[2];

  if (!db.isBusinessActive(businessId)) {
    return ctx.reply('⚠️ This WiFi service is temporarily unavailable.');
  }

  const biz  = db.getBusinessById(businessId);
  const plan = biz?.plans.find(p => p.id === planId);
  if (!biz || !plan) return ctx.reply('❌ Plan not found.');

  if (!biz.subaccountCode) {
    return ctx.reply('⚠️ This WiFi provider hasn\'t finished setting up payments yet. Please try again later.');
  }

  state[ctx.from.id] = { step: 'AWAITING_PHONE', businessId, planId };

  ctx.replyWithMarkdown(
    `✅ *${plan.label}* selected — ₦${plan.price}\n\n📱 Enter your phone number (for voucher delivery/balance check):`,
    Markup.forceReply().selective()
  );
});

bot.action(/^BALANCE:(.+)$/, (ctx) => {
  ctx.answerCbQuery();
  const businessId = ctx.match[1];
  state[ctx.from.id] = { step: 'BALANCE_CHECK', businessId };
  ctx.reply('🔑 Enter your voucher code to check balance:', Markup.forceReply().selective());
});

bot.action(/^CHELP:(.+)$/, (ctx) => {
  ctx.answerCbQuery();
  const businessId = ctx.match[1];
  const biz = db.getBusinessById(businessId);
  ctx.replyWithMarkdown(
    `❓ *Help — ${biz?.businessName || 'WiFiPay'}*\n\n` +
    `📡 *How to buy WiFi:*\n` +
    `1. Select a plan above\n` +
    `2. Enter your phone number\n` +
    `3. Pay via the link sent to you\n` +
    `4. Receive your voucher code instantly\n` +
    `5. Enter the code on the WiFi login page\n\n` +
    `💳 *Paid but no voucher?* Contact the WiFi provider or message @YourSupportHandle\n\n` +
    `🔑 *Lost your code?* Tap below to resend it`,
    Markup.inlineKeyboard([
      Markup.button.callback('🔑 Resend My Voucher', `RESEND:${businessId}`),
    ])
  );
});

// ── Voucher resend flow ───────────────────────────────────────────────────────
bot.action(/^RESEND:(.+)$/, (ctx) => {
  ctx.answerCbQuery();
  state[ctx.from.id] = { step: 'RESEND_PHONE', businessId: ctx.match[1] };
  ctx.reply('📱 Enter the phone number you used when buying:', Markup.forceReply().selective());
});

// ═══════════════════════════════════════════════════════════════════════════
// TEXT HANDLER — conversation flow
// ═══════════════════════════════════════════════════════════════════════════

bot.on('text', async (ctx) => {
  const userId  = ctx.from.id;
  const text    = ctx.message.text.trim();
  const current = state[userId];

  if (!current || text.startsWith('/')) return;

  // ── Owner registration: business name ──────────────────────────────────────
  // — Mikrotik setup: host —
  if (current.step === 'MIKROTIK_HOST') {
    state[userId] = { ...current, step: 'MIKROTIK_USER', mikrotikHost: text };
    return ctx.reply('👤 Enter the Mikrotik router username:', Markup.forceReply().selective());
  }

  // — Mikrotik setup: username —
  if (current.step === 'MIKROTIK_USER') {
    state[userId] = { ...current, step: 'MIKROTIK_PASS', mikrotikUser: text };
    return ctx.reply('🔑 Enter the Mikrotik router password:', Markup.forceReply().selective());
  }

  // — Mikrotik setup: password + save —
  if (current.step === 'MIKROTIK_PASS') {
    db.updateBusiness(current.businessId, {
      mikrotikHost: current.mikrotikHost,
      mikrotikUser: current.mikrotikUser,
      mikrotikPass: text,
      mikrotikEnabled: true,
    });
    delete state[userId];
    return ctx.reply('✅ Mikrotik connected! Vouchers will now be created automatically on your router.');
  }
if (current.step === 'REGISTER_NAME') {
    const biz = db.createBusiness({ ownerTelegramId: userId, businessName: text });
    state[userId] = { step: 'BANK_NAME', businessId: biz.id };
    return ctx.replyWithMarkdown(
      `🎉 *Business Registered!*\n\n📡 ${biz.businessName}\n\n` +
      `💳 *Last step — where should customer payments go?*\n\nEnter your bank name (e.g. "GTBank", "Opay", "Kuda"):`,
      Markup.forceReply().selective()
    );
  }

  // ── Bank setup flow (so voucher payments go straight to owner's account) ─────
  if (current.step === 'BANK_NAME') {
    const banks = await getBankList();
    const match = banks.find(b => b.name.toLowerCase().includes(text.toLowerCase()));
    if (!match) {
      return ctx.reply('❌ Bank not found. Please check the spelling and try again (e.g. "Guaranty Trust Bank", "Opay", "Kuda Bank").');
    }
    state[userId] = { ...current, step: 'BANK_ACCOUNT', bankCode: match.code, bankName: match.name };
    return ctx.reply(`✅ ${match.name} selected.\n\n🔢 Enter your 10-digit account number:`, Markup.forceReply().selective());
  }

  if (current.step === 'BANK_ACCOUNT') {
    if (!/^\d{10}$/.test(text)) return ctx.reply('❌ Invalid account number. Enter exactly 10 digits.');

    try {
      const resolved = await resolveAccountNumber(text, current.bankCode);

      ctx.replyWithMarkdown(`🔍 Verifying...\n\n*Account Name:* ${resolved.account_name}\n\nCreating your payout account...`);

      const biz = db.getBusinessById(current.businessId);
      const subaccount = await createSubaccount({
        businessName: biz.businessName,
        bankCode: current.bankCode,
        accountNumber: text,
        percentageCharge: 0, // owner keeps 100% of voucher sales
      });

      db.updateBusiness(biz.id, {
        bankCode: current.bankCode,
        bankName: current.bankName,
        accountNumber: text,
        accountName: resolved.account_name,
        subaccountCode: subaccount.subaccount_code,
        plans: [], // clear default plans — owner will set their own
      });

      state[userId] = { step: 'SETUP_PLAN_LABEL', businessId: biz.id, plans: [] };

      ctx.replyWithMarkdown(
        `✅ *Bank Account Linked!*\n\n${current.bankName} — ${resolved.account_name}\n\n` +
        `💰 100% of every voucher sale goes straight to this account.\n\n` +
        `---\n\n` +
        `📦 *Now let's set up your plans.*\n\nWhat is the name of your first plan?\n_(e.g. "1 Hour", "500MB", "Daily 1GB", "Weekly")_`,
        Markup.forceReply().selective()
      );
    } catch (err) {
      console.error(err);
      delete state[userId];
      ctx.reply('❌ Could not verify that account. Please contact support to set up your payout account manually.');
    }
    return;
  }

  // ── Plan setup during registration ────────────────────────────────────────────
  if (current.step === 'SETUP_PLAN_LABEL') {
    state[userId] = { ...current, step: 'SETUP_PLAN_DATA', planLabel: text };
    return ctx.reply(
      `📦 Plan name: "${text}"\n\n` +
      `📊 How much data or time does this plan give?\n_(e.g. "1GB", "500MB", "1 Hour", "3 Hours", "Unlimited Daily")_`,
      Markup.forceReply().selective()
    );
  }

  if (current.step === 'SETUP_PLAN_DATA') {
    state[userId] = { ...current, step: 'SETUP_PLAN_PRICE', planData: text };
    return ctx.reply(
      `📊 Data/Time: "${text}"\n\n` +
      `💰 How much will you charge? (₦)\n_(Numbers only, e.g. 500)_`,
      Markup.forceReply().selective()
    );
  }

  if (current.step === 'SETUP_PLAN_PRICE') {
    const price = parseInt(text);
    if (isNaN(price) || price <= 0) return ctx.reply('❌ Enter a valid price e.g. 500');

    const newPlan = {
      id:       'plan_' + Date.now(),
      label:    current.planLabel,
      data:     current.planData,
      price,
      duration: current.planData,
    };
    const plans = [...(current.plans || []), newPlan];
    state[userId] = { ...current, step: 'SETUP_PLAN_MORE', plans };

    const summary = `✅ *Plan added:*\n📦 ${newPlan.label} — ${newPlan.data} — ₦${newPlan.price}\n\n*Plans so far:*\n` +
      plans.map(p => `• ${p.label} — ${p.data} — ₦${p.price}`).join('\n');

    return ctx.replyWithMarkdown(summary, Markup.inlineKeyboard([
      Markup.button.callback('➕ Add Another Plan', 'SETUP_ADD_MORE'),
      Markup.button.callback('✅ Done, Finish Setup', 'SETUP_DONE'),
    ]));
  }

  // ── Add new plan flow (from ⚙️ My Plans menu) ─────────────────────────────────
  if (current.step === 'PLAN_LABEL') {
    state[userId] = { ...current, step: 'PLAN_DATA', planLabel: text };
    return ctx.reply('📊 How much data or time? (e.g. "1GB", "3 Hours"):', Markup.forceReply().selective());
  }
  if (current.step === 'PLAN_DATA') {
    state[userId] = { ...current, step: 'PLAN_PRICE', planData: text };
    return ctx.reply('💰 Enter the price (numbers only, e.g. 300):');
  }
  if (current.step === 'PLAN_PRICE') {
    const price = parseInt(text);
    if (isNaN(price) || price <= 0) return ctx.reply('Please enter a valid number.');
    const biz = db.getBusinessByOwner(userId);
    db.addPlan(biz.id, { label: current.planLabel, data: current.planData, price, duration: current.planData });
    delete state[userId];
    return ctx.replyWithMarkdown(`✅ Plan added: *${current.planLabel}* — ${current.planData} — ₦${price}`, ownerKeyboard());
  }

  // ── Customer: enter phone number to buy ─────────────────────────────────────
  if (current.step === 'AWAITING_PHONE') {
    if (!/^(0|\+234)[789]\d{9}$/.test(text)) {
      return ctx.reply('❌ Invalid phone number. Enter a valid Nigerian number e.g. 08012345678');
    }
    const phone = text.startsWith('+234') ? '0' + text.slice(4) : text;
    const biz  = db.getBusinessById(current.businessId);
    const plan = biz.plans.find(p => p.id === current.planId);

    try {
      const reference = `WP_${userId}_${Date.now()}`;
      const payment = await initializePayment({
        email: `${userId}@wifipay.ng`,
        amount: plan.price,
        reference,
        metadata: { businessId: biz.id, planId: plan.id, telegram_id: String(userId), phone },
        subaccount: biz.subaccountCode || null, // routes payment straight to owner's bank
      });

      db.createTransaction({
        businessId: biz.id,
        customerTelegramId: userId,
        customerPhone: phone,
        planId: plan.id,
        planLabel: plan.label,
        amount: plan.price,
        reference,
      });

      delete state[userId];

      ctx.replyWithMarkdown(
        `💳 *Complete Payment*\n\n📡 ${biz.businessName}\n📦 ${plan.label} — ₦${plan.price}\n\nTap below to pay 👇`,
        Markup.inlineKeyboard([Markup.button.url('💳 Pay Now', payment.authorization_url)])
      );
    } catch (err) {
      console.error(err);
      ctx.reply('❌ Could not start payment. Please try again.');
    }
  }

  // ── Customer: voucher resend by phone number ──────────────────────────────────
  if (current.step === 'RESEND_PHONE') {
    const phone = text.startsWith('+234') ? '0' + text.slice(4) : text;
    const txs   = db.getBusinessTransactions(current.businessId, 100);
    const match = txs.find(t => t.customerPhone === phone && t.voucherCode);

    delete state[userId];

    if (!match) {
      return ctx.replyWithMarkdown(
        `❌ No voucher found for *${phone}*.\n\nPlease check the number or contact support.`
      );
    }

    return ctx.replyWithMarkdown(
      `🔑 *Your Last Voucher*\n\n` +
      `Code: \`${match.voucherCode}\`\n` +
      `Plan: ${match.planLabel}\n` +
      `Purchased: ${match.completedAt.slice(0, 16).replace('T', ' ')}\n\n` +
      `_Enter this code on the WiFi login page._`
    );
  }


  if (current.step === 'BALANCE_CHECK') {
    // In manual mode we can't query live router data — show last purchase info instead
    const biz = db.getBusinessById(current.businessId);
    const txs = db.getBusinessTransactions(biz.id, 50);
    const match = txs.find(t => t.voucherCode === text.toUpperCase());

    delete state[userId];

    if (!match) {
      return ctx.reply('❌ Voucher code not found. Please check and try again, or contact support.');
    }

    ctx.replyWithMarkdown(
      `🔑 *Voucher: ${match.voucherCode}*\n\n📦 Plan: ${match.planLabel}\n💰 Amount: ₦${match.amount}\n📅 Purchased: ${match.completedAt.slice(0, 16).replace('T', ' ')}\n\n_For live time/data remaining, check directly on your WiFi connection screen._`
    );
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// SUPER ADMIN PANEL — only accessible to SUPER_ADMIN_ID
// ═══════════════════════════════════════════════════════════════════════════

bot.command('admin', (ctx) => {
  if (String(ctx.from.id) !== String(SUPER_ADMIN_ID)) return;
  showAdminMenu(ctx);
});

function showAdminMenu(ctx) {
  const stats = db.getPlatformStats();
  let msg = `👑 *WiFiPay Super Admin*\n\n` +
    `🏢 Total Businesses: ${stats.totalBusinesses}\n` +
    `✅ Active: ${stats.activeBusinesses}\n` +
    `💰 Platform Revenue: ₦${stats.totalRevenue.toLocaleString()}\n` +
    `📊 Total Transactions: ${stats.totalTransactions}\n\n`;

  if (stats.businesses.length) {
    msg += `*Top Businesses:*\n`;
    stats.businesses
      .sort((a, b) => (b.totalEarnings || 0) - (a.totalEarnings || 0))
      .slice(0, 10)
      .forEach(b => {
        msg += `📡 ${b.businessName} — ₦${(b.totalEarnings || 0).toLocaleString()} (${b.totalCustomers || 0} customers)\n`;
      });
  }

  ctx.replyWithMarkdown(msg);
}

// ═══════════════════════════════════════════════════════════════════════════
// PAYSTACK WEBHOOK
// ═══════════════════════════════════════════════════════════════════════════

app.post('/webhook/paystack', (req, res) => {
  res.sendStatus(200); // respond immediately to avoid timeout

  try {
    const event = req.body;
    if (!event || event.event !== 'charge.success') return;

    const { reference, metadata } = event.data || {};
    if (!reference || !metadata) return;

    // ── Subscription renewal payment ──────────────────────────────────────────
    if (metadata.type === 'renewal') {
      const biz = db.renewSubscription(metadata.businessId, 30);
      if (biz) {
        bot.telegram.sendMessage(metadata.telegram_id,
          `🎉 *Subscription Renewed!*\n\n${biz.businessName} is now active for 30 more days.\nExpires: ${new Date(biz.subscriptionExpiresAt).toLocaleDateString()}`,
          { parse_mode: 'Markdown' }
        );
      }
      return;
    }

    const tx = db.getTransactionByRef(reference);
    if (!tx || tx.status === 'completed') return;

    const biz  = db.getBusinessById(metadata.businessId);
    const plan = biz?.plans.find(p => p.id === metadata.planId);
    if (!biz || !plan) return;

    bot.telegram.sendMessage(metadata.telegram_id, '✅ Payment received! Generating your voucher...');

    generateVoucher(biz, plan).then(result => {
      if (result.success) {
        db.completeTransaction(reference, result.code);

        bot.telegram.sendMessage(metadata.telegram_id,
          `🎉 *Voucher Ready!*\n\n` +
          `🔑 Code: \`${result.code}\`\n` +
          `📦 Plan: ${plan.label}\n` +
          `⏱ Duration: ${plan.duration}\n` +
          `💰 Amount Paid: ₦${plan.price.toLocaleString()}\n` +
          `📅 Date: ${new Date().toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' })}\n` +
          `📡 Provider: ${biz.businessName}\n\n` +
          `_Enter this code on the WiFi login page._\n` +
          `_Keep this message as your receipt._`,
          { parse_mode: 'Markdown' }
        );

        // Notify business owner of the sale
        bot.telegram.sendMessage(biz.ownerTelegramId,
          `💰 *New Sale!*\n\n${plan.label} — ₦${plan.price}\n\n` +
          (result.mode === 'manual'
            ? `⚠️ *Manual mode* — add this to your router:\nUsername: \`${result.code}\`\nPassword: \`${result.code}\`\nProfile: ${plan.label}`
            : `✅ Auto-generated on your router.`),
          { parse_mode: 'Markdown' }
        );
      } else {
        bot.telegram.sendMessage(metadata.telegram_id, '⚠️ Payment received but voucher generation failed. We will resolve this shortly.');
      }
    });
  } catch (err) {
    console.error('Webhook error:', err);
  }
});

app.get('/', (_, res) => res.send('WiFiPay running ⚡'));

// ─── Daily earnings report — sent to all owners at 8am ────────────────────────
cron.schedule('0 8 * * *', () => {
  const businesses = db.getAllBusinesses();
  businesses.forEach(biz => {
    if (!db.isBusinessActive(biz.id)) return; // skip expired accounts
    const stats = db.getTodayStats(biz.id);

    // Only send if they made at least one sale yesterday
    // (getTodayStats still returns yesterday's if called before midnight — using yesterday's date)
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const yesterdayTx = db.getBusinessTransactions(biz.id, 50)
      .filter(t => t.completedAt && t.completedAt.slice(0, 10) === yesterday);

    const yesterdayEarnings  = yesterdayTx.reduce((sum, t) => sum + t.amount, 0);
    const yesterdayCustomers = yesterdayTx.length;

    const daysLeft = db.getDaysRemaining(biz.id);
    const expiryWarning = daysLeft <= 3 ? `\n\n⚠️ Subscription expires in ${daysLeft} day(s) — renew soon!` : '';

    let msg;
    if (yesterdayCustomers > 0) {
      msg = `☀️ *Good morning!*\n\n*${biz.businessName}*\n\n` +
        `Yesterday you made:\n` +
        `💰 ₦${yesterdayEarnings.toLocaleString()} from ${yesterdayCustomers} customer${yesterdayCustomers === 1 ? '' : 's'}` +
        `${expiryWarning}`;
    } else {
      msg = `☀️ *Good morning!*\n\n*${biz.businessName}*\n\nNo sales yesterday — share your WiFiPay link to get more customers!` +
        `${expiryWarning}`;
    }

    bot.telegram.sendMessage(biz.ownerTelegramId, msg, { parse_mode: 'Markdown' }).catch(() => {});
  });
});


cron.schedule('0 0 * * *', () => {
  // Send staged reminders (3 days before, 1 day before, day-of)
  const reminders = db.getBusinessesNeedingReminder();
  reminders.forEach(({ business: biz, daysLeft }) => {
    let message;
    if (daysLeft === 3) {
      message = `🟡 *Reminder: Subscription expiring soon*\n\n${biz.businessName}'s WiFiPay subscription expires in *3 days*.\n\nRenew now to avoid interruption — tap 📊 My Dashboard.`;
    } else if (daysLeft === 1) {
      message = `🟠 *Subscription expires tomorrow!*\n\n${biz.businessName}'s WiFiPay subscription expires *tomorrow*.\n\nRenew today to keep selling vouchers without interruption — tap 📊 My Dashboard.`;
    } else {
      message = `🔴 *Subscription Expired Today*\n\n${biz.businessName}'s WiFiPay subscription has expired.\nYour customers can no longer buy vouchers until you renew.\n\nTap 📊 My Dashboard to renew.`;
    }

    bot.telegram.sendMessage(biz.ownerTelegramId, message, { parse_mode: 'Markdown' }).catch(() => {});
    db.markReminderSent(biz.id, daysLeft);
  });

  // Update statuses for anything past expiry (covers edge cases)
  db.checkAndUpdateExpiredBusinesses();
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server on port ${PORT}`);
  bot.launch();
  console.log('🤖 WiFiPay bot launched!');
});

process.once('SIGINT',  () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
