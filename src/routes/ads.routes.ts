import { Router, type Request, type Response } from 'express';
import { env } from '../config/env';
import { requireAuth, requirePermission } from '../middleware/auth';
import { adEventLimiter } from '../middleware/rateLimit';
import { idParams, validate } from '../middleware/validate';
import { recordAudit } from '../services/audit.service';
import * as ads from '../services/ads.service';
import { istDay } from '../services/analytics.service';
import { buildPaginationMeta, sendSuccess } from '../utils/response';
import {
  adSettingsSchema,
  assignSchema,
  campaignListQuery,
  clickQuery,
  createCampaignSchema,
  impressionSchema,
  placementParams,
  reportQuery,
  updateCampaignSchema,
  updatePlacementSchema,
  demoKeyParams,
} from '../validators/ads.validator';

const router = Router();
const uid = (req: Request) => String(req.user?.id);

/* ---------------- Public (website) ---------------- */

/** Ads for every enabled placement. Short cache: the website re-fetches at most every 30 s. */
router.get('/serve', async (_req: Request, res: Response) => {
  res.set('Cache-Control', 'public, max-age=15');
  sendSuccess(res, await ads.servePayload());
});

router.get('/demo/:key', validate({ params: demoKeyParams }), async (req: Request, res: Response) => {
  res.set({ 'Cache-Control': 'public, max-age=60', 'X-Robots-Tag': 'noindex' });
  sendSuccess(res, await ads.demoLanding(String(req.params.key)));
});

router.get('/ads-txt', async (_req: Request, res: Response) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.type('text/plain').send(await ads.adsTxt());
});

router.post('/impression', adEventLimiter, validate({ body: impressionSchema }), async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, await ads.recordImpression(req, req.body.ad, req.body.placement));
});

/** Click tracking redirect. Only ever redirects to the destination stored on the campaign (no open redirect). */
router.get('/click/:id', adEventLimiter, validate({ params: idParams, query: clickQuery }), async (req: Request, res: Response) => {
  const target = await ads.recordClick(req, String(req.params.id), req.validatedQuery.p);
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'origin' });
  res.redirect(302, target || env.frontendOrigins[0] || '/');
});

/* ---------------- Dashboard ---------------- */

const view = [requireAuth, requirePermission('ads.view')];
const manage = [requireAuth, requirePermission('ads.manage')];

router.get('/admin/overview', ...view, async (_req, res) => sendSuccess(res, await ads.overview()));

router.get('/admin/campaigns', ...view, validate({ query: campaignListQuery }), async (req: Request, res: Response) => {
  const q = req.validatedQuery;
  const page = q.page || 1;
  const limit = q.limit || 20;
  const { items, total } = await ads.listCampaigns({ ...q, page, limit });
  sendSuccess(res, items, 200, { pagination: buildPaginationMeta(page, limit, total) });
});

router.get('/admin/campaigns/:id', ...view, validate({ params: idParams }), async (req: Request, res: Response) => {
  sendSuccess(res, await ads.getCampaign(String(req.params.id)));
});

router.post('/admin/campaigns', ...manage, validate({ body: createCampaignSchema }), async (req: Request, res: Response) => {
  const ad = await ads.createCampaign(req.body, uid(req));
  await recordAudit(req, 'ads.campaign.create', 'Advertisement', String(ad._id), { campaignName: ad.campaignName, status: ad.status });
  sendSuccess(res, ad, 201);
});

router.put('/admin/campaigns/:id', ...manage, validate({ params: idParams, body: updateCampaignSchema }), async (req: Request, res: Response) => {
  const ad = await ads.updateCampaign(String(req.params.id), req.body, uid(req));
  await recordAudit(req, 'ads.campaign.update', 'Advertisement', String(ad._id), { campaignName: ad.campaignName, fields: Object.keys(req.body) });
  sendSuccess(res, ad);
});

for (const [action, status] of [['pause', 'paused'], ['resume', 'active']] as const) {
  router.post(`/admin/campaigns/:id/${action}`, ...manage, validate({ params: idParams }), async (req: Request, res: Response) => {
    const ad = await ads.setCampaignStatus(String(req.params.id), status, uid(req));
    await recordAudit(req, `ads.campaign.${action}`, 'Advertisement', String(ad._id), { campaignName: ad.campaignName });
    sendSuccess(res, ad);
  });
}

router.delete('/admin/campaigns/:id', ...manage, validate({ params: idParams }), async (req: Request, res: Response) => {
  const ad = await ads.deleteCampaign(String(req.params.id));
  await recordAudit(req, 'ads.campaign.delete', 'Advertisement', String(ad._id), { campaignName: ad.campaignName, advertiser: ad.advertiser });
  sendSuccess(res, { deleted: true });
});

router.get('/admin/placements', ...view, async (_req, res) => sendSuccess(res, await ads.listPlacements()));

router.put('/admin/placements/:key', ...manage, validate({ params: placementParams, body: updatePlacementSchema }), async (req: Request, res: Response) => {
  const p = await ads.updatePlacement(String(req.params.key), req.body);
  await recordAudit(req, 'ads.placement.update', 'AdPlacement', p.key, req.body);
  sendSuccess(res, p);
});

router.post('/admin/placements/:key/assign', ...manage, validate({ params: placementParams, body: assignSchema }), async (req: Request, res: Response) => {
  const ad = await ads.assignPlacement(String(req.params.key), req.body.adId, req.body.assign, uid(req));
  await recordAudit(req, req.body.assign ? 'ads.placement.assign' : 'ads.placement.unassign', 'Advertisement', String(ad._id), { placement: req.params.key });
  sendSuccess(res, ad);
});

router.get('/admin/settings', ...view, async (_req, res) => sendSuccess(res, await ads.getSettingsForAdmin()));

router.put('/admin/settings', ...manage, validate({ body: adSettingsSchema }), async (req: Request, res: Response) => {
  const s = await ads.updateAdSettings(req.body, uid(req));
  await recordAudit(req, 'ads.settings.update', 'AdSettings', 'default', { fields: Object.keys(req.body), adsenseEnabled: s.adsenseEnabled });
  sendSuccess(res, s);
});

router.get('/admin/reports', ...view, validate({ query: reportQuery }), async (req: Request, res: Response) => {
  const q = req.validatedQuery;
  const to = q.to || istDay();
  const from = q.from || istDay(new Date(Date.now() - 29 * 86_400_000));
  const r = await ads.report(from <= to ? from : to, from <= to ? to : from, q.ad, q.kind || 'all');
  if (q.format === 'csv') {
    res.set('Content-Disposition', `attachment; filename="ads-report-${r.from}-to-${r.to}.csv"`);
    return res.type('text/csv; charset=utf-8').send(ads.reportCsv(r));
  }
  sendSuccess(res, r);
});

export default router;
