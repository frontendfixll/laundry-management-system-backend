const bcrypt = require('bcryptjs');
const PendingSignup = require('../models/PendingSignup');
const { BillingPlan } = require('../models/TenancyBilling');
const Tenancy = require('../models/Tenancy');
const User = require('../models/User');
const FeatureDefinition = require('../models/FeatureDefinition');
const Lead = require('../models/Lead');
const SalesUser = require('../models/SalesUser');
const SubscriptionPromo = require('../models/SubscriptionPromo');
const { addTenantDomain } = require('../utils/vercelDomains');
const { sendEmailAsync } = require('../config/email');

// Send non-blocking welcome email after a tenancy is created
function sendWelcomeEmail({ ownerName, email, businessName, planName, loginUrl, isPaid }) {
  const subject = isPaid
    ? `Welcome to LaundryLobby — Your ${planName} account is ready`
    : `Welcome to LaundryLobby — Start your free trial`;
  const html = `
    <div style="font-family:sans-serif;max-width:600px;margin:auto">
      <h2 style="color:#1f2937">Welcome to LaundryLobby, ${ownerName}!</h2>
      <p>Your <strong>${businessName}</strong> account has been created successfully on the <strong>${planName}</strong> plan.</p>
      <p>You can log in using your registered email address:</p>
      <p style="background:#f3f4f6;padding:12px;border-radius:6px">
        <strong>Email:</strong> ${email}<br>
        <strong>Login:</strong> <a href="${loginUrl}">${loginUrl}</a>
      </p>
      <p>If you have any questions, reply to this email or contact <a href="mailto:support@laundrylobby.com">support@laundrylobby.com</a>.</p>
      <p style="color:#6b7280;font-size:12px">LaundryLobby — Laundry management made simple.</p>
    </div>`;
  sendEmailAsync({ to: email, subject, html }).catch(() => {});
}

// Helper: find least-loaded active sales user
async function findAvailableSalesUser() {
  try {
    const salesUsers = await SalesUser.find({ isActive: true }).sort({ 'performance.leadsAssigned': 1 });
    return salesUsers.length > 0 ? salesUsers[0] : null;
  } catch (e) { return null; }
}

// Initialize Stripe
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const stripe = stripeSecretKey ? require('stripe')(stripeSecretKey) : null;

/**
 * Signup Controller
 * Handles self-service signup flow with Stripe payment
 */
