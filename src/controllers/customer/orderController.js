const Order = require('../../models/Order');
const OrderItem = require('../../models/OrderItem');
const User = require('../../models/User');
const Address = require('../../models/Address');
const Branch = require('../../models/Branch');
const Coupon = require('../../models/Coupon');
const ServicePrice = require('../../models/ServicePrice');
const NotificationService = require('../../services/notificationService');
const { sendEmail, sendEmailAsync, emailTemplates } = require('../../config/email');
const {
  sendSuccess,
  sendError,
  asyncHandler,
  calculateItemPrice,
  calculateOrderTotal,
  calculateDeliveryDate,
  getPagination,
  formatPaginationResponse
} = require('../../utils/helpers');
const { ORDER_STATUS, NOTIFICATION_TYPES } = require('../../config/constants');

// @desc    Create new order
// @route   POST /api/customer/orders
// @access  Private (Customer)
const createOrder = asyncHandler(async (req, res) => {
  const {
    items,
    pickupAddressId,
    deliveryAddressId,
    pickupDate,
    pickupTimeSlot,
    paymentMethod,
    isExpress,
    specialInstructions,
    branchId,
    serviceType, // 'full_service', 'self_drop_self_pickup', 'self_drop_home_delivery', 'home_pickup_self_pickup'
    deliveryDetails,
    tenancyId, // Tenancy ID for tenant-specific orders
    couponCode // Coupon code to apply
  } = req.body;

  // --- Input validation ---
  const VALID_SERVICE_TYPES = ['full_service', 'self_drop_self_pickup', 'self_drop_home_delivery', 'home_pickup_self_pickup'];
  const VALID_PAYMENT_METHODS = ['online', 'cash', 'wallet', 'card'];

  if (!Array.isArray(items) || items.length === 0) {
    return sendError(res, 'INVALID_INPUT', 'At least one order item is required', 400);
  }
  if (items.length > 100) {
    return sendError(res, 'INVALID_INPUT', 'Order cannot exceed 100 items', 400);
  }
  for (const item of items) {
    if (!item.itemType || typeof item.itemType !== 'string') {
      return sendError(res, 'INVALID_INPUT', 'Each item must have a valid itemType', 400);
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) {
      return sendError(res, 'INVALID_INPUT', 'Item quantity must be an integer between 1 and 1000', 400);
    }
  }
  if (!pickupDate || isNaN(Date.parse(pickupDate))) {
    return sendError(res, 'INVALID_INPUT', 'Valid pickupDate is required', 400);
  }
  const parsedPickupDate = new Date(pickupDate);
  if (parsedPickupDate < new Date(Date.now() - 5 * 60 * 1000)) {
    return sendError(res, 'INVALID_INPUT', 'pickupDate cannot be in the past', 400);
  }
  if (!pickupTimeSlot || typeof pickupTimeSlot !== 'string') {
    return sendError(res, 'INVALID_INPUT', 'pickupTimeSlot is required', 400);
  }
  if (!paymentMethod || !VALID_PAYMENT_METHODS.includes(paymentMethod)) {
    return sendError(res, 'INVALID_INPUT', `paymentMethod must be one of: ${VALID_PAYMENT_METHODS.join(', ')}`, 400);
  }
  if (serviceType && !VALID_SERVICE_TYPES.includes(serviceType)) {
    return sendError(res, 'INVALID_INPUT', `serviceType must be one of: ${VALID_SERVICE_TYPES.join(', ')}`, 400);
  }
  // --- End input validation ---

  const customer = await User.findById(req.user._id);

  const needsPickupAddress = serviceType === 'full_service' || serviceType === 'home_pickup_self_pickup' || !serviceType;
  const needsDeliveryAddress = serviceType === 'full_service' || serviceType === 'self_drop_home_delivery' || !serviceType;

  let pickupAddress = null;
  let deliveryAddress = null;

  if (needsPickupAddress) {
    if (!pickupAddressId) {
      return sendError(res, 'ADDRESS_REQUIRED', 'Pickup address is required for this service type', 400);
    }
    pickupAddress = await Address.findOne({ _id: pickupAddressId, userId: req.user._id });
    if (!pickupAddress) {
      return sendError(res, 'ADDRESS_NOT_FOUND', 'Pickup address not found', 404);
    }
  }

  if (needsDeliveryAddress) {
    if (!deliveryAddressId) {
      return sendError(res, 'ADDRESS_REQUIRED', 'Delivery address is required for this service type', 400);
    }
    deliveryAddress = await Address.findOne({ _id: deliveryAddressId, userId: req.user._id });
    if (!deliveryAddress) {
      return sendError(res, 'ADDRESS_NOT_FOUND', 'Delivery address not found', 404);
    }
  }

  let branch;

  if (branchId) {
    branch = await Branch.findOne({ _id: branchId, isActive: true });
    if (!branch) {
      return sendError(res, 'BRANCH_NOT_FOUND', 'Selected branch not found or inactive', 404);
    }

    // If branch has serviceAreas, address pincode must match (and be a valid 6-digit Indian pincode)
    const addrToCheck = needsPickupAddress ? pickupAddress : (needsDeliveryAddress ? deliveryAddress : null);
    if (addrToCheck && branch.serviceAreas && branch.serviceAreas.length > 0) {
      const pincode = String(addrToCheck.pincode || '').trim();
      if (!/^\d{6}$/.test(pincode)) {
        return sendError(res, 'INVALID_PINCODE', 'Address pincode must be a valid 6-digit number', 400);
      }
      const serviceablePincodes = branch.serviceAreas
        .filter(sa => sa.isActive !== false)
        .map(sa => String(sa.pincode || '').trim())
        .filter(Boolean);
      if (!serviceablePincodes.some(p => p === pincode)) {
        return sendError(res, 'AREA_NOT_SERVICEABLE', 'Service not available in your area. This branch does not deliver to your pincode.', 400);
      }
    }
  } else if (pickupAddress) {
    const tenancyFilter = tenancyId || req.tenancyId ? { tenancy: tenancyId || req.tenancyId } : {};
    const baseQuery = { ...tenancyFilter, isActive: true };

    // Prefer branch with this pincode in serviceAreas
    branch = await Branch.findOne({
      ...baseQuery,
      'serviceAreas.pincode': pickupAddress.pincode
    });

    // Fallback: branch with no configured serviceAreas (distance-based)
    if (!branch) {
      branch = await Branch.findOne({
        ...baseQuery,
        $or: [
          { serviceAreas: { $size: 0 } },
          { serviceAreas: { $exists: false } },
          { serviceAreas: null }
        ]
      });
    }

    if (!branch) {
      return sendError(res, 'AREA_NOT_SERVICEABLE', 'Service not available in your area. No branch delivers to your pincode.', 400);
    }
  } else {
    // Self-drop with no pickup address — restrict to the customer's tenancy
    const tenancyFilter = (tenancyId || req.tenancyId) ? { tenancy: tenancyId || req.tenancyId } : {};
    if (!tenancyFilter.tenancy) {
      return sendError(res, 'TENANCY_REQUIRED', 'Tenancy context is required for self-drop orders', 400);
    }
    branch = await Branch.findOne({ ...tenancyFilter, isActive: true });
    if (!branch) {
      return sendError(res, 'BRANCH_NOT_FOUND', 'No active branch available for your tenant', 404);
    }
  }

  // Load tenant-specific service prices for server-side validation/override
  const tenancyForPricing = branch.tenancy || tenancyId || req.tenancyId;
  let tenantPrices = [];
  if (tenancyForPricing) {
    tenantPrices = await ServicePrice.find({ tenancy: tenancyForPricing, isActive: true });
  }

  // Map service string -> ServicePrice schema field name.
  // Services not listed here (wash_fold, wash_iron, premium_laundry) have no
  // ServicePrice column and correctly fall back to the hardcoded price table.
  const SERVICE_TO_PRICE_FIELD = {
    'dry_clean': 'dryClean', 'DRY_CLEAN': 'dryClean', 'dry_cleaning': 'dryClean',
    'premium_dry_clean': 'dryClean',
    'steam_press': 'steamPress', 'STEAM_PRESS': 'steamPress',
    'premium_steam_press': 'steamPress',
    'starch': 'starch', 'STARCHING': 'starch', 'starching': 'starch',
    'alteration': 'alteration'
  };

  const getTenantUnitPrice = (itemType, service) => {
    if (!tenantPrices.length) return null;
    const priceField = SERVICE_TO_PRICE_FIELD[service];
    if (!priceField) return null;
    // Normalise itemType ('mens_shirt' -> 'shirt') for garment name lookup
    const garmentBase = itemType.replace(/^(mens?_|womens?_|kids?_|household_)/, '').replace(/_/g, ' ');
    const record = tenantPrices.find(p => p.garment.toLowerCase() === garmentBase.toLowerCase());
    return record && typeof record[priceField] === 'number' && record[priceField] > 0
      ? record[priceField]
      : null;
  };

  const orderItems = [];
  let totalAmount = 0;

  for (const item of items) {
    const pricing = calculateItemPrice(item.itemType, item.service, item.category, isExpress);
    // Use tenant-configured price when available, otherwise fall back to hardcoded table
    const tenantBase = getTenantUnitPrice(item.itemType, item.service);
    const unitPrice = tenantBase !== null
      ? Math.round(tenantBase * (pricing.categoryMultiplier || 1) * (pricing.expressMultiplier || 1))
      : pricing.unitPrice;
    const itemTotal = unitPrice * item.quantity;
    totalAmount += itemTotal;

    orderItems.push({
      itemType: item.itemType,
      service: item.service,
      category: item.category,
      quantity: item.quantity,
      basePrice: tenantBase !== null ? tenantBase : pricing.basePrice,
      serviceMultiplier: pricing.serviceMultiplier,
      categoryMultiplier: pricing.categoryMultiplier,
      expressMultiplier: pricing.expressMultiplier,
      unitPrice,
      totalPrice: itemTotal,
      specialInstructions: item.specialInstructions || ''
    });
  }

  // Delivery charge: prefer distance-based calculation, fall back to branch serviceArea charge
  let deliveryCharge = 0;

  if (needsDeliveryAddress || needsPickupAddress) {
    deliveryCharge = 30; // default delivery charge
    if (deliveryDetails && typeof deliveryDetails.deliveryCharge === 'number') {
      deliveryCharge = Math.max(0, Math.min(500, deliveryDetails.deliveryCharge));
    } else if (pickupAddress && branch.serviceAreas) {
      const serviceArea = branch.serviceAreas.find(area => area.pincode === pickupAddress.pincode);
      if (serviceArea) {
        deliveryCharge = serviceArea.deliveryCharge;
      }
    }
  }

  let serviceTypeDiscount = 0;
  if (serviceType === 'self_drop_self_pickup') {
    serviceTypeDiscount = Math.min(50, deliveryCharge); // Save up to ₹50
    deliveryCharge = 0; // No delivery charge
  } else if (serviceType === 'self_drop_home_delivery' || serviceType === 'home_pickup_self_pickup') {
    serviceTypeDiscount = Math.min(25, deliveryCharge * 0.5); // Save up to ₹25
    deliveryCharge = Math.max(0, deliveryCharge - serviceTypeDiscount);
  }

  const Discount = require('../../models/Discount');
  let automaticDiscount = 0;
  let appliedDiscounts = [];
  let discounts = [];
  // Always derive tenancy from the resolved branch — never trust client-supplied body param alone
  const orderTenancy = branch.tenancy || req.tenancyId || req.user?.tenancy;

  if (orderTenancy) {
    discounts = await Discount.find({
      tenancy: orderTenancy,
      isActive: true
    }).sort({ priority: -1 });

    const tempOrder = {
      totalAmount,
      items: orderItems,
      customer: req.user._id
    };

    for (const discount of discounts) {
      if (discount.canApplyToOrder(tempOrder, req.user)) {
        for (const rule of discount.rules) {
          const ruleCheck = discount.checkRule(rule, tempOrder, req.user);

          if (ruleCheck) {
            const discountAmount = discount.calculateDiscount(tempOrder, rule);

            appliedDiscounts.push({
              discountId: discount._id,
              name: discount.name,
              type: rule.type,
              amount: discountAmount,
              description: discount.description,
              canStackWithOtherDiscounts: !!discount.canStackWithOtherDiscounts
            });

            automaticDiscount += discountAmount;

            // If discount doesn't stack with others, stop processing rules for this discount
            if (!discount.canStackWithOtherDiscounts) {
              break;
            }
          }
        }

        // If we applied a non-stacking discount, stop checking other discounts too
        const lastApplied = appliedDiscounts[appliedDiscounts.length - 1];
        if (lastApplied && !lastApplied.canStackWithOtherDiscounts) {
          break;
        }
      }
    }
  }

  // Apply campaign benefits
  let campaignDiscount = 0;
  let appliedCampaign = null;

  if (orderTenancy) {
    try {
      const Campaign = require('../../models/Campaign');
      const activeCampaigns = await Campaign.findActiveCampaigns(orderTenancy, 'ORDER_CHECKOUT');

      if (activeCampaigns.length > 0) {
        const userWithStats = await User.findById(req.user._id).select('orderCount totalSpent createdAt');

        for (const campaign of activeCampaigns) {
          const isEligible = campaign.isUserEligible(userWithStats, { total: totalAmount });
          if (!isEligible) continue;

          if (appliedDiscounts.length > 0 && !campaign.stacking.allowStackingWithDiscounts) {
            continue;
          }

          const benefit = campaign.calculateBenefit({ total: totalAmount });
          if (benefit > 0) {
            appliedCampaign = {
              campaignId: campaign._id,
              name: campaign.name,
              description: campaign.description,
              benefit: benefit,
              stacking: campaign.stacking,
              promotions: campaign.promotions.map(p => ({
                type: p.type,
                promotionId: p.promotionId
              }))
            };
            campaignDiscount = benefit;
            break;
          }
        }
      }
    } catch (error) {
      console.error('[Order] Campaign evaluation error:', error.message);
    }
  }

  // Apply coupon discount if provided
  let couponDiscount = 0;
  let appliedCoupon = null;

  if (couponCode && orderTenancy) {
    const coupon = await Coupon.findValidCoupon(orderTenancy, couponCode);
    if (coupon) {
      const canUse = await coupon.canBeUsedBy(req.user._id, totalAmount);
      if (canUse.valid) {
        // Check first order only
        let isEligible = true;
        if (coupon.firstOrderOnly) {
          const existingOrders = await Order.countDocuments({
            customer: req.user._id,
            tenancy: orderTenancy,
            status: { $ne: 'cancelled' }
          });
          if (existingOrders > 0) isEligible = false;
        }

        // Check if coupon can stack with automatic discounts
        let canApplyCoupon = true;
        if (appliedDiscounts.length > 0) {
          // Check if any applied discount doesn't allow stacking with coupons
          const hasNonStackingDiscount = appliedDiscounts.some(d => {
            const discount = discounts.find(disc => disc._id.toString() === d.discountId.toString());
            return discount && !discount.canStackWithCoupons;
          });
          if (hasNonStackingDiscount) {
            canApplyCoupon = false;
            // coupon blocked by non-stacking discount
          }
        }

        // Check if coupon can stack with campaign
        if (appliedCampaign && !appliedCampaign.stacking?.allowStackingWithCoupons) {
          canApplyCoupon = false;
          // coupon blocked by campaign stacking rule
        }

        if (isEligible && canApplyCoupon) {
          couponDiscount = coupon.calculateDiscount(totalAmount);
          appliedCoupon = coupon;
        }
      }
    }
  }

  const pricing = calculateOrderTotal(items, deliveryCharge, serviceTypeDiscount + automaticDiscount + campaignDiscount + couponDiscount, 0.18); // 18% tax

  // Add discount info to pricing
  if (automaticDiscount > 0) {
    pricing.automaticDiscount = Math.round(automaticDiscount);
    pricing.appliedDiscounts = appliedDiscounts;
  }

  // Add campaign info to pricing
  if (appliedCampaign) {
    pricing.campaignDiscount = Math.round(campaignDiscount);
    pricing.appliedCampaign = appliedCampaign;
  }

  // Add coupon info to pricing
  if (appliedCoupon) {
    pricing.couponCode = appliedCoupon.code;
    pricing.couponDiscount = Math.round(couponDiscount);
  }

  // Generate order number: ORD + YYMMDD + 4-digit atomic counter (race-condition-safe)
  const today = new Date();
  const year = today.getFullYear().toString().slice(-2);
  const month = (today.getMonth() + 1).toString().padStart(2, '0');
  const day = today.getDate().toString().padStart(2, '0');
  const dateStr = year + month + day;

  const DailyCounter = require('../../models/DailyCounter');
  const counterKey = `ORD_${dateStr}_${orderTenancy}`;
  const seq = await DailyCounter.nextSeq(counterKey);

  const orderNumber = `ORD${dateStr}${String(seq).padStart(4, '0')}`;

  // Create order
  const order = await Order.create({
    tenancy: orderTenancy, // Use branch's tenancy if no other tenancy available
    orderNumber,
    customer: req.user._id,
    branch: branch._id,
    serviceType: serviceType || 'full_service',
    pickupAddress: pickupAddress ? {
      name: pickupAddress.name,
      phone: pickupAddress.phone,
      addressLine1: pickupAddress.addressLine1,
      addressLine2: pickupAddress.addressLine2,
      landmark: pickupAddress.landmark,
      city: pickupAddress.city,
      pincode: pickupAddress.pincode
    } : null,
    deliveryAddress: deliveryAddress ? {
      name: deliveryAddress.name,
      phone: deliveryAddress.phone,
      addressLine1: deliveryAddress.addressLine1,
      addressLine2: deliveryAddress.addressLine2,
      landmark: deliveryAddress.landmark,
      city: deliveryAddress.city,
      pincode: deliveryAddress.pincode
    } : null,
    pickupDate: new Date(pickupDate),
    pickupTimeSlot,
    estimatedDeliveryDate: calculateDeliveryDate(pickupDate, isExpress),
    pricing,
    paymentMethod,
    isExpress,
    isVIPOrder: customer.isVIP,
    specialInstructions,
    // Save distance-based delivery details if provided
    deliveryDetails: deliveryDetails ? {
      distance: deliveryDetails.distance,
      deliveryCharge: deliveryDetails.deliveryCharge,
      isFallbackPricing: deliveryDetails.isFallbackPricing || false,
      calculatedAt: new Date()
    } : undefined,
    statusHistory: [{
      status: ORDER_STATUS.PLACED,
      updatedBy: req.user._id,
      updatedAt: new Date(),
      notes: 'Order placed by customer'
    }]
  });

  // Create order items — on failure, clean up the order and any partial items
  const createdItems = [];
  try {
    for (const itemData of orderItems) {
      const orderItem = await OrderItem.create({
        order: order._id,
        ...itemData
      });
      createdItems.push(orderItem);
    }
  } catch (itemErr) {
    // Rollback: delete partial items and the order itself to prevent orphaned records
    if (createdItems.length > 0) {
      await OrderItem.deleteMany({ _id: { $in: createdItems.map(i => i._id) } });
    }
    await Order.deleteOne({ _id: order._id });
    throw itemErr; // re-throw so asyncHandler returns 500
  }

  // Update order with item references
  order.items = createdItems.map(item => item._id);
  await order.save();

  // Record coupon usage if applied
  if (appliedCoupon) {
    await appliedCoupon.recordUsage(req.user._id, order._id, couponDiscount);
  }

  // Record automatic discount usage if applied
  if (appliedDiscounts.length > 0) {
    const Discount = require('../../models/Discount');
    for (const appliedDiscount of appliedDiscounts) {
      try {
        const discount = await Discount.findById(appliedDiscount.discountId);
        if (discount) {
          await discount.recordUsage(order, appliedDiscount.amount);
        }
      } catch (error) {
        console.error('Error recording discount usage:', error);
      }
    }
  }

  // Record campaign usage if applied
  if (appliedCampaign) {
    try {
      const Campaign = require('../../models/Campaign');
      const campaign = await Campaign.findById(appliedCampaign.campaignId);
      if (campaign) {
        // Update campaign usage stats
        campaign.limits.usedCount += 1;
        campaign.budget.spentAmount += campaignDiscount;
        campaign.analytics.conversions += 1;
        campaign.analytics.totalSavings += campaignDiscount;
        campaign.analytics.totalRevenue += pricing.total;
        campaign.analytics.uniqueUsers = await Order.distinct('customer', {
          'pricing.appliedCampaign.campaignId': campaign._id
        }).then(users => users.length);

        await campaign.save();
      }
    } catch (error) {
      console.error('Error recording campaign usage:', error);
    }
  }

  // Update customer stats — use atomic $inc to avoid race conditions and undefined field issues
  await User.updateOne(
    { _id: customer._id },
    {
      $inc: {
        totalOrders: 1,
        rewardPoints: customer.isVIP ? Math.floor(pricing.total / 100) : 0
      }
    }
  );
  const pointsEarned = customer.isVIP ? Math.floor(pricing.total / 100) : 0;

  // Notify customer about reward points earned
  if (pointsEarned > 0) {
    try {
      await NotificationService.notifyRewardPoints(req.user._id, pointsEarned, `Earned on order ${order.orderNumber}`, orderTenancy);
    } catch (error) {
      console.log('Failed to send reward points notification:', error.message);
    }
  }

  // Populate order for response
  const populatedOrder = await Order.findById(order._id)
    .populate('items')
    .populate('branch', 'name code')
    .populate('customer', 'name email phone');

  // Create notification for customer
  try {
    await NotificationService.notifyOrderPlaced(req.user._id, order, orderTenancy);

    // Trigger Automation Rules — fire-and-forget so response isn't delayed
    const automationTriggers = require('../../services/automationTriggers');
    const context = automationTriggers.createContext(req);
    automationTriggers.triggerOrderPlaced(populatedOrder, context).catch(err =>
      console.error('[Automation] triggerOrderPlaced failed for order', order.orderNumber, ':', err.message)
    );
  } catch (error) {
    console.log('Failed to create notification/automation:', error.message);
  }

  // Notify all admins in this tenancy about new order
  try {
    const User = require('../../models/User');
    const relayService = require('../../services/relayService');

    const admins = await User.find({
      tenancy: orderTenancy,
      role: 'admin',
      isActive: true
    }).select('_id');

    for (const admin of admins) {
      await NotificationService.notifyAdminNewOrder(admin._id, populatedOrder, orderTenancy);
    }
  } catch (error) {
    console.log('Failed to notify admins:', error.message);
  }

  // Notify branch admin if order is assigned to a branch
  if (order.branch) {
    try {
      const User = require('../../models/User');
      const branchAdmins = await User.find({
        tenancy: orderTenancy,
        role: 'branch_admin',
        assignedBranch: order.branch,
        isActive: true
      }).select('_id');

      for (const branchAdmin of branchAdmins) {
        await NotificationService.notifyBranchAdminNewOrder(branchAdmin._id, populatedOrder, orderTenancy);
      }
    } catch (error) {
      console.log('Failed to notify branch admins:', error.message);
    }
  }

  // Notify all SuperAdmins about new order (P4 - informational)
  try {
    await NotificationService.notifyAllSuperAdmins({
      type: NOTIFICATION_TYPES.ORDER_PLACED,
      title: 'New Order Placed',
      message: `New order ${order.orderNumber} placed in ${populatedOrder.branch?.name || 'tenant'}`,
      icon: 'shopping-bag',
      severity: 'info',
      priority: 'P4',
      data: {
        orderId: order._id,
        orderNumber: order.orderNumber,
        customerName: customer.name,
        totalAmount: pricing.total,
        tenancyId: orderTenancy,
        link: `/tenancies/${orderTenancy}`
      }
    });
  } catch (error) {
    console.log('Failed to notify superadmins:', error.message);
  }

  // Send order confirmation email to customer (ASYNC - non-blocking)
  try {
    const emailOptions = emailTemplates.orderConfirmation(populatedOrder, customer, createdItems);
    // Fire-and-forget: User doesn't wait for email
    sendEmailAsync(emailOptions);
  } catch (error) {
    console.log('⚠️ Email queuing error:', error.message);
  }

  sendSuccess(res, { order: populatedOrder }, 'Order created successfully', 201);
});

