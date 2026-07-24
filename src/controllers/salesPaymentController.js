const Tenancy = require('../models/Tenancy');
const { BillingPlan, TenancyInvoice, TenancyPayment } = require('../models/TenancyBilling');
const { sendSuccess, sendError, asyncHandler } = require('../utils/helpers');
const { validationResult } = require('express-validator');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const AuditLog = require('../models/AuditLog');

const auditPayment = (req, action, entity, entityId, details, outcome = 'success', severity = 'medium') => {
  const actor = req.salesUser || req.admin || {};
  AuditLog.logAction({
    who: actor.email || actor.name || 'system',
    whoId: actor._id || new (require('mongoose').Types.ObjectId)(),
    role: req.salesUser ? 'Sales User' : 'Super Admin',
    action,
    entity,
    entityId: entityId ? entityId.toString() : 'unknown',
    ipAddress: req.ip || '127.0.0.1',
    userAgent: req.get('user-agent') || 'Unknown',
    outcome,
    severity,
    details,
    complianceFlags: ['PCI_DSS', 'FINANCIAL_DATA']
  }).catch(() => {}); // non-blocking — never let audit failure break the response
};

/**
 * Get all payments with filters
 * GET /api/sales/payments
 */
exports.getPayments = asyncHandler(async (req, res) => {
  const {
    status,
    tenancyId,
    search,
    page = 1,
    limit = 20,
    sortBy = 'createdAt',
    sortOrder = 'desc'
  } = req.query;

  // Build filter
  const filter = {};
  
  if (status) filter.status = status;
  if (tenancyId) filter.tenancy = tenancyId;

  // Pagination
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const sort = { [sortBy]: sortOrder === 'desc' ? -1 : 1 };

  // Get payments
  const payments = await TenancyPayment.find(filter)
    .populate('tenancy', 'name slug')
    .populate('invoice', 'invoiceNumber amount')
    .sort(sort)
    .skip(skip)
    .limit(parseInt(limit));

  // Get total count
  const total = await TenancyPayment.countDocuments(filter);

  sendSuccess(res, {
    payments,
    pagination: {
      page: parseInt(page),
      limit: parseInt(limit),
      total,
      pages: Math.ceil(total / parseInt(limit))
    }
  }, 'Payments retrieved successfully');
});

/**
 * Get single payment
 * GET /api/sales/payments/:id
 */
exports.getPayment = asyncHandler(async (req, res) => {
  const payment = await TenancyPayment.findById(req.params.id)
    .populate('tenancy', 'name slug owner')
    .populate('invoice', 'invoiceNumber amount billingPeriod');

  if (!payment) {
    return sendError(res, 'NOT_FOUND', 'Payment not found', 404);
  }

  sendSuccess(res, payment, 'Payment retrieved');
});

/**
 * Generate payment link (Stripe)
 * POST /api/sales/payments/generate-link
 */
exports.generatePaymentLink = asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return sendError(res, 'VALIDATION_ERROR', 'Validation failed', 400);
  }

  const { tenancyId, amount, description, invoiceId } = req.body;

  // Verify tenancy exists
  const tenancy = await Tenancy.findById(tenancyId).populate('owner');
  if (!tenancy) {
    return sendError(res, 'NOT_FOUND', 'Tenancy not found', 404);
  }

  try {
    // Create Stripe payment link
    const paymentLink = await stripe.paymentLinks.create({
      line_items: [
        {
          price_data: {
            currency: 'inr',
            product_data: {
              name: description || `Subscription Payment - ${tenancy.name}`,
              description: `Payment for ${tenancy.name}`
            },
            unit_amount: Math.round(amount * 100) // Convert to paise
          },
          quantity: 1
        }
      ],
      after_completion: {
        type: 'redirect',
        redirect: {
          url: `${process.env.FRONTEND_URL}/payment/success`
        }
      },
      metadata: {
        tenancyId: tenancy._id.toString(),
        invoiceId: invoiceId || '',
        salesUserId: (req.salesUser?._id || req.admin?._id)?.toString() || 'unknown'
      }
    });

    // Create payment record
    const payment = await TenancyPayment.create({
      tenancy: tenancy._id,
      invoice: invoiceId || null,
      amount,
      currency: 'INR',
      status: 'pending',
      paymentMethod: 'online',
      gateway: 'stripe',
      gatewayPaymentId: paymentLink.id,
      metadata: {
        paymentLink: paymentLink.url,
        createdBy: req.salesUser?._id || req.admin?._id,
        createdByModel: req.salesUser ? 'SalesUser' : 'SuperAdmin'
      }
    });

    sendSuccess(res, { payment, paymentLink: paymentLink.url }, 'Payment link generated successfully');
  } catch (error) {
    console.error('Stripe payment link error:', error);
    return sendError(res, 'STRIPE_ERROR', 'Failed to generate payment link: ' + error.message, 500);
  }
});

