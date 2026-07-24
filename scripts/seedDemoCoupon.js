/**
 * Seed a demo coupon (FRESH40) for every tenancy that has a marketplace-visible
 * branch, so the customer-app coupon flow can be demoed end-to-end.
 *
 * 40% off, capped at ₹100, no minimum, generous per-user limit for testing.
 *
 * Run: node scripts/seedDemoCoupon.js
 */

const mongoose = require('mongoose');
const Branch = require('../src/models/Branch');
const Coupon = require('../src/models/Coupon');
require('dotenv').config();

const CODE = 'FRESH40';

async function run() {
  try {
    console.log('🔄 Connecting to database...');
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('✅ Connected');

    const tenancies = await Branch.distinct('tenancy', { marketplaceVisible: true, isActive: true });
    console.log(`Found ${tenancies.length} tenancy(ies) with marketplace branches`);

    const now = new Date();
    const end = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

    for (const tenancy of tenancies) {
      if (!tenancy) continue;
      const existing = await Coupon.findOne({ tenancy, code: CODE });
      if (existing) {
        console.log(`• Skipped (exists) for tenancy ${tenancy}`);
        continue;
      }
      await Coupon.create({
        tenancy,
        code: CODE,
        name: '40% off',
        description: 'Get 40% off (up to ₹100) on your order',
        type: 'percentage',
        value: 40,
        minOrderValue: 0,
        maxDiscount: 100,
        usageLimit: 0, // unlimited total
        perUserLimit: 10, // generous for demo/testing
        startDate: now,
        endDate: end,
        isActive: true,
      });
      console.log(`✅ Created ${CODE} for tenancy ${tenancy}`);
    }

    console.log('🎉 Done seeding demo coupon.');
  } catch (err) {
    console.error('❌ Seed failed:', err.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

run();
