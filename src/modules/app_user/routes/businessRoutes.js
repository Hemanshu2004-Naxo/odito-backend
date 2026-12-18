import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { 
  searchBusiness, 
  getBusinessDetails, 
  healthCheck,
  extractFromWebsite
} from '../controller/businessController.js';

const router = express.Router();

// Each call can cost a paid Google Places request or a page crawl. These routes already need a login (the routers mounted on
// /app_user before this one check it), so the limit is per user.
const limiter = (max, windowMs) => rateLimit({
  windowMs,
  limit: max,
  keyGenerator: (req) => String(req.user?._id || req.user?.id || ipKeyGenerator(req.ip)),
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({
    success: false,
    code: 'RATE_LIMIT_EXCEEDED',
    message: 'Too many requests. Please wait a moment and try again.'
  })
});
const placesLimiter = limiter(30, 60 * 1000);
const extractLimiter = limiter(20, 15 * 60 * 1000);

/**
 * POST /api/app_user/business/search
 * Search for businesses using Google Places API
 * Body: { businessName: string, businessLocation: string }
 */
router.post('/business/search', placesLimiter, searchBusiness);

/**
 * POST /api/app_user/business/extract-from-website
 * Extract business data from a website URL (manual fallback flow)
 * Body: { url: string }
 */
router.post('/business/extract-from-website', extractLimiter, extractFromWebsite);

/**
 * GET /api/app_user/business/details/:placeId
 * Get detailed information about a specific business
 * Params: placeId
 */
router.get('/business/details/:placeId', placesLimiter, getBusinessDetails);

/**
 * GET /api/app_user/business/health
 * Health check endpoint for business service
 */
router.get('/business/health', healthCheck);

export default router;
