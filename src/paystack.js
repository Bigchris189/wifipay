const axios  = require('axios');
const crypto = require('crypto');

const SECRET = process.env.PAYSTACK_SECRET_KEY;
const BASE   = 'https://api.paystack.co';

const client = axios.create({
  baseURL: BASE,
  headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
});

async function initializePayment({ email, amount, reference, metadata, subaccount }) {
  const payload = {
    email,
    amount: amount * 100, // kobo
    reference,
    metadata,
    callback_url: `${process.env.SERVER_URL}/payment/callback`,
  };

  // If business owner has a subaccount, route 100% of voucher payment to them.
  // Platform makes its money from the separate monthly subscription fee, not a cut.
  if (subaccount) {
    payload.subaccount = subaccount;
    payload.transaction_charge = 0; // 0 = platform takes nothing from this payment
    payload.bearer = 'subaccount';   // subaccount bears the Paystack transaction fee
  }

  const res = await client.post('/transaction/initialize', payload);
  return res.data.data; // { authorization_url, access_code, reference }
}

async function verifyTransaction(reference) {
  const res = await client.get(`/transaction/verify/${reference}`);
  return res.data.data;
}

function verifySignature(rawBody, signature) {
  if (!signature || !rawBody) return false;
  const hash = crypto.createHmac('sha512', SECRET).update(rawBody).digest('hex');
  return hash === signature;
}

/**
 * Fetch list of Nigerian banks with their Paystack codes.
 * Used to let business owners pick their bank from a list.
 */
async function getBankList() {
  const res = await client.get('/bank?country=nigeria&currency=NGN');
  return res.data.data; // [{ name, code, ... }]
}

/**
 * Verify a bank account number belongs to the expected owner before
 * creating a subaccount — prevents typos sending money to the wrong person.
 */
async function resolveAccountNumber(accountNumber, bankCode) {
  const res = await client.get(`/bank/resolve?account_number=${accountNumber}&bank_code=${bankCode}`);
  return res.data.data; // { account_number, account_name, bank_id }
}

/**
 * Create a Paystack Subaccount for a business owner.
 * percentageCharge: 0 means 100% of every voucher sale goes straight to them.
 */
async function createSubaccount({ businessName, bankCode, accountNumber, percentageCharge = 0 }) {
  const res = await client.post('/subaccount', {
    business_name: businessName,
    settlement_bank: bankCode,
    account_number: accountNumber,
    percentage_charge: percentageCharge,
  });
  return res.data.data; // { subaccount_code, account_name, ... }
}

module.exports = {
  initializePayment, verifyTransaction, verifySignature,
  getBankList, resolveAccountNumber, createSubaccount,
};