// @desc    Get customer orders
// @route   GET /api/customer/orders
// @access  Private (Customer)
const getOrders = asyncHandler(async (req, res) => {
  const { page = 1, limit = 10, status, tenancyId } = req.query;
  const { skip, limit: limitNum, page: pageNum } = getPagination(page, limit);

  const query = { customer: req.user._id };
  if (status) {
    query.status = status;
  }

  // Filter by tenancy if provided (for tenant-specific dashboard)
  if (tenancyId) {
    query.tenancy = tenancyId;
  }

  const total = await Order.countDocuments(query);
  const orders = await Order.find(query)
    .populate('branch', 'name code tenancy')
    .populate('items')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limitNum);

  const response = formatPaginationResponse(orders, total, pageNum, limitNum);
  sendSuccess(res, response, 'Orders retrieved successfully');
});

// @desc    Get order by ID
// @route   GET /api/customer/orders/:orderId
// @access  Private (Customer)
const getOrderById = asyncHandler(async (req, res) => {
  const { orderId } = req.params;

  const order = await Order.findOne({
    _id: orderId,
    customer: req.user._id
  })
    .populate('branch', 'name code address contact tenancy')
    .populate('items')
    .populate('logisticsPartner', 'companyName contactPerson')
    .populate('statusHistory.updatedBy', 'name role');

  if (!order) {
    return sendError(res, 'ORDER_NOT_FOUND', 'Order not found', 404);
  }

  sendSuccess(res, { order }, 'Order retrieved successfully');
});

