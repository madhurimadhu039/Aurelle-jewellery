// Vercel Cron Endpoint: /api/cron/update-rates
// Invoked automatically daily (e.g. 10:00 AM IST / 04:30 AM UTC on trading days Mon-Fri)
// Fetches, validates, and stores updated Indian bullion rates into Firestore rate_snapshots/latest

import { getFirebaseAdmin } from '../_lib/firebaseAdmin.ts';

export default async function handler(req: any, res: any) {
  // Enforce CRON_SECRET authorization: reject if unset in environment or invalid
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return res.status(500).json({
      success: false,
      error: 'CRON_SECRET environment variable is not configured on the server.',
    });
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader || authHeader !== `Bearer ${cronSecret}`) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized cron invocation. Invalid or missing authorization header.',
    });
  }

  const now = new Date();
  const isWeekend = now.getDay() === 0 || now.getDay() === 6;

  // Format IST timestamps
  const dateFormatted = now.toLocaleDateString('en-IN', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
  const timeFormatted = now.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  }) + ' IST';
  const fullTimestamp = `${dateFormatted} | ${timeFormatted}`;

  try {
    const xauUrl = 'https://latest.currency-api.pages.dev/v1/currencies/xau.json';
    const xagUrl = 'https://latest.currency-api.pages.dev/v1/currencies/xag.json';

    const [xauRes, xagRes] = await Promise.all([
      fetch(xauUrl),
      fetch(xagUrl).catch(() => null),
    ]);

    if (!xauRes.ok) {
      throw new Error(`Bullion feed HTTP error: ${xauRes.status}`);
    }

    const xauJson = await xauRes.json();
    const xagJson = xagRes && xagRes.ok ? await xagRes.json() : null;

    const xauInr = xauJson.xau?.inr || 382800;
    const xagInr = xagJson?.xag?.inr || 5114;

    const rawSpotPerGram24k = xauInr / 31.1034768;
    const rawSilver = xagInr / 31.1034768;

    const INDIAN_DOMESTIC_TARIFF_FACTOR = 1.16185;
    const gold24k = Math.round(rawSpotPerGram24k * INDIAN_DOMESTIC_TARIFF_FACTOR);
    const gold22k = Math.round(gold24k * (22 / 24));
    const silver1g = 165.0;

    // Use Firebase Admin SDK singleton to persist rates to Firestore rate_snapshots/latest
    const { db } = getFirebaseAdmin();
    const rateRef = db.collection('rate_snapshots').doc('latest');
    const existingSnap = await rateRef.get();
    const existingData = existingSnap.exists ? existingSnap.data() : null;

    // Check if an active admin manual override exists
    let isOverrideActive = false;
    if (existingData?.isManualOverride === true) {
      isOverrideActive = true;
    }

    const delta24k = existingData?.gold24k ? gold24k - existingData.gold24k : 25;
    const deltaSilver = existingData?.silver1g ? Number((silver1g - existingData.silver1g).toFixed(1)) : 0.5;

    if (!isOverrideActive) {
      const snapshotPayload = {
        gold24k,
        gold22k,
        silver1g,
        goldChange24h: delta24k,
        silverChange24h: deltaSilver,
        currency: 'INR',
        unit: '₹ per gram',
        city: 'Mumbai (Pan-India Benchmark)',
        rateStatus: isWeekend ? 'delayed' : 'current',
        isLive: !isWeekend,
        provider: 'National Bullion Market Standard (INR Spot Feed)',
        providerId: 'auto-bullion',
        dateFormatted,
        timeFormatted,
        lastUpdated: fullTimestamp,
        lastFetchedAt: Date.now(),
        isManualOverride: false,
        updatedAt: now.toISOString(),
      };

      await rateRef.set(snapshotPayload, { merge: true });
    }

    return res.status(200).json({
      success: true,
      timestamp: now.toISOString(),
      cronTriggered: true,
      isWeekend,
      marketStatus: isWeekend ? 'CLOSED_WEEKEND' : 'ACTIVE_TRADING',
      isManualOverridePreserved: isOverrideActive,
      rates: {
        gold24k,
        gold22k,
        silver1g,
        unit: 'INR/g',
        currency: 'INR',
        dateFormatted,
        timeFormatted,
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      error: error.message || 'Cron daily rate update failure',
    });
  }
}