const signupController = {

  /**
   * Validate a promo code without redeeming it.
   * POST /api/public/signup/validate-promo
   */
  validatePromo: async (req, res) => {
    try {
      const code = String(req.body.code || '').toUpperCase().trim();
      const promo = await SubscriptionPromo.findOne({ code }).populate(
        'grantsPlanId',
        'name displayName price trialDays'
      );
      if (!promo) {
        return res.status(404).json({ success: false, message: 'Invalid promo code' });
      }
      const redeem = promo.isRedeemable();
      if (!redeem.ok) {
        return res.status(400).json({ success: false, message: redeem.reason });
      }
      return res.json({
        success: true,
        data: {
          code: promo.code,
          plan: promo.grantsPlanId,
          trialDays: promo.trialDays,
          billingCycle: promo.billingCycle,
          remainingRedemptions:
            promo.maxRedemptions != null ? promo.maxRedemptions - promo.usedCount : null,
        },
      });
    } catch (err) {
      console.error('validatePromo error:', err);
      return res.status(500).json({ success: false, message: 'Failed to validate promo' });
    }
  },

  /**
   * Initiate signup - creates pending signup and Stripe checkout session
   * POST /api/public/signup/initiate
   */
  initiateSignup: async (req, res) => {
    try {
      const {
        businessName,
        ownerName,
        email,
        phone,
        password,
        address,
        planId,
        billingCycle = 'monthly',
        promoCode,
      } = req.body;

      if (!businessName || !ownerName || !email || !phone || !password || !planId) {
        return res.status(400).json({
          success: false,
          message: 'All fields are required: businessName, ownerName, email, phone, password, planId'
        });
      }

      // Resolve promo (optional). When valid, overrides planId/trialDays and routes through
      // the free-tenancy path regardless of the resolved plan's normal price — promo = free trial.
      let promo = null;
      let promoPlan = null;
      if (promoCode) {
        promo = await SubscriptionPromo.findOne({ code: String(promoCode).toUpperCase().trim() });
        if (!promo) {
          return res.status(400).json({ success: false, message: 'Invalid promo code' });
        }
        const redeem = promo.isRedeemable();
        if (!redeem.ok) {
          return res.status(400).json({ success: false, message: redeem.reason });
        }
        promoPlan = await BillingPlan.findById(promo.grantsPlanId);
        if (!promoPlan || !promoPlan.isActive) {
          return res.status(400).json({ success: false, message: 'Promo target plan is unavailable' });
        }
      }

      const existingUser = await User.findOne({ email: email.toLowerCase() });
      if (existingUser) {
        return res.status(400).json({
          success: false,
          message: 'An account with this email already exists'
        });
      }

      const existingPhone = await User.findOne({ phone: phone });
      if (existingPhone) {
        return res.status(400).json({
          success: false,
          message: 'An account with this phone number already exists'
        });
      }

      const existingPending = await PendingSignup.findOne({
        email: email.toLowerCase(),
        status: 'pending'
      });
      if (existingPending) {
        await PendingSignup.deleteOne({ _id: existingPending._id });
      }

      const plan = await BillingPlan.findById(planId);
      if (!plan || !plan.isActive) {
        return res.status(400).json({
          success: false,
          message: 'Invalid or inactive plan selected'
        });
      }

      // Promo path: skip Stripe, override plan + trial, atomically reserve a redemption slot.
      if (promo && promoPlan) {
        const filter = { _id: promo._id, isActive: true };
        if (promo.maxRedemptions != null) {
          filter.usedCount = { $lt: promo.maxRedemptions };
        }
        const claimed = await SubscriptionPromo.findOneAndUpdate(
          filter,
          { $inc: { usedCount: 1 } },
          { new: true }
        );
        if (!claimed) {
          return res.status(400).json({ success: false, message: 'Promo redemption limit reached' });
        }
        const promoCycle = promo.billingCycle || billingCycle;
        const planForFree = { ...promoPlan.toObject(), trialDays: promo.trialDays };
        return await signupController.createFreeTenancy(req, res, {
          businessName, ownerName, email, phone, password, address,
          plan: planForFree, billingCycle: promoCycle,
          promoCode: promo.code,
        });
      }

      const price = billingCycle === 'yearly' ? plan.price.yearly : plan.price.monthly;

      // Free plans skip Stripe
      if (price === 0) {
        return await signupController.createFreeTenancy(req, res, {
          businessName, ownerName, email, phone, password, address, plan, billingCycle
        });
      }

      if (!stripe) {
        return res.status(500).json({
          success: false,
          message: 'Payment gateway not configured. Please contact support.'
        });
      }

      const tax = Math.round(price * 0.18); // 18% GST
      const total = price + tax;

      const passwordHash = await bcrypt.hash(password, 12);

      const pendingSignup = await PendingSignup.create({
        businessName,
        ownerName,
        email: email.toLowerCase(),
        phone,
        passwordHash,
        address: address || {},
        plan: plan._id,
        planName: plan.name,
        billingCycle,
        amount: {
          subtotal: price,
          tax,
          discount: 0,
          total
        },
        ipAddress: req.ip,
        userAgent: req.get('User-Agent')
      });

      // Create lead + notify sales (non-blocking)
      try {
        const salesUser = await findAvailableSalesUser();
        const lead = await Lead.create({
          businessName,
          businessType: 'small_laundry',
          contactPerson: { name: ownerName, email: email.toLowerCase(), phone },
          address: address || {},
          status: 'new',
          source: 'website',
          interestedPlan: plan.name,
          estimatedRevenue: price * 12,
          requirements: { numberOfBranches: 1 },
          priority: plan.name === 'enterprise' ? 'urgent' : plan.name === 'pro' ? 'high' : 'medium',
          score: plan.name === 'enterprise' ? 80 : plan.name === 'pro' ? 70 : 60,
          tags: ['self_service_signup', 'direct_checkout'],
          assignedTo: salesUser?._id || null,
          assignedDate: salesUser ? new Date() : null
        });
        if (salesUser) {
          await SalesUser.findByIdAndUpdate(salesUser._id, { $inc: { 'performance.leadsAssigned': 1 } });
        }
        const NotificationService = require('../services/notificationService');
        const relayService = require('../services/relayService');
        await NotificationService.notifyAllSuperAdmins({
          type: 'new_lead',
          title: 'New Signup Lead! 🚀',
          message: `${businessName} (${ownerName}) signing up for ${plan.displayName} plan`,
          icon: 'user-plus',
          severity: plan.name === 'enterprise' ? 'warning' : 'info',
          data: { leadId: lead._id, link: `/leads/${lead._id}` }
        });
        if (salesUser) {
          await relayService.emitToUser(salesUser._id.toString(), 'notification', {
            title: 'New Signup Lead Assigned! 🚀',
            message: `${businessName} (${ownerName}) - ${plan.displayName} plan`,
            type: 'lead',
            priority: lead.priority,
            data: { leadId: lead._id }
          });
        }
      } catch (leadErr) {
        console.log('Lead creation during signup (non-critical):', leadErr.message);
      }

      const marketingUrl = process.env.MARKETING_URL || 'http://localhost:3004';

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        mode: 'payment',
        customer_email: email,
        line_items: [
          {
            price_data: {
              currency: 'inr',
              product_data: {
                name: `${plan.displayName} Plan`,
                description: `${billingCycle === 'yearly' ? 'Annual' : 'Monthly'} subscription for LaundryLobby`,
              },
              unit_amount: total * 100, // Stripe uses paise
            },
            quantity: 1,
          },
        ],
        metadata: {
          signupToken: pendingSignup.token,
          planId: plan._id.toString(),
          planName: plan.name,
          billingCycle,
          type: 'self_service_signup'
        },
        success_url: `${marketingUrl}/signup/success?token=${pendingSignup.token}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${marketingUrl}/signup/${planId}?cancelled=true`,
      });

      pendingSignup.stripeSessionId = session.id;
      pendingSignup.status = 'payment_processing';
      await pendingSignup.save();

      res.json({
        success: true,
        message: 'Checkout session created',
        data: {
          token: pendingSignup.token,
          sessionId: session.id,
          checkoutUrl: session.url
        }
      });

    } catch (error) {
      console.error('Initiate signup error:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to initiate signup'
      });
    }
  },

  /**
   * Create tenancy for free plan (no payment required)
   */
  createFreeTenancy: async (req, res, data) => {
    try {
      const { businessName, ownerName, email, phone, password, address, plan, billingCycle, promoCode } = data;

      let user = await User.findOne({ $or: [{ email: email.toLowerCase() }, { phone: phone }] });
      if (user) {
        return res.status(400).json({
          success: false,
          message: 'An account with this email or phone already exists'
        });
      }

      const slug = businessName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

      let finalSlug = slug;
      let counter = 1;
      while (await Tenancy.findOne({ slug: finalSlug })) {
        finalSlug = `${slug}-${counter}`;
        counter++;
      }

      const rawFeatures = plan.features instanceof Map
        ? Object.fromEntries(plan.features)
        : plan.features || {};
      const { normalizeFeatures } = require('../utils/featureAliases');
      const features = normalizeFeatures(rawFeatures);

      user = await User.create({
        name: ownerName,
        email: email.toLowerCase(),
        phone,
        password: password, // hashed by User model pre-save
        role: 'admin',
        isVerified: true,
        permissions: User.getDefaultAdminPermissions()
      });

      const trialDays = plan.trialDays || 14;
      const trialEndsAt = new Date();
      trialEndsAt.setDate(trialEndsAt.getDate() + trialDays);

      const tenancy = await Tenancy.create({
        name: businessName,
        slug: finalSlug,
        subdomain: finalSlug,
        owner: user._id,
        contact: {
          email: email.toLowerCase(),
          phone,
          address: address || {}
        },
        subscription: {
          plan: plan.name,
          status: 'trial',
          startDate: new Date(),
          trialEndsAt,
          features
        },
        status: 'active'
      });

      user.tenancy = tenancy._id;
      await user.save();

      // Register the tenant subdomain on Vercel so e.g. `<slug>.laundrylobby.com`
      // gets HTTPS and starts serving immediately. Non-blocking — if Vercel is
      // down or env isn't configured, signup still succeeds; the subdomain just
      // won't serve until a backfill runs.
      addTenantDomain(finalSlug).catch(err =>
        console.error('[signup] addTenantDomain failed (free plan):', err)
      );

      // Create lead + notify sales (non-blocking)
      try {
        const salesUser = await findAvailableSalesUser();
        await Lead.create({
          businessName,
          businessType: 'small_laundry',
          contactPerson: { name: ownerName, email: email.toLowerCase(), phone },
          address: address || {},
          status: 'new',
          source: 'website',
          interestedPlan: plan.name,
          estimatedRevenue: 0,
          requirements: { numberOfBranches: 1 },
          priority: 'medium',
          score: 55,
          tags: ['self_service_signup', 'free_plan'],
          tenancyId: tenancy._id,
          assignedTo: salesUser?._id || null,
          assignedDate: salesUser ? new Date() : null
        });
        if (salesUser) {
          await SalesUser.findByIdAndUpdate(salesUser._id, { $inc: { 'performance.leadsAssigned': 1 } });
          const relayService = require('../services/relayService');
          await relayService.emitToUser(salesUser._id.toString(), 'notification', {
            title: 'New Free Signup Lead! 🎉',
            message: `${businessName} (${ownerName}) - Free plan`,
            type: 'lead',
            priority: 'medium'
          });
        }
      } catch (leadErr) {
        console.log('Lead creation during free signup (non-critical):', leadErr.message);
      }

      try {
        const NotificationService = require('../services/notificationService');
        await NotificationService.notifyAllSuperAdmins({
          type: 'new_tenancy_signup',
          title: 'New Free Signup! 🎉',
          message: `${tenancy.name} just signed up for ${plan.displayName} (Free Trial)`,
          icon: 'building',
          severity: 'success',
          data: { tenancyId: tenancy._id, link: `/tenancies/${tenancy._id}` }
        });
      } catch (notifyError) {
        console.error('Failed to notify superadmins about free signup:', notifyError);
      }

      const loginUrl = `${process.env.FRONTEND_URL || 'https://tenacy.laundrylobby.com'}/${finalSlug}/auth/login`;
      sendWelcomeEmail({ ownerName, email, businessName, planName: plan.displayName || plan.name, loginUrl, isPaid: false });

      res.status(201).json({
        success: true,
        message: promoCode
          ? `Account created — promo ${promoCode} applied (${plan.displayName}, ${trialDays}-day trial)`
          : 'Account created successfully',
        data: {
          tenancy: {
            id: tenancy._id,
            name: tenancy.name,
            slug: tenancy.slug,
            subdomain: tenancy.subdomain
          },
          user: {
            id: user._id,
            email: user.email,
            name: user.name
          },
          subscription: {
            plan: plan.name,
            status: 'trial',
            trialEndsAt,
            ...(promoCode ? { promoApplied: promoCode } : {}),
          },
          loginUrl: `${process.env.FRONTEND_URL || 'https://tenacy.laundrylobby.com'}/auth/login`
        }
      });

    } catch (error) {
      console.error('Create free tenancy error:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to create account'
      });
    }
  },

  /**
   * Verify signup after Stripe payment
   * POST /api/public/signup/verify
   */
  verifySignup: async (req, res) => {
    try {
      const { token, sessionId } = req.body;

      if (!token || !sessionId) {
        return res.status(400).json({
          success: false,
          message: 'Token and sessionId are required'
        });
      }

      const pendingSignup = await PendingSignup.findByToken(token);

      if (!pendingSignup) {
        return res.status(404).json({
          success: false,
          message: 'Signup not found'
        });
      }

      if (pendingSignup.status === 'completed') {
        return res.json({
          success: true,
          message: 'Account already created',
          data: {
            tenancy: pendingSignup.tenancy,
            loginUrl: `${process.env.FRONTEND_URL || 'https://tenacy.laundrylobby.com'}/auth/login`
          }
        });
      }

      if (!stripe) {
        return res.status(500).json({
          success: false,
          message: 'Payment gateway not configured'
        });
      }

      const session = await stripe.checkout.sessions.retrieve(sessionId);

      if (session.payment_status !== 'paid') {
        return res.status(400).json({
          success: false,
          message: 'Payment not completed'
        });
      }

      const result = await signupController.completePendingSignup(pendingSignup, session);

      res.json({
        success: true,
        message: 'Account created successfully',
        data: result
      });

    } catch (error) {
      console.error('Verify signup error:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to verify signup'
      });
    }
  },

  /**
   * Complete pending signup - creates tenancy and user
   */
  completePendingSignup: async (pendingSignup, stripeSession) => {
    if (pendingSignup.status === 'completed' && pendingSignup.tenancy) {
      const existingTenancy = await Tenancy.findById(pendingSignup.tenancy);
      if (existingTenancy) {
        return {
          tenancy: {
            id: existingTenancy._id,
            name: existingTenancy.name,
            slug: existingTenancy.slug,
            subdomain: existingTenancy.subdomain
          },
          user: {
            id: pendingSignup.user,
            email: pendingSignup.email,
            name: pendingSignup.ownerName
          },
          loginUrl: `${process.env.FRONTEND_URL || 'https://tenacy.laundrylobby.com'}/auth/login`
        };
      }
    }

    // Retry scenario: user already exists
    let user = await User.findOne({ email: pendingSignup.email });
    if (user) {
      if (user.tenancy) {
        const existingTenancy = await Tenancy.findById(user.tenancy);
        if (existingTenancy) {
          await pendingSignup.markCompleted(existingTenancy._id, user._id);
          return {
            tenancy: {
              id: existingTenancy._id,
              name: existingTenancy.name,
              slug: existingTenancy.slug,
              subdomain: existingTenancy.subdomain
            },
            user: {
              id: user._id,
              email: user.email,
              name: user.name
            },
            loginUrl: `${process.env.FRONTEND_URL || 'https://tenacy.laundrylobby.com'}/auth/login`
          };
        }
      }
    }

    const plan = await BillingPlan.findById(pendingSignup.plan);
    if (!plan) {
      throw new Error('Plan not found');
    }

    const slug = pendingSignup.businessName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    let finalSlug = slug;
    let counter = 1;
    while (await Tenancy.findOne({ slug: finalSlug })) {
      finalSlug = `${slug}-${counter}`;
      counter++;
    }

    const features = plan.features instanceof Map
      ? Object.fromEntries(plan.features)
      : plan.features || {};

    if (!user) {
      user = new User({
        name: pendingSignup.ownerName,
        email: pendingSignup.email,
        phone: pendingSignup.phone,
        password: pendingSignup.passwordHash, // already hashed
        role: 'admin',
        isVerified: true,
        permissions: User.getDefaultAdminPermissions()
      });
      user.$skipPasswordHash = true; // password is already hashed
      await user.save();
    }

    const startDate = new Date();
    const endDate = new Date();
    if (pendingSignup.billingCycle === 'yearly') {
      endDate.setFullYear(endDate.getFullYear() + 1);
    } else {
      endDate.setMonth(endDate.getMonth() + 1);
    }

    const tenancy = await Tenancy.create({
      name: pendingSignup.businessName,
      slug: finalSlug,
      subdomain: finalSlug,
      owner: user._id,
      contact: {
        email: pendingSignup.email,
        phone: pendingSignup.phone,
        address: pendingSignup.address || {}
      },
      subscription: {
        plan: plan.name,
        status: 'active',
        startDate,
        endDate,
        features
      },
      status: 'active'
    });

    user.tenancy = tenancy._id;
    await user.save();

    // Register the tenant subdomain on Vercel so e.g. `<slug>.laundrylobby.com`
    // gets HTTPS and starts serving immediately. Non-blocking — if Vercel is
    // down or env isn't configured, the webhook still succeeds; the subdomain
    // just won't serve until a backfill runs.
    addTenantDomain(finalSlug).catch(err =>
      console.error('[signup] addTenantDomain failed (paid plan):', err)
    );

    await pendingSignup.markCompleted(tenancy._id, user._id);

    if (stripeSession?.payment_intent) {
      pendingSignup.stripePaymentIntentId = stripeSession.payment_intent;
      await pendingSignup.save();
    }

    try {
      const NotificationService = require('../services/notificationService');
      await NotificationService.notifyAllSuperAdmins({
        type: 'new_tenancy_signup',
        title: 'New Business Signup! 🎉',
        message: `${tenancy.name} just signed up for ${plan.displayName} plan`,
        icon: 'building',
        severity: 'success',
        data: { tenancyId: tenancy._id, link: `/tenancies/${tenancy._id}` }
      });
    } catch (notifyError) {
      console.error('Failed to notify superadmins:', notifyError);
    }

    const paidLoginUrl = `${process.env.FRONTEND_URL || 'https://tenacy.laundrylobby.com'}/${finalSlug}/auth/login`;
    sendWelcomeEmail({
      ownerName: pendingSignup.ownerName,
      email: pendingSignup.email,
      businessName: pendingSignup.businessName,
      planName: plan.displayName || plan.name,
      loginUrl: paidLoginUrl,
      isPaid: true
    });

    return {
      tenancy: {
        id: tenancy._id,
        name: tenancy.name,
        slug: tenancy.slug,
        subdomain: tenancy.subdomain
      },
      user: {
        id: user._id,
        email: user.email,
        name: user.name
      },
      loginUrl: paidLoginUrl
    };
  },

  /**
   * Stripe webhook handler for signup payments
   * POST /api/public/signup/webhook
   */
  handleStripeWebhook: async (req, res) => {
    const sig = req.headers['stripe-signature'];
    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        process.env.STRIPE_SIGNUP_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error('Webhook signature verification failed:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Handle checkout.session.completed for self-service signups
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;

      // Check if this is a self-service signup
      if (session.metadata?.type === 'self_service_signup') {
        try {
          const pendingSignup = await PendingSignup.findOne({
            token: session.metadata.signupToken,
            status: { $in: ['pending', 'payment_processing'] }
          }).populate('plan');

          if (pendingSignup) {
            await signupController.completePendingSignup(pendingSignup, session);
            console.log(`Signup completed via webhook: ${pendingSignup.email}`);
          }
        } catch (error) {
          console.error('Webhook signup completion error:', error);
        }
      }
    }

    res.json({ received: true });
  },

  /**
   * Get signup status by token
   * GET /api/public/signup/status/:token
   */
  getSignupStatus: async (req, res) => {
    try {
      const { token } = req.params;

      const pendingSignup = await PendingSignup.findByToken(token);

      if (!pendingSignup) {
        return res.status(404).json({
          success: false,
          message: 'Signup not found'
        });
      }

      // Check if expired
      if (pendingSignup.isExpired) {
        pendingSignup.status = 'expired';
        await pendingSignup.save();
      }

      res.json({
        success: true,
        data: {
          status: pendingSignup.status,
          businessName: pendingSignup.businessName,
          email: pendingSignup.email,
          planName: pendingSignup.planName,
          tenancy: pendingSignup.tenancy,
          completedAt: pendingSignup.completedAt
        }
      });

    } catch (error) {
      console.error('Get signup status error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get signup status'
      });
    }
  }
};

module.exports = signupController;