// @desc    Get order tracking
// @route   GET /api/customer/orders/:orderId/tracking
// @access  Private (Customer)
const getOrderTracking = asyncHandler(async (req, res) => {
  const { orderId } = req.params;

  const order = await Order.findOne({
    _id: orderId,
    customer: req.user._id
  })
    .select('orderNumber status statusHistory estimatedDeliveryDate actualDeliveryDate')
    .populate('statusHistory.updatedBy', 'name role');

  if (!order) {
    return sendError(res, 'ORDER_NOT_FOUND', 'Order not found', 404);
  }

  sendSuccess(res, {
    orderNumber: order.orderNumber,
    currentStatus: order.status,
    statusHistory: order.statusHistory,
    estimatedDeliveryDate: order.estimatedDeliveryDate,
    actualDeliveryDate: order.actualDeliveryDate
  }, 'Order tracking retrieved successfully');
});

// @desc    Cancel order
// @route   PUT /api/customer/orders/:orderId/cancel
// @access  Private (Customer)
const cancelOrder = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const { reason } = req.body;

  const order = await Order.findOne({
    _id: orderId,
    customer: req.user._id
  });

  if (!order) {
    return sendError(res, 'ORDER_NOT_FOUND', 'Order not found', 404);
  }

  if (!order.canBeCancelled()) {
    return sendError(res, 'CANNOT_CANCEL', 'Order cannot be cancelled at this stage', 400);
  }

  // Update order status
  await order.updateStatus(ORDER_STATUS.CANCELLED, req.user._id, reason || 'Cancelled by customer');

  order.isCancelled = true;
  order.cancellationReason = reason || 'Cancelled by customer';
  order.cancelledBy = req.user._id;
  order.cancelledAt = new Date();

  await order.save();

  sendSuccess(res, { order }, 'Order cancelled successfully');
});

