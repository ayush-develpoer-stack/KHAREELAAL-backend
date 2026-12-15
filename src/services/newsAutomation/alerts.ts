import { AutomationCounterModel } from '../../models';
import { logger } from '../../utils/logger';
import { notifyPermission } from '../notification.service';
import { getAutomationSettings, istDay } from './settings';

/**
 * In-app alerts for automation managers (existing notification bell), de-duplicated so the same
 * problem raises at most one alert per key per IST day. Messages never contain credentials or URLs
 * with query strings.
 */
export async function raiseAlert(key: string, title: string, message: string) {
  try {
    const settings = await getAutomationSettings();
    if (!settings.alertsEnabled) return false;
    const counterKey = `alert:${istDay()}:${key}`.slice(0, 200);
    try {
      // The unique key makes "first one wins" atomic across instances.
      await AutomationCounterModel.create({ key: counterKey, count: 1 });
    } catch (err: any) {
      if (err?.code === 11000) return false;
      throw err;
    }
    logger.warn(`News automation alert: ${title} — ${message}`);
    await notifyPermission('automation.manage', { type: 'automation_alert', title: title.slice(0, 200), message: message.slice(0, 1000), link: '/automation/logs' });
    return true;
  } catch (err) {
    logger.error('News automation: raising an alert failed', err);
    return false;
  }
}