/**
 * Record offline payment
 * POST /api/sales/payments/record-offline
 */
exports.recordOfflinePayment = asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return sendError(res, 'VALIDATION_ERROR', 'Validation failed', 400);
  }

  const {
    tenancyId,
    invoiceId,
    amount,
    paymentMethod,
    transactionId,
    paymentDate,
    notes
  } = req.body;

  // Verify tenancy exists
  const tenancy = await Tenancy.findById(tenancyId);
  if (!tenancy) {
    return sendError(res, 'NOT_FOUND', 'Tenancy not found', 404);
  }

  // Create payment record
  const payment = await TenancyPayment.create({
    tenancy: tenancy._id,
    invoice: invoiceId || null,
    amount,
    currency: 'INR',
    status: 'completed',
    paymentMethod,
    transactionId,
    paidAt: paymentDate || new Date(),
    metadata: {
      notes,
      recordedBy: req.salesUser?._id || req.admin?._id,
      recordedByModel: req.salesUser ? 'SalesUser' : 'SuperAdmin',
      isOffline: true
    }
  });

  // Update invoice if provided
  if (invoiceId) {
    const invoice = await TenancyInvoice.findById(invoiceId);
    if (invoice) {
      invoice.status = 'paid';
      invoice.paidAt = payment.paidAt;
      invoice.paymentMethod = paymentMethod;
      invoice.transactionId = transactionId;
      await invoice.save();
    }
  }

  // Update sales user performance (only when the caller is a sales user, not an admin)
  if (req.salesUser) {
    await req.salesUser.updatePerformance({
      totalRevenue: req.salesUser.performance.totalRevenue + amount,
      currentMonthRevenue: req.salesUser.performance.currentMonthRevenue + amount
    });
  }

  auditPayment(req, 'PROCESS_PAYMENT', 'Transaction', payment._id, {
    method: 'offline',
    amount,
    paymentMethod,
    tenancyId,
    invoiceId: invoiceId || null
  });

  sendSuccess(res, payment, 'Offline payment recorded successfully', 201);
});

/**
 * Mark invoice as paid
 * POST /api/sales/payments/:invoiceId/mark-paid
 */
exports.markInvoiceAsPaid = asyncHandler(async (req, res) => {
  const { paymentMethod, transactionId, notes } = req.body;
  
  const invoice = await TenancyInvoice.findById(req.params.invoiceId);
  if (!invoice) {
    return sendError(res, 'NOT_FOUND', 'Invoice not found', 404);
  }

  if (invoice.status === 'paid') {
    return sendError(res, 'ALREADY_PAID', 'Invoice is already marked as paid', 400);
  }

  // Update invoice
  invoice.status = 'paid';
  invoice.paidAt = new Date();
  invoice.paymentMethod = paymentMethod || 'manual';
  invoice.transactionId = transactionId || '';
  await invoice.save();

  // Create payment record
  const payment = await TenancyPayment.create({
    tenancy: invoice.tenancy,
    invoice: invoice._id,
    amount: invoice.amount,
    currency: invoice.currency,
    status: 'completed',
    paymentMethod: paymentMethod || 'manual',
    transactionId: transactionId || '',
    paidAt: new Date(),
    metadata: {
      notes,
      markedBy: req.salesUser?._id || req.admin?._id,
      markedByModel: req.salesUser ? 'SalesUser' : 'SuperAdmin'
    }
  });

  auditPayment(req, 'PROCESS_PAYMENT', 'Transaction', payment._id, {
    method: 'mark_paid',
    invoiceId: invoice._id,
    amount: invoice.amount,
    paymentMethod: paymentMethod || 'manual',
    transactionId: transactionId || null
  });

  sendSuccess(res, { invoice, payment }, 'Invoice marked as paid');
});