// @desc    Rate order
// @route   PUT /api/customer/orders/:orderId/rate
// @access  Private (Customer)
const rateOrder = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const { score, feedback } = req.body;

  const order = await Order.findOne({
    _id: orderId,
    customer: req.user._id,
    status: ORDER_STATUS.DELIVERED
  });

  if (!order) {
    return sendError(res, 'ORDER_NOT_FOUND', 'Order not found or not delivered yet', 404);
  }

  if (order.rating.score) {
    return sendError(res, 'ALREADY_RATED', 'Order has already been rated', 400);
  }

  order.rating = {
    score,
    feedback: feedback || '',
    ratedAt: new Date()
  };

  await order.save();

  sendSuccess(res, { rating: order.rating }, 'Order rated successfully');
});

// @desc    Reorder (duplicate previous order)
// @route   POST /api/customer/orders/:orderId/reorder
// @access  Private (Customer)
const reorder = asyncHandler(async (req, res) => {
  const { orderId } = req.params;

  const originalOrder = await Order.findOne({
    _id: orderId,
    customer: req.user._id
  }).populate('items');

  if (!originalOrder) {
    return sendError(res, 'ORDER_NOT_FOUND', 'Original order not found', 404);
  }

  // Create reorder data
  const reorderData = {
    items: originalOrder.items.map(item => ({
      itemType: item.itemType,
      service: item.service,
      category: item.category,
      quantity: item.quantity,
      specialInstructions: item.specialInstructions
    })),
    pickupAddressId: null, // Will need to be provided by frontend
    deliveryAddressId: null, // Will need to be provided by frontend
    pickupDate: new Date(Date.now() + 24 * 60 * 60 * 1000), // Tomorrow
    pickupTimeSlot: '09:00-11:00', // Default slot
    paymentMethod: originalOrder.paymentMethod,
    isExpress: originalOrder.isExpress,
    specialInstructions: originalOrder.specialInstructions
  };

  sendSuccess(res, { reorderData }, 'Reorder data prepared successfully');
});

module.exports = {
  createOrder,
  getOrders,
  getOrderById,
  getOrderTracking,
  cancelOrder,
  rateOrder,
  reorder
};