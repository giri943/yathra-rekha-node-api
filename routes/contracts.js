const express = require('express');
const { serverError, pageAndLimit, foreignReference } = require('../utils/requestGuards');
const router = express.Router();
const Contract = require('../models/Contract');
const Vehicle = require('../models/Vehicle');
const auth = require('../middleware/auth');
const { businessNow } = require('../utils/clock');
const { cleanAddress } = require('../utils/address');

// Get contracts page data (contracts + vehicles) in single call
router.get('/', auth, async (req, res) => {
  try {
    const { page, limit, offset } = pageAndLimit(req.query, 10);
    const active = req.query.active === 'true';
    const vehicleId = req.query.vehicleId;
    const status = req.query.status;
    
    // Build query filter
    const filter = { userId: req.user.id };
    if (active) {
      filter.contractEndDate = { $gt: businessNow() };
    }
    if (vehicleId) {
      filter.vehicleId = vehicleId;
    }
    
    // Handle status filter
    const now = businessNow();
    if (status === 'active') {
      filter.contractEndDate = { $gt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) };
    } else if (status === 'expiring') {
      filter.contractEndDate = { 
        $gt: now,
        $lte: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
      };
    } else if (status === 'expired') {
      filter.contractEndDate = { $lt: now };
    }
    
    // Execute all queries in parallel
    const [contracts, total, vehicles] = await Promise.all([
      Contract.find(filter)
        .populate('vehicleId')
        .sort({ createdAt: -1 })
        .skip(offset)
        .limit(limit),
      Contract.countDocuments(filter),
      Vehicle.find({ userId: req.user.id })
        .sort({ createdAt: -1 })
    ]);
    
    res.json({
      contracts,
      vehicles,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
        hasNext: page < Math.ceil(total / limit),
        hasPrev: page > 1
      }
    });
  } catch (error) {
    serverError(res, error, req);
  }
});

// Add new contract
router.post('/', auth, async (req, res) => {
  try {
    const { contractName, rate, vehicleId, averageDistance, contractEndDate, contactPhone } = req.body;
    const address = cleanAddress(req.body.address);
    if (address.error) return res.status(400).json({ message: address.error });

    // The vehicle must be this account's: a contract is shown with its
    // vehicle populated, which would reveal another owner's vehicle.
    const foreign = await foreignReference(req.user.id, [[Vehicle, vehicleId]]);
    if (foreign) return res.status(400).json({ message: foreign });

    const contract = new Contract({
      contractName,
      rate,
      vehicleId,
      averageDistance,
      contractEndDate,
      contactPhone,
      address: address.value || undefined,
      userId: req.user.id
    });

    await contract.save();
    const populatedContract = await Contract.findById(contract._id).populate('vehicleId');
    res.status(201).json(populatedContract);
  } catch (error) {
    res.status(400).json({ message: 'Error creating contract' });
  }
});

// Update contract
router.put('/:id', auth, async (req, res) => {
  try {
    const { contractName, rate, vehicleId, averageDistance, contractEndDate, contactPhone } = req.body;
    // Older app builds send no address: theirs is left as it was.
    const address = cleanAddress(req.body.address);
    if (address.error) return res.status(400).json({ message: address.error });

    const foreign = await foreignReference(req.user.id, [[Vehicle, vehicleId]]);
    if (foreign) return res.status(400).json({ message: foreign });

    const update = { contractName, rate, vehicleId, averageDistance, contractEndDate, contactPhone };
    if (address.value === null) update.$unset = { address: 1 };
    else if (address.value !== undefined) update.address = address.value;

    const contract = await Contract.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      update,
      { returnDocument: 'after' }
    ).populate('vehicleId');

    if (!contract) {
      return res.status(404).json({ message: 'Contract not found' });
    }

    res.json(contract);
  } catch (error) {
    res.status(400).json({ message: 'Error updating contract' });
  }
});

// Delete contract
router.delete('/:id', auth, async (req, res) => {
  try {
    const contract = await Contract.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    
    if (!contract) {
      return res.status(404).json({ message: 'Contract not found' });
    }

    res.json({ message: 'Contract deleted successfully' });
  } catch (error) {
    res.status(400).json({ message: 'Error deleting contract' });
  }
});

module.exports = router;