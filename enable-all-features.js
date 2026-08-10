require('dotenv').config();
const mongoose = require('mongoose');
const Tenancy = require('./src/models/Tenancy');

const ALL_FEATURES = {
  // Limits (keep existing values)
  max_orders:    999999,
  max_branches:  999,
  max_staff:     999,
  max_customers: 999999,
  // Boolean feature flags — all ON
  orders:              true,
  customers:           true,
  inventory:           true,
  services:            true,
  branches:            true,
  branch_admins:       true,
  campaigns:           true,
  banners:             true,
  coupons:             true,
  discounts:           true,
  referral_program:    true,
  loyalty_points:      true,
  wallet:              true,
  logistics:           true,
  tickets:             true,
  platform_support:    true,
  reviews:             true,
  refunds:             true,
  payments:            true,
  advanced_analytics:  true,
  basic_analytics:     true,
  custom_branding:     true,
  settings:            true,
  api_access:          true,
  white_label:         true,
};

mongoose.connect(process.env.MONGODB_URI).then(async () => {
  const slugs = ['purepress', 'linenlab', 'washcraft'];

  const result = await Tenancy.updateMany(
    { slug: { $in: slugs } },
    { $set: { 'subscription.features': ALL_FEATURES } }
  );
  console.log(`Updated ${result.modifiedCount} tenancies with all features enabled`);

  const docs = await Tenancy.find({ slug: { $in: slugs } })
    .select('slug subscription.features subscription.plan');
  docs.forEach(d => {
    const featureCount = Object.values(d.subscription?.features || {}).filter(v => v === true).length;
    console.log(`  ${d.slug} | plan: ${d.subscription?.plan} | features enabled: ${featureCount}`);
  });

  mongoose.disconnect();
}).catch(e => { console.error(e.message); process.exit(1); });