/**
 * Get all invoices with filters
 * GET /api/sales/invoices
 */
exports.getInvoices = asyncHandler(async (req, res) => {
  const {
    status,
    tenancyId,
    page = 1,
    limit = 20,
    sortBy = 'createdAt',
    sortOrder = 'desc'
  } = req.query;

  // Build filter
  const filter = {};
  
  if (status) filter.status = status;
  if (tenancyId) filter.tenancy = tenancyId;

  // Pagination
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const sort = { [sortBy]: sortOrder === 'desc' ? -1 : 1 };

  // Get invoices
  const invoices = await TenancyInvoice.find(filter)
    .populate('tenancy', 'name slug')
    .sort(sort)
    .skip(skip)
    .limit(parseInt(limit));

  // Get total count
  const total = await TenancyInvoice.countDocuments(filter);

  sendSuccess(res, {
    invoices,
    pagination: {
      page: parseInt(page),
      limit: parseInt(limit),
      total,
      pages: Math.ceil(total / parseInt(limit))
    }
  }, 'Invoices retrieved');
});

/**
 * Get single invoice
 * GET /api/sales/invoices/:id
 */
exports.getInvoice = asyncHandler(async (req, res) => {
  const invoice = await TenancyInvoice.findById(req.params.id)
    .populate('tenancy', 'name slug owner contact');

  if (!invoice) {
    return sendError(res, 'NOT_FOUND', 'Invoice not found', 404);
  }

  // Get related payments
  const payments = await TenancyPayment.find({ invoice: invoice._id });

  sendSuccess(res, { invoice, payments }, 'Invoice retrieved');
});

/**
 * Create invoice
 * POST /api/sales/invoices
 */
exports.createInvoice = asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return sendError(res, 'VALIDATION_ERROR', 'Validation failed', 400);
  }

  const {
    tenancyId,
    amount,
    billingPeriod,
    dueDate,
    items,
    notes
  } = req.body;

  // Verify tenancy exists
  const tenancy = await Tenancy.findById(tenancyId);
  if (!tenancy) {
    return sendError(res, 'NOT_FOUND', 'Tenancy not found', 404);
  }

  // Generate invoice number
  const count = await TenancyInvoice.countDocuments();
  const invoiceNumber = `INV-${Date.now()}-${count + 1}`;

  // Create invoice
  const invoice = await TenancyInvoice.create({
    tenancy: tenancy._id,
    invoiceNumber,
    amount,
    currency: 'INR',
    status: 'pending',
    billingPeriod,
    dueDate: dueDate || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days default
    items: items || [],
    notes,
    metadata: {
      createdBy: req.salesUser?._id || req.admin?._id,
      createdByModel: req.salesUser ? 'SalesUser' : 'SuperAdmin'
    }
  });

  sendSuccess(res, invoice, 'Invoice created successfully', 201);
});

/**
 * Get payment statistics
 * GET /api/sales/payments/stats
 */
