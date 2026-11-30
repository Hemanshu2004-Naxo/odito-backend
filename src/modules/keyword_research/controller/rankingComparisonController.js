import mongoose from 'mongoose';
import SeoProject from '../../app_user/model/SeoProject.js';
import { getRankingComparison } from '../service/rankingComparisonService.js';
import { REPORT_RANGES } from '../../dataforseo-api/seo_data/service/reportComparisonService.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/** GET /api/seo/rankings/:projectId/comparison?range=7d|30d|90d|12m - saved positions now vs. the start of the range (MongoDB only). */
export const getRankingComparisonController = async (req, res) => {
  const { projectId } = req.params;
  const userId = req.user?._id;
  const range = String(req.query.range ?? '');
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });
  if (!mongoose.Types.ObjectId.isValid(projectId)) return res.status(400).json({ success: false, message: 'Invalid projectId format' });
  if (!Object.hasOwn(REPORT_RANGES, range)) return res.status(400).json({ success: false, message: `range must be one of ${Object.keys(REPORT_RANGES).join(', ')}` });
  try {
    const owned = await SeoProject.exists({ _id: projectId, user_id: userId });
    if (!owned) return res.status(404).json({ success: false, message: 'Project not found' });
    return res.status(200).json({ success: true, data: await getRankingComparison({ projectId, userId, range }) });
  } catch (err) {
    LoggerUtil.error('Ranking comparison error', err);
    return res.status(500).json({ success: false, message: 'Internal server error while comparing rankings' });
  }
};
