import { Router, type Request, type Response } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import { newsletterLimiter } from '../middleware/rateLimit';
import { idParams, validate } from '../middleware/validate';
import { recordAudit } from '../services/audit.service';
import * as nl from '../services/newsletter.service';
import { sendSuccess } from '../utils/response';
import { localizeMessage, requestLang } from '../utils/i18n';
import {
  campaignSchema,
  confirmSchema,
  subscribeSchema,
  subscriberListQuery,
  testEmailSchema,
  unsubscribeSchema,
  updateCampaignSchema,
} from '../validators/insights.validator';

const router = Router();
const id = (req: Request) => String(req.params.id);

/* ---- Public ---- */
router.get('/consent', (req, res) => sendSuccess(res, { text: localizeMessage(nl.NEWSLETTER_CONSENT_TEXT, requestLang(req)) }));
router.post('/subscribe', newsletterLimiter, validate({ body: subscribeSchema }), async (req: Request, res: Response) => {
  if (req.body.company) return sendSuccess(res, { status: 'confirmation_sent', emailAvailable: true }); // honeypot
  sendSuccess(res, await nl.subscribe(req.body, req.ip || ''));
});
router.post('/confirm', newsletterLimiter, validate({ body: confirmSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await nl.confirm(req.body.token));
});
router.post('/unsubscribe', newsletterLimiter, validate({ body: unsubscribeSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await nl.unsubscribe(req.body.u, req.body.s));
});
/** RFC 8058 one-click unsubscribe (mail clients POST here directly). */
router.post('/unsubscribe/one-click', validate({ query: unsubscribeSchema }), async (req: Request, res: Response) => {
  await nl.unsubscribe(req.validatedQuery.u, req.validatedQuery.s);
  res.status(200).type('text/plain').send('Unsubscribed');
});

/* ---- Dashboard ---- */
const staff = [requireAuth, requirePermission('newsletter.manage')];
router.get('/stats', ...staff, async (_req, res) => sendSuccess(res, await nl.newsletterStats()));
router.get('/subscribers', ...staff, validate({ query: subscriberListQuery }), async (req: Request, res: Response) => {
  const { items, meta, counts } = await nl.listSubscribers(req.validatedQuery || {});
  sendSuccess(res, items, 200, { pagination: meta, counts });
});
router.get('/subscribers/export', ...staff, async (req: Request, res: Response) => {
  const status = ['pending', 'active', 'unsubscribed'].includes(String(req.query.status)) ? (req.query.status as any) : undefined;
  await recordAudit(req, 'newsletter.export', 'NewsletterSubscriber', '', { status: status || 'all' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="subscribers-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(await nl.exportSubscribersCsv(status));
});
router.delete('/subscribers/:id', ...staff, validate({ params: idParams }), async (req: Request, res: Response) => {
  await nl.deleteSubscriber(id(req));
  await recordAudit(req, 'newsletter.subscriber_delete', 'NewsletterSubscriber', id(req));
  sendSuccess(res, { deleted: true });
});
router.get('/audience', ...staff, async (req: Request, res: Response) => {
  const cats = String(req.query.categories || '').split(',').filter((c) => /^[a-f\d]{24}$/i.test(c));
  sendSuccess(res, { count: await nl.audienceSize(cats) });
});

router.get('/campaigns', ...staff, async (_req, res) => sendSuccess(res, await nl.listCampaigns()));
router.post('/campaigns', ...staff, validate({ body: campaignSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await nl.createCampaign(req.body, req.user!.id), 201);
});
router.get('/campaigns/:id', ...staff, validate({ params: idParams }), async (req: Request, res: Response) => sendSuccess(res, await nl.getCampaign(id(req))));
router.put('/campaigns/:id', ...staff, validate({ params: idParams, body: updateCampaignSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await nl.updateCampaign(id(req), req.body));
});
router.delete('/campaigns/:id', ...staff, validate({ params: idParams }), async (req: Request, res: Response) => {
  await nl.deleteCampaign(id(req));
  sendSuccess(res, { deleted: true });
});
router.get('/campaigns/:id/preview', ...staff, validate({ params: idParams }), async (req: Request, res: Response) => {
  sendSuccess(res, await nl.previewCampaign(id(req)));
});
router.post('/campaigns/:id/test', ...staff, newsletterLimiter, validate({ params: idParams, body: testEmailSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await nl.sendTest(id(req), req.body.to));
});
router.post('/campaigns/:id/send', ...staff, validate({ params: idParams }), async (req: Request, res: Response) => {
  const campaign = await nl.sendCampaign(id(req), req.user!.id);
  await recordAudit(req, 'newsletter.send', 'NewsletterCampaign', id(req), { recipients: campaign.stats?.recipients });
  sendSuccess(res, campaign);
});

export default router;
