'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseAgyAccount, parseAgyPlanAndCredits, buildAgyQuotaSnapshot } = require('../agy-bridge');

test('parseAgyPlanAndCredits 正确识别 Google AI Ultra 并过滤旧版 500/50000 占位积分', () => {
  const res = parseAgyPlanAndCredits({
    userStatus: {
      userTier: {
        id: 'g1-ultra-tier',
        name: 'Google AI Ultra',
        availableCredits: [{ creditType: 'GOOGLE_ONE_AI', minimumCreditAmountForUsage: '50' }],
      },
      planStatus: {
        availablePromptCredits: 500,
        availableFlowCredits: 100,
        planInfo: {
          teamsTier: 'TEAMS_TIER_PRO',
          planName: 'Pro',
          monthlyPromptCredits: 50000,
          monthlyFlowCredits: 150000,
        },
      },
    },
  });

  assert.deepEqual(res.plan, {
    tierKey: 'ultra',
    tierName: 'Google AI Ultra',
    planName: 'Ultra',
    teamsTier: 'TEAMS_TIER_PRO',
  });
  assert.equal(res.planMeta.tierId, 'g1-ultra-tier');
  assert.equal(res.credits, null);
});

test('parseAgyPlanAndCredits 正确识别 Google AI Pro/Plus/Free 且保留非占位积分', () => {
  const g1Pro = parseAgyPlanAndCredits({
    userStatus: {
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      planStatus: {
        availablePromptCredits: 500,
        availableFlowCredits: 100,
        planInfo: {
          teamsTier: 'TEAMS_TIER_PRO',
          planName: 'Pro',
          monthlyPromptCredits: 50000,
          monthlyFlowCredits: 150000,
        },
      },
    },
  });
  assert.equal(g1Pro.plan.tierKey, 'pro');
  assert.equal(g1Pro.plan.planName, 'Pro');
  assert.equal(g1Pro.credits, null);

  const legacyCustom = parseAgyPlanAndCredits({
    userStatus: {
      planStatus: {
        availablePromptCredits: 320,
        availableFlowCredits: 40,
        planInfo: {
          teamsTier: 'TEAMS_TIER_ENTERPRISE',
          planName: 'Enterprise',
          monthlyPromptCredits: 1000,
          monthlyFlowCredits: 500,
        },
      },
    },
  });
  assert.equal(legacyCustom.plan.tierKey, 'custom');
  assert.equal(legacyCustom.plan.planName, 'Enterprise');
  assert.deepEqual(legacyCustom.credits, {
    promptAvailable: 320,
    promptMonthly: 1000,
    flowAvailable: 40,
    flowMonthly: 500,
  });
});

test('parseAgyAccount 与 buildAgyQuotaSnapshot 正确提取或置空账户信息', () => {
  assert.deepEqual(
    parseAgyAccount({
      userStatus: {
        name: '  Alice Zhang  ',
        email: '  alice@example.com  ',
      },
    }),
    { name: 'Alice Zhang', email: 'alice@example.com' }
  );

  assert.deepEqual(
    parseAgyAccount({ name: 'OnlyName', email: '   ' }),
    { name: 'OnlyName', email: null }
  );

  assert.equal(parseAgyAccount({ userStatus: { name: '  ', email: '' } }), null);
  assert.equal(parseAgyAccount(null), null);

  const snapWithAccount = buildAgyQuotaSnapshot({
    userStatusRes: {
      userStatus: {
        name: ' Alice ',
        email: ' alice@example.com ',
        userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      },
    },
    quotaSummaryRes: null,
    availModelsRes: null,
    nowMs: 1700000000000,
  });
  assert.deepEqual(snapWithAccount.account, { name: 'Alice', email: 'alice@example.com' });

  const snapNoAccount = buildAgyQuotaSnapshot({
    userStatusRes: {
      userStatus: {
        userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      },
    },
    quotaSummaryRes: null,
    availModelsRes: null,
    nowMs: 1700000000000,
  });
  assert.equal(snapNoAccount.account, null);
});
