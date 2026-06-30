const axios = require('axios');

/**
 * Generate a random voucher code
 * Format: XXXX-XXXX (easy to read and type on a login page)
 */
function generateVoucherCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusing chars like O/0, I/1
  let code = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) code += '-';
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

/**
 * MANUAL MODE (works today, no router needed)
 * Generates a code. Business owner manually adds this to their MikroTik
 * hotspot user list when they see the sale notification.
 */
async function createVoucherManual({ planLabel, duration }) {
  const code = generateVoucherCode();
  return {
    success: true,
    mode: 'manual',
    code,
    duration,
    instructions: `Add this user to MikroTik Hotspot:\nUsername: ${code}\nPassword: ${code}\nProfile: ${planLabel}`,
  };
}

/**
 * AUTO MODE (for later, once business owner has a MikroTik router connected)
 * Connects directly to their router via RouterOS API and creates the
 * hotspot user automatically — zero manual work for the owner.
 *
 * Requires: business.mikrotikHost, mikrotikUser, mikrotikPass to be set.
 */
async function createVoucherAuto({ host, user, pass, planLabel, duration, durationSeconds }) {
  try {
    const code = generateVoucherCode();

    // MikroTik RouterOS REST API (available on RouterOS v7+)
    const url = `https://${host}/rest/ip/hotspot/user`;

    await axios.post(url, {
      name:     code,
      password: code,
      profile:  planLabel,
      'limit-uptime': duration, // e.g. "1h", "3h", "1d", "7d"
    }, {
      auth: { username: user, password: pass },
      timeout: 15000,
      httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false }),
    });

    return { success: true, mode: 'auto', code, duration };
  } catch (err) {
    return { success: false, error: err.message || 'Could not connect to router' };
  }
}

/**
 * Main entry point — picks manual or auto mode based on business settings
 */
async function generateVoucher(business, plan) {
  if (business.mikrotikEnabled && business.mikrotikHost) {
    const result = await createVoucherAuto({
      host: business.mikrotikHost,
      user: business.mikrotikUser,
      pass: business.mikrotikPass,
      planLabel: plan.label,
      duration: plan.duration,
    });
    if (result.success) return result;
    // Fall back to manual if auto fails
  }
  return createVoucherManual({ planLabel: plan.label, duration: plan.duration });
}

module.exports = { generateVoucher, generateVoucherCode, createVoucherManual, createVoucherAuto };
