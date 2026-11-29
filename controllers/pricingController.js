  // backend/controllers/pricingController.js
const PricingConfig = require('../models/PricingConfig');
const { getActivePricingConfig, DEFAULT_MATRIX } = require('../services/pricingService');
const { getIO } = require('../socket');
const { logAppEvent } = require('../utils/serviceLogger');

const getPricing = async (req, res, next) => {
  try {
    const config = await getActivePricingConfig();
    res.json(config);
  } catch (error) {
    next(error);
  }
};

const updatePricingMatrix = async (req, res, next) => {
  try {
    const { matrix } = req.body;
    if (!matrix) {
      return res.status(400).json({ error: 'Matrix payload is required' });
    }

    let config = await getActivePricingConfig();
    const cleanedMatrix = { ...matrix };
    if (cleanedMatrix.GTA6_Launch) {
      if (!cleanedMatrix['GTA 6']) {
        cleanedMatrix['GTA 6'] = cleanedMatrix.GTA6_Launch;
      }
      delete cleanedMatrix.GTA6_Launch;
    }
    config.matrix = cleanedMatrix;
    config.markModified('matrix');
    config.updatedBy = req.user?._id;
    await config.save();

    getIO().emit('pricing_updated', config);

    logAppEvent({
      req,
      action: 'PRICING_MATRIX_UPDATED',
      category: 'pricing',
      severity: 'warning',
      title: 'Updated lounge pricing matrix rates',
      details: `Modes configured: ${Object.keys(cleanedMatrix).join(', ')}`,
      targetModel: 'PricingConfig',
      metadata: { matrix: cleanedMatrix },
    });

    res.json({ message: 'Pricing rates updated successfully', config });
  } catch (error) {
    next(error);
  }
};

const createOffer = async (req, res, next) => {
  try {
    const offerData = req.body;
    let config = await getActivePricingConfig();

    config.offers.push(offerData);
    config.updatedBy = req.user?._id;
    await config.save();

    getIO().emit('pricing_updated', config);

    logAppEvent({
      req,
      action: 'PRICING_OFFER_CREATED',
      category: 'pricing',
      severity: 'success',
      title: `Created pricing offer: "${offerData.title || 'Special Offer'}"`,
      details: `${offerData.discount || ''} · ${offerData.description || ''}`,
      targetModel: 'PricingConfig',
      metadata: { offer: offerData },
    });

    res.status(201).json({ message: 'Offer created successfully', config });
  } catch (error) {
    next(error);
  }
};

const updateOffer = async (req, res, next) => {
  try {
    const { offerId } = req.params;
    let config = await getActivePricingConfig();

    const offer = config.offers.id(offerId);
    if (!offer) {
      return res.status(404).json({ error: 'Offer not found' });
    }

    Object.assign(offer, req.body);
    config.updatedBy = req.user?._id;
    await config.save();

    getIO().emit('pricing_updated', config);
    res.json({ message: 'Offer updated successfully', config });
  } catch (error) {
    next(error);
  }
};

const deleteOffer = async (req, res, next) => {
  try {
    const { offerId } = req.params;
    let config = await getActivePricingConfig();

    config.offers.pull(offerId);
    config.updatedBy = req.user?._id;
    await config.save();

    getIO().emit('pricing_updated', config);

    logAppEvent({
      req,
      action: 'PRICING_OFFER_DELETED',
      category: 'pricing',
      severity: 'danger',
      title: `Deleted promotional offer (${offerId})`,
      details: 'Removed offer from pricing configuration',
      targetId: String(offerId),
      targetModel: 'PricingConfig',
    });

    res.json({ message: 'Offer deleted successfully', config });
  } catch (error) {
    next(error);
  }
};


const resetPricingToDefaults = async (req, res, next) => {
  try {
    let config = await PricingConfig.findOne().sort({ updatedAt: -1 });
    if (!config) {
      config = new PricingConfig();
    }

    config.matrix = DEFAULT_MATRIX;
    config.offers = [];
    config.updatedBy = req.user?._id;
    await config.save();

    // Broadcast reset configuration live to all connected screens
    getIO().emit('pricing_updated', config);

    logAppEvent({
      req,
      action: 'PRICING_RESET_DEFAULTS',
      category: 'pricing',
      severity: 'danger',
      title: 'Reset entire pricing matrix and offers to system defaults',
      details: 'All custom rates and promotional offers were reset to factory defaults',
      targetModel: 'PricingConfig',
    });

    res.json({ message: 'Pricing matrix reset to default system rates', config });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getPricing,
  updatePricingMatrix,
  createOffer,
  updateOffer,
  deleteOffer,
  resetPricingToDefaults,
};