exports.getPaymentStats = asyncHandler(async (req, res) => {
  const { startDate, endDate } = req.query;

  const filter = {};
  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) filter.createdAt.$gte = new Date(startDate);
    if (endDate) filter.createdAt.$lte = new Date(endDate);
  }

  const stats = await TenancyPayment.aggregate([
    { $match: filter },
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        totalAmount: { $sum: '$amount' },
        completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
        pending: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        completedAmount: {
          $sum: {
            $cond: [{ $eq: ['$status', 'completed'] }, '$amount', 0]
          }
        }
      }
    }
  ]);

  // Get payment method distribution
  const methodDistribution = await TenancyPayment.aggregate([
    { $match: { ...filter, status: 'completed' } },
    {
      $group: {
        _id: '$paymentMethod',
        count: { $sum: 1 },
        amount: { $sum: '$amount' }
      }
    },
    { $sort: { amount: -1 } }
  ]);

  // Get overdue invoices
  const overdueInvoices = await TenancyInvoice.countDocuments({
    status: { $in: ['pending', 'overdue'] },
    dueDate: { $lt: new Date() }
  });

  const result = stats[0] || {
    total: 0,
    totalAmount: 0,
    completed: 0,
    pending: 0,
    failed: 0,
    completedAmount: 0
  };

  // Get current month stats
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);

  const monthlyStats = await TenancyPayment.aggregate([
    { 
      $match: { 
        status: 'completed',
        createdAt: { $gte: startOfMonth, $lte: endOfMonth }
      } 
    },
    {
      $group: {
        _id: null,
        monthlyRevenue: { $sum: '$amount' },
        monthlyCount: { $sum: 1 }
      }
    }
  ]);

  const monthlyResult = monthlyStats[0] || { monthlyRevenue: 0, monthlyCount: 0 };

  sendSuccess(res, {
    totalRevenue: result.completedAmount || 0,
    monthlyRevenue: monthlyResult.monthlyRevenue || 0,
    paidCount: result.completed || 0,
    pendingCount: result.pending || 0,
    failedCount: result.failed || 0,
    totalCount: result.total || 0,
    methodDistribution,
    overdueInvoices
  }, 'Payment statistics retrieved successfully');
});

/**
 * Handle Stripe webhook
 * POST /api/sales/payments/webhook
 */
exports.handleStripeWebhook = asyncHandler(async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    console.error('STRIPE_WEBHOOK_SECRET is not configured');
    return res.status(500).send('Webhook secret not configured');
  }

  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Idempotency guard — skip events we have already processed
  const ProcessedWebhookEvent = require('../models/ProcessedWebhookEvent');
  const alreadyProcessed = await ProcessedWebhookEvent.exists({ eventId: event.id });
  if (alreadyProcessed) {
    return res.json({ received: true, duplicate: true });
  }

  // Handle the event
  switch (event.type) {
    case 'checkout.session.completed':
      const session = event.data.object;
      
      // Update payment status
      const payment = await TenancyPayment.findOne({
        gatewayPaymentId: session.id
      });

      if (payment) {
        payment.status = 'completed';
        payment.paidAt = new Date();
        payment.transactionId = session.payment_intent;
        await payment.save();

        // Update invoice if exists
        if (payment.invoice) {
          const invoice = await TenancyInvoice.findById(payment.invoice);
          if (invoice) {
            invoice.status = 'paid';
            invoice.paidAt = new Date();
            await invoice.save();
          }
        }

        AuditLog.logAction({
          who: 'stripe-webhook',
          whoId: new (require('mongoose').Types.ObjectId)(),
          role: 'System',
          action: 'PROCESS_PAYMENT',
          entity: 'Transaction',
          entityId: payment._id.toString(),
          ipAddress: '0.0.0.0',
          outcome: 'success',
          severity: 'medium',
          details: { stripeEventId: event.id, paymentIntent: session.payment_intent },
          complianceFlags: ['PCI_DSS', 'FINANCIAL_DATA']
        }).catch(() => {});
      }
      break;

    case 'payment_intent.payment_failed':
      const failedPayment = event.data.object;
      
      const failedPaymentRecord = await TenancyPayment.findOne({
        transactionId: failedPayment.id
      });

      if (failedPaymentRecord) {
        failedPaymentRecord.status = 'failed';
        await failedPaymentRecord.save();
      }
      break;

    default:
      console.log(`Unhandled event type ${event.type}`);
  }

  // Mark event as processed (TTL of 30 days to keep the collection manageable)
  await ProcessedWebhookEvent.create({ eventId: event.id, type: event.type });

  res.json({ received: true });
});
