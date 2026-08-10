require('dotenv').config();
const mongoose = require('mongoose');
const { BillingPlan } = require('./src/models/TenancyBilling');

// INR to USD conversion rate (roughly 1 USD = 83 INR)
const CONVERSION_RATE = 1 / 83;
const ROUNDING = 10; // Round to nearest 10 cents

const convertToUSD = (inrPrice) => {
  const usd = inrPrice * CONVERSION_RATE;
  return Math.round(usd / ROUNDING) * ROUNDING;
};

const plans = [
  { name: 'free', inr: { monthly: 0, yearly: 0 } },
  { name: 'basic', inr: { monthly: 2999, yearly: 29990 } },
  { name: 'pro', inr: { monthly: 4999, yearly: 49990 } },
  { name: 'enterprise', inr: { monthly: 9999, yearly: 99990 } },
  { name: 'starter', inr: { monthly: 2499, yearly: 24990 } },
  { name: 'professional', inr: { monthly: 7999, yearly: 79990 } },
  { name: 'growth', inr: { monthly: 5999, yearly: 59990 } },
];

mongoose.connect(process.env.MONGODB_URI).then(async () => {
  for (const plan of plans) {
    const usd = { monthly: convertToUSD(plan.inr.monthly), yearly: convertToUSD(plan.inr.yearly) };

    const result = await BillingPlan.updateOne(
      { name: plan.name },
      {
        $set: {
          prices: {
            INR: plan.inr,
            USD: usd
          },
          defaultCurrency: 'INR'
        }
      }
    );

    if (result.matchedCount > 0) {
      console.log(`✓ ${plan.name.padEnd(15)} | INR: ₹${plan.inr.monthly.toLocaleString()} | USD: $${usd.monthly}`);
    }
  }

  console.log('\n✅ Migration complete');
  mongoose.disconnect();
}).catch(e => { console.error(e.message); process.exit(1); });
