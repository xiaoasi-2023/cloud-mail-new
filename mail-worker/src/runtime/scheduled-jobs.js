import analysisService from '../service/analysis-service';
import emailService from '../service/email-service';
import oauthService from '../service/oauth-service';
import userService from '../service/user-service';
import verifyRecordService from '../service/verify-record-service';

export async function runScheduledJob(cron, env) {
	const context = { env };

	if (cron === '*/30 * * * *') {
		await analysisService.refreshEchartsCache(context);
		return;
	}

	await verifyRecordService.clearRecord(context);
	await userService.resetDaySendCount(context);
	await emailService.completeReceiveAll(context);
	await oauthService.clearNoBindOathUser(context);
	await analysisService.refreshEchartsCache(context);
}

export function startLocalScheduler(env, options = {}) {
	const logger = options.logger || console;
	const analysisIntervalMs = options.analysisIntervalMs || 30 * 60 * 1000;
	const pollIntervalMs = options.pollIntervalMs || 60 * 1000;
	let lastDailyRun = '';
	let stopped = false;
	let runningAnalysis = false;
	let runningDaily = false;

	const invoke = async (cron, kind) => {
		const flag = kind === 'analysis' ? 'runningAnalysis' : 'runningDaily';
		if ((flag === 'runningAnalysis' && runningAnalysis) || (flag === 'runningDaily' && runningDaily)) {
			return;
		}
		if (kind === 'analysis') runningAnalysis = true;
		if (kind === 'daily') runningDaily = true;
		try {
			await runScheduledJob(cron, env);
		} catch (error) {
			logger.error(`scheduled_job_failed kind=${kind}`, error);
		} finally {
			if (kind === 'analysis') runningAnalysis = false;
			if (kind === 'daily') runningDaily = false;
		}
	};

	const analysisTimer = setInterval(() => {
		if (!stopped) void invoke('*/30 * * * *', 'analysis');
	}, analysisIntervalMs);

	const dailyTimer = setInterval(() => {
		if (stopped) return;
		const now = new Date();
		const dateKey = now.toISOString().slice(0, 10);
		const localHour = Number(env.daily_job_hour ?? 0);
		if (now.getHours() === localHour && lastDailyRun !== dateKey) {
			lastDailyRun = dateKey;
			void invoke('0 0 * * *', 'daily');
		}
	}, pollIntervalMs);

	analysisTimer.unref?.();
	dailyTimer.unref?.();

	return () => {
		stopped = true;
		clearInterval(analysisTimer);
		clearInterval(dailyTimer);
	};
}